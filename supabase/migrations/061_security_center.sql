begin;

-- Private configuration and metadata only; passwords remain in Supabase Auth.
create table public.security_settings (
 singleton boolean primary key default true check(singleton),
 password_expiry_enabled boolean not null default true,
 password_max_age_days integer not null default 1 check(password_max_age_days between 1 and 365),
 password_activated_at timestamptz not null default now(),
 ids_email_enabled boolean not null default true,
 ids_threshold integer not null default 20 check(ids_threshold between 5 and 200),
 ids_window_seconds integer not null default 300 check(ids_window_seconds between 60 and 3600),
 ids_email_cooldown_minutes integer not null default 60 check(ids_email_cooldown_minutes between 15 and 1440),
 updated_at timestamptz not null default now()
);
insert into public.security_settings(singleton) values(true);
create table public.password_age (
 user_id uuid primary key references auth.users(id) on delete cascade,
 changed_at timestamptz not null default now()
);
-- Existing accounts get a full first interval from installation, never an
-- invented historical password-change date or an immediate mass lockout.
insert into public.password_age(user_id) select id from auth.users where coalesce(encrypted_password,'')<>'';
create function public.track_password_age() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if tg_op='INSERT' or new.encrypted_password is distinct from old.encrypted_password then
  if coalesce(new.encrypted_password,'')<>'' then
   insert into public.password_age(user_id,changed_at) values(new.id,clock_timestamp())
   on conflict(user_id) do update set changed_at=excluded.changed_at;
  else delete from public.password_age where user_id=new.id;
  end if;
 end if;
 return null;
end $$;
create trigger keynest_password_age after insert or update of encrypted_password on auth.users
 for each row execute function public.track_password_age();
create function public.password_age_policy(p_user uuid) returns jsonb
language sql stable security definer set search_path='' as $$
 select jsonb_build_object('enabled',s.password_expiry_enabled,'max_age_days',s.password_max_age_days,
  'expires_at',greatest(a.changed_at,s.password_activated_at)+make_interval(days=>s.password_max_age_days),
  'expired',s.password_expiry_enabled and a.user_id is not null
   and greatest(a.changed_at,s.password_activated_at)+make_interval(days=>s.password_max_age_days)<=now())
 from public.security_settings s left join public.password_age a on a.user_id=p_user where s.singleton;
$$;

