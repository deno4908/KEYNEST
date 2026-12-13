begin;

-- Event time, rolling windows and immutable alert evidence. No application,
-- payment, Auth, password or IP-ban data is changed by this migration.
create index ids_events_incident_time on public.ids_events(incident_id,created_at desc);
-- Existing rows have unknown receipt time; do not invent historical timestamps.
alter table public.ids_events add column received_at timestamptz;
alter table public.ids_events alter column received_at set default now();
alter table public.security_alert_emails add column snapshot jsonb
 check(snapshot is null or jsonb_typeof(snapshot)='object');

create function public.ids_event_weight(p_kind text) returns integer
language sql immutable strict set search_path='' as $$
 select case p_kind when 'auth_failure' then 4 when 'captcha_failure' then 3
  when 'permission_denied' then 4 when 'rate_limit' then 1 when 'invalid_input' then 1
  when 'exploit_probe' then 8 when 'waf_match' then 6 when 'waf_observation' then 0 end;
$$;

create function public.ids_window(p_incident uuid,p_at timestamptz,p_seconds integer) returns jsonb
language sql stable set search_path='' as $$
 with recent as materialized (
  select e.*,public.ids_event_weight(e.kind) as weight from public.ids_events e
  where e.incident_id=p_incident and e.created_at>p_at-make_interval(secs=>p_seconds) and e.created_at<=p_at
 ) select jsonb_build_object(
  'score',least(100000,coalesce((select sum(weight*count::bigint) from recent),0)),
  'event_count',coalesce((select sum(count) from recent),0),
  'signals',coalesce((select jsonb_object_agg(kind,n) from (select kind,sum(count) n from recent group by kind) s),'{}'::jsonb),
  'sources',coalesce((select jsonb_object_agg(source,n) from (select source,sum(count) n from recent group by source) s),'{}'::jsonb),
  'routes',coalesce((select jsonb_object_agg(route,n) from (select route,sum(count) n from recent group by route) s),'{}'::jsonb),
  'rule_ids',coalesce((select jsonb_agg(rule_id order by rule_id) from (select distinct rule_id from recent cross join lateral unnest(rule_ids) as rule(rule_id) order by rule_id limit 100) s),'[]'::jsonb),
  'last_scored_at',(select max(created_at) from recent where weight>0),
  'window_started',p_at-make_interval(secs=>p_seconds),'window_ends_at',p_at);
$$;

create view public.ids_incident_live with (security_invoker=true) as
 select i.id,i.ip,i.first_seen,i.last_seen,i.reviewed_at,i.reviewed_by,i.last_alert_at,
  (w.data->>'score')::integer as score,(w.data->>'event_count')::bigint as event_count,
  w.data->'signals' as signals,w.data->'sources' as sources,w.data->'routes' as routes,
  array(select value::integer from jsonb_array_elements_text(w.data->'rule_ids')) as rule_ids,
  (w.data->>'window_started')::timestamptz as window_started,
  (w.data->>'window_ends_at')::timestamptz as window_ends_at,
  case when (w.data->>'score')::integer>=s.ids_threshold and
    (i.status<>'reviewed' or i.reviewed_at is null or (w.data->>'last_scored_at')::timestamptz>i.reviewed_at) then 'open'
   when i.status='reviewed' then 'reviewed' else 'watching' end as status
 from public.ids_incidents i cross join public.security_settings s
 cross join lateral (select public.ids_window(i.id,now(),s.ids_window_seconds) as data offset 0) w
 where s.singleton;

create or replace function public.record_ids_events(p_events jsonb) returns integer
language plpgsql security definer set search_path='' as $$
declare e jsonb; policy public.security_settings; incident public.ids_incidents; address inet;
 n integer; total integer:=0; ids integer[]; added integer; event_time timestamptz;
 affected uuid[]:='{}'; target uuid; summary jsonb; state text; snapshot jsonb; scheduled integer;