-- Keep the existing atomic session/revocation check and return the policy in
-- the same round trip. OAuth exemption is applied only to a verified token.
create or replace function public.authorize_app_session(p_user uuid,p_session uuid,p_hash text,p_agent text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare control public.account_controls%rowtype; original_time timestamptz; tracked public.app_sessions%rowtype;
begin
 perform 1 from public.profiles where id=p_user for update;
 if not found then return jsonb_build_object('status','revoked'); end if;
 select * into control from public.account_controls where user_id=p_user;
 if control.suspended then return jsonb_build_object('status','suspended'); end if;
 select created_at into original_time from auth.sessions where id=p_session and user_id=p_user;
 if original_time is null or (original_time<=control.sessions_revoked_before
  and p_session is distinct from control.session_exception) then return jsonb_build_object('status','revoked'); end if;
 insert into public.app_sessions(user_id,token_hash,user_agent,auth_session_id,created_at)
  values(p_user,p_hash,left(coalesce(p_agent,''),300),p_session,original_time) on conflict(token_hash) do nothing;
 select * into tracked from public.app_sessions where token_hash=p_hash and user_id=p_user;
 if not found or tracked.revoked_at is not null then return jsonb_build_object('status','revoked'); end if;
 update public.app_sessions set auth_session_id=p_session where id=tracked.id;
 return jsonb_build_object('status','ok','id',tracked.id,'password_policy',public.password_age_policy(p_user));
end $$;

create table public.ids_incidents (
 id uuid primary key default gen_random_uuid(), ip inet not null unique,
 first_seen timestamptz not null default now(), last_seen timestamptz not null default now(),
 window_started timestamptz not null default now(), score integer not null default 0,
 event_count bigint not null default 0, signals jsonb not null default '{}', rule_ids integer[] not null default '{}',
 status text not null default 'watching' check(status in ('watching','open','reviewed')),
 reviewed_at timestamptz, reviewed_by uuid references public.profiles(id) on delete set null,
 last_alert_at timestamptz
);
create index ids_incidents_recent on public.ids_incidents(last_seen desc);
create table public.ids_events (
 id text primary key check(id ~ '^[a-f0-9]{64}$'), incident_id uuid not null references public.ids_incidents(id) on delete cascade,
 source text not null check(source in ('app','waf')), kind text not null,
 route text not null check(char_length(route)<=100), count integer not null check(count between 1 and 10000),
 rule_ids integer[] not null default '{}', created_at timestamptz not null default now()
);
create index ids_events_recent on public.ids_events(created_at);
create table public.security_alert_emails (
 id uuid primary key default gen_random_uuid(), incident_id uuid not null references public.ids_incidents(id) on delete cascade,
 recipient_id uuid not null references public.profiles(id) on delete cascade,
 status text not null default 'pending' check(status in ('pending','sending','sent','failed','cancelled')),
 attempts integer not null default 0, available_at timestamptz not null default now(),
 lease_until timestamptz, claim_token uuid, last_error text, sent_at timestamptz, created_at timestamptz not null default now()
);
create index security_alert_pending on public.security_alert_emails(available_at) where status in ('pending','sending');

create function public.record_ids_events(p_events jsonb) returns integer
language plpgsql security definer set search_path='' as $$
declare e jsonb; settings public.security_settings; incident public.ids_incidents; address inet;
 weight integer; n integer; total integer:=0; ids integer[]; added integer; event_time timestamptz;
begin
 if jsonb_typeof(p_events)<>'array' or jsonb_array_length(p_events)>100 then raise exception 'Invalid IDS batch'; end if;
 select * into strict settings from public.security_settings where singleton;
 for e in select value from jsonb_array_elements(p_events) loop
  if (e->>'id') !~ '^[a-f0-9]{64}$' or e->>'source' not in ('app','waf') then raise exception 'Invalid IDS event'; end if;
  weight:=case e->>'kind' when 'auth_failure' then 4 when 'captcha_failure' then 3
   when 'permission_denied' then 4 when 'rate_limit' then 1 when 'invalid_input' then 1
   when 'exploit_probe' then 8 when 'waf_match' then 6 else 0 end;
  if weight=0 or (e->>'count')::integer not between 1 and 10000 then raise exception 'Invalid IDS signal'; end if;
  address:=(e->>'ip')::inet;
  if masklen(address)<>(case family(address) when 4 then 32 else 128 end) then raise exception 'Host IP required'; end if;
  n:=(e->>'count')::integer;
  select coalesce(array_agg(distinct value::integer),'{}') into ids from jsonb_array_elements_text(coalesce(e->'rule_ids','[]'));
  if cardinality(ids)>20 or exists(select 1 from unnest(ids) x where x not between 1 and 9999999) then raise exception 'Invalid rule IDs'; end if;
  event_time:=coalesce((e->>'observed_at')::timestamptz,now());
  if event_time>now()+interval '5 minutes' or event_time<now()-interval '1 day' then raise exception 'Invalid event time'; end if;
  insert into public.ids_incidents(ip) values(address) on conflict(ip) do nothing;
  select * into strict incident from public.ids_incidents where ip=address for update;
  insert into public.ids_events(id,incident_id,source,kind,route,count,rule_ids,created_at)
   values(e->>'id',incident.id,e->>'source',e->>'kind',coalesce(e->>'route','/unknown'),n,ids,event_time)
   on conflict(id) do nothing;
  get diagnostics added=row_count;
  if added=0 then continue; end if;
  -- Fixed windows, receipt time and row locks prevent concurrent missed alerts.
  if incident.window_started<=now()-make_interval(secs=>settings.ids_window_seconds) then
   incident.score:=0; incident.event_count:=0; incident.signals:='{}'; incident.rule_ids:='{}';
   incident.window_started:=now(); incident.status:='watching';
  end if;
  incident.score:=least(100000,incident.score+weight*n);
  incident.event_count:=incident.event_count+n;
  incident.signals:=jsonb_set(incident.signals,array[e->>'kind'],to_jsonb(coalesce((incident.signals->>(e->>'kind'))::integer,0)+n));
  select coalesce(array_agg(distinct x),'{}') into incident.rule_ids from unnest(incident.rule_ids||ids) x;
  if incident.score>=settings.ids_threshold and incident.status='watching' then incident.status:='open'; end if;
  update public.ids_incidents set last_seen=now(),window_started=incident.window_started,score=incident.score,
   event_count=incident.event_count,signals=incident.signals,rule_ids=incident.rule_ids,status=incident.status where id=incident.id;
  if incident.status='open' and settings.ids_email_enabled and (incident.last_alert_at is null or
   incident.last_alert_at<=now()-make_interval(mins=>settings.ids_email_cooldown_minutes)) then
   -- One queued message per recipient/IP per cooldown; failures do not create a mail storm.
   insert into public.security_alert_emails(incident_id,recipient_id)
   select incident.id,p.id from public.profiles p where p.role='admin'
    and not exists(select 1 from public.account_controls c where c.user_id=p.id and c.suspended)
    and not exists(select 1 from public.security_alert_emails q where q.incident_id=incident.id
     and q.recipient_id=p.id and q.status in ('pending','sending'));
   update public.ids_incidents set last_alert_at=now() where id=incident.id;
  end if;
  total:=total+1;
 end loop;
 return total;
end $$;

create function public.update_security_settings(p_actor uuid,p_settings jsonb) returns void
language plpgsql security definer set search_path='' as $$
begin
 if not exists(select 1 from public.profiles where id=p_actor and role='admin') or
  exists(select 1 from public.account_controls where user_id=p_actor and suspended) then raise exception 'Admin required'; end if;
 update public.security_settings set
  password_activated_at=case when not password_expiry_enabled and (p_settings->>'password_expiry_enabled')::boolean then now() else password_activated_at end,
  password_expiry_enabled=(p_settings->>'password_expiry_enabled')::boolean,
  password_max_age_days=(p_settings->>'password_max_age_days')::integer,
  ids_email_enabled=(p_settings->>'ids_email_enabled')::boolean,ids_threshold=(p_settings->>'ids_threshold')::integer,
  ids_window_seconds=(p_settings->>'ids_window_seconds')::integer,
  ids_email_cooldown_minutes=(p_settings->>'ids_email_cooldown_minutes')::integer,updated_at=now() where singleton;
 insert into public.audit_logs(user_id,action,target) values(p_actor,'security_settings_updated',p_settings::text);
end $$;

create function public.claim_security_alert_email() returns table(id uuid,claim_token uuid,payload jsonb)
language plpgsql security definer set search_path='' as $$
declare target uuid; job public.security_alert_emails;
begin
 -- A short global claim lock also makes the per-recipient five-minute budget
 -- hold across parallel API processes, including alerts from different IPs.
 perform pg_advisory_xact_lock(hashtextextended('keynest-ids-email-claim',0));
 update public.security_alert_emails q set status='failed',last_error='worker_lease_exhausted',claim_token=null,lease_until=null
  where q.status='sending' and q.lease_until<=now() and q.attempts>=8;
 update public.security_alert_emails q set status='cancelled',claim_token=null,lease_until=null
 where (q.status='pending' or (q.status='sending' and q.lease_until<=now())) and not exists(
  select 1 from public.profiles p join auth.users u on u.id=p.id cross join public.security_settings s
  where p.id=q.recipient_id and p.role='admin' and coalesce(u.email,'')<>'' and s.ids_email_enabled
   and q.created_at>now()-interval '1 day'
   and not exists(select 1 from public.account_controls c where c.user_id=p.id and c.suspended));
 select q.id into target from public.security_alert_emails q where q.attempts<8 and
  not exists(select 1 from public.security_alert_emails recent where recent.recipient_id=q.recipient_id
   and recent.id<>q.id and (recent.sent_at>now()-interval '5 minutes' or (recent.status='sending' and recent.lease_until>now()))) and
  ((q.status='pending' and q.available_at<=now()) or (q.status='sending' and q.lease_until<=now()))
 order by q.available_at,q.id for update skip locked limit 1;
 if target is null then return; end if;
 update public.security_alert_emails q set status='sending',attempts=q.attempts+1,
  lease_until=now()+interval '2 minutes',claim_token=gen_random_uuid() where q.id=target returning q.* into job;
 return query select job.id,job.claim_token,jsonb_build_object('incident_id',i.id,'ip',host(i.ip),
  'score',i.score,'event_count',i.event_count,'signals',i.signals,'rule_ids',i.rule_ids,'last_seen',i.last_seen,'email',u.email)
 from public.ids_incidents i join auth.users u on u.id=job.recipient_id where i.id=job.incident_id;
end $$;
create function public.finish_security_alert_email(p_id uuid,p_claim uuid,p_sent boolean,p_error text default '') returns boolean
language plpgsql security definer set search_path='' as $$
begin
 update public.security_alert_emails q set status=case when p_sent then 'sent' when q.attempts>=8 then 'failed' else 'pending' end,
  sent_at=case when p_sent then now() else null end,
  lease_until=null,claim_token=null,last_error=case when p_sent then null else left(p_error,100) end,
  available_at=now()+make_interval(secs=>least(3600,30*(2^q.attempts)::int))
 where q.id=p_id and q.claim_token=p_claim and q.status='sending';
 return found;
end $$;
create function public.prune_ids_events() returns void
language plpgsql security definer set search_path='' as $$
begin
 delete from public.ids_events where id in (select id from public.ids_events where created_at<now()-interval '14 days' order by created_at limit 5000);
 delete from public.ids_incidents where id in (select id from public.ids_incidents where last_seen<now()-interval '30 days' order by last_seen limit 500);
 delete from public.security_alert_emails where id in (select id from public.security_alert_emails where created_at<now()-interval '14 days' and status not in ('pending','sending') limit 1000);
end $$;
do $$ declare t text; begin
 foreach t in array array['security_settings','password_age','ids_incidents','ids_events','security_alert_emails'] loop
  execute format('alter table public.%I enable row level security',t);
  execute format('revoke all on public.%I from public,anon,authenticated',t);
  execute format('grant select on public.%I to service_role',t);
 end loop;
end $$;
grant update on public.ids_incidents to service_role;
revoke all on function public.track_password_age(),public.password_age_policy(uuid),
 public.record_ids_events(jsonb),public.update_security_settings(uuid,jsonb),public.claim_security_alert_email(),
 public.finish_security_alert_email(uuid,uuid,boolean,text),public.prune_ids_events() from public,anon,authenticated;
grant execute on function public.password_age_policy(uuid),public.record_ids_events(jsonb),public.update_security_settings(uuid,jsonb),
 public.claim_security_alert_email(),public.finish_security_alert_email(uuid,uuid,boolean,text),public.prune_ids_events() to service_role;
notify pgrst,'reload schema';
commit;