begin
 if coalesce(jsonb_typeof(p_events),'')<>'array' or jsonb_array_length(p_events)>100 then raise exception 'Invalid IDS batch'; end if;
 select * into strict policy from public.security_settings where singleton;
 -- Stable host ordering avoids cross-batch row-lock inversions.
 for e in select value from jsonb_array_elements(p_events) order by (value->>'ip')::inet,value->>'id' loop
  if coalesce(e->>'id','') !~ '^[a-f0-9]{64}$' or coalesce(e->>'source','') not in ('app','waf','nginx')
   or public.ids_event_weight(e->>'kind') is null then raise exception 'Invalid IDS event'; end if;
  if not ((e->>'source'='waf' and e->>'kind' in ('waf_match','waf_observation') and e->>'route'='/waf') or
   (e->>'source'='nginx' and e->>'kind'='rate_limit' and e->>'route' in ('/nginx/api','/nginx/webhooks','/nginx/connections','/nginx/studio-check')) or
   (e->>'source'='app' and e->>'kind' not in ('waf_match','waf_observation') and e->>'route' in
    ('/api/*','/api/admin/*','/api/auth/*','/api/seller/*','/api/webhooks/*','/api/studio-gate/check','/probe')))
   then raise exception 'Invalid IDS source metadata'; end if;
  n:=(e->>'count')::integer;
  if n is null or n not between 1 and 10000 then raise exception 'Invalid IDS count'; end if;
  address:=(e->>'ip')::inet;
  if address is null or masklen(address)<>(case family(address) when 4 then 32 else 128 end)
   then raise exception 'Host IP required'; end if;
  select coalesce(array_agg(distinct value::integer),'{}') into ids from jsonb_array_elements_text(coalesce(e->'rule_ids','[]'));
  if cardinality(ids)>20 or exists(select 1 from unnest(ids) x where x not between 1 and 9999999)
   or (e->>'source'<>'waf' and cardinality(ids)>0) then raise exception 'Invalid rule IDs'; end if;
  event_time:=coalesce((e->>'observed_at')::timestamptz,now());
  if event_time>now()+interval '5 minutes' or event_time<now()-interval '1 day' then raise exception 'Invalid event time'; end if;
  event_time:=least(event_time,now());
  insert into public.ids_incidents(ip,first_seen,last_seen) values(address,event_time,event_time) on conflict(ip) do nothing;
  select * into strict incident from public.ids_incidents where ip=address for update;
  insert into public.ids_events(id,incident_id,source,kind,route,count,rule_ids,created_at)
   values(e->>'id',incident.id,e->>'source',e->>'kind',e->>'route',n,ids,event_time) on conflict(id) do nothing;
  get diagnostics added=row_count;
  if added=0 then continue; end if;
  update public.ids_incidents set last_seen=greatest(last_seen,event_time),first_seen=least(first_seen,event_time) where id=incident.id;
  if not incident.id=any(affected) then affected:=array_append(affected,incident.id); end if;
  total:=total+1;
 end loop;
 foreach target in array affected loop
  select * into strict incident from public.ids_incidents where id=target;
  summary:=public.ids_window(target,now(),policy.ids_window_seconds);
  state:=case when (summary->>'score')::integer>=policy.ids_threshold and
   (incident.status<>'reviewed' or incident.reviewed_at is null or (summary->>'last_scored_at')::timestamptz>incident.reviewed_at) then 'open'
   when incident.status='reviewed' then 'reviewed' else 'watching' end;
  update public.ids_incidents set window_started=(summary->>'window_started')::timestamptz,
   score=(summary->>'score')::integer,event_count=(summary->>'event_count')::bigint,signals=summary->'signals',
   rule_ids=array(select value::integer from jsonb_array_elements_text(summary->'rule_ids')),status=state where id=target;
  if state='open' and policy.ids_email_enabled and (incident.last_alert_at is null or
   incident.last_alert_at<=now()-make_interval(mins=>policy.ids_email_cooldown_minutes)) then
   snapshot:=summary||jsonb_build_object('ip',host(incident.ip),'last_seen',incident.last_seen,
    'detected_at',now(),'threshold',policy.ids_threshold,'window_seconds',policy.ids_window_seconds,'snapshot_version',2);
   insert into public.security_alert_emails(incident_id,recipient_id,snapshot)
   select target,p.id,snapshot from public.profiles p join auth.users u on u.id=p.id where p.role='admin' and coalesce(u.email,'')<>''
    and not exists(select 1 from public.account_controls c where c.user_id=p.id and c.suspended)
    and not exists(select 1 from public.security_alert_emails q where q.incident_id=target and q.recipient_id=p.id and q.status in ('pending','sending'));
   get diagnostics scheduled=row_count;
   if scheduled>0 then update public.ids_incidents set last_alert_at=now() where id=target; end if;
  end if;
 end loop;
 return total;
end $$;

create or replace function public.claim_security_alert_email() returns table(id uuid,claim_token uuid,payload jsonb)
language plpgsql security definer set search_path='' as $$
declare target uuid; job public.security_alert_emails;
begin
 perform pg_advisory_xact_lock(hashtextextended('keynest-ids-email-claim',0));
 update public.security_alert_emails q set status='failed',last_error='worker_lease_exhausted',claim_token=null,lease_until=null
  where q.status='sending' and q.lease_until<=now() and q.attempts>=8;
 -- Historical jobs have no reliable detection snapshot. Do not manufacture one
 -- from the incident's current score. Preserve sent history and active leases.
 update public.security_alert_emails q set status='cancelled',last_error=case when q.snapshot is null then 'legacy_snapshot_unavailable' else q.last_error end,
  claim_token=null,lease_until=null
 where (q.status='pending' or (q.status='sending' and q.lease_until<=now())) and (q.snapshot is null or not exists(
  select 1 from public.profiles p join auth.users u on u.id=p.id cross join public.security_settings s
  where p.id=q.recipient_id and p.role='admin' and coalesce(u.email,'')<>'' and s.ids_email_enabled and q.created_at>now()-interval '1 day'
   and not exists(select 1 from public.account_controls c where c.user_id=p.id and c.suspended)));
 select q.id into target from public.security_alert_emails q where q.attempts<8 and q.snapshot is not null and
  not exists(select 1 from public.security_alert_emails recent where recent.recipient_id=q.recipient_id and recent.id<>q.id and
   (recent.sent_at>now()-interval '5 minutes' or (recent.status='sending' and recent.lease_until>now()))) and
  ((q.status='pending' and q.available_at<=now()) or (q.status='sending' and q.lease_until<=now()))
 order by q.available_at,q.id for update skip locked limit 1;
 if target is null then return; end if;
 update public.security_alert_emails q set status='sending',attempts=q.attempts+1,lease_until=now()+interval '2 minutes',claim_token=gen_random_uuid()
  where q.id=target returning q.* into job;
 return query select job.id,job.claim_token,job.snapshot||jsonb_build_object('incident_id',job.incident_id,'email',u.email)
 from auth.users u where u.id=job.recipient_id;
end $$;

revoke all on public.ids_incident_live from public,anon,authenticated;
grant select on public.ids_incident_live to service_role;
revoke all on function public.ids_event_weight(text),public.ids_window(uuid,timestamptz,integer),
 public.record_ids_events(jsonb),public.claim_security_alert_email() from public,anon,authenticated;
grant execute on function public.ids_event_weight(text),public.ids_window(uuid,timestamptz,integer),
 public.record_ids_events(jsonb),public.claim_security_alert_email() to service_role;
notify pgrst,'reload schema';
commit;
