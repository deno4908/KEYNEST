begin;

-- Nginx can reject traffic before Express observes it. Accept sanitized local
-- log events with a separate source, preserving the existing score and dedup.
alter table public.ids_events drop constraint ids_events_source_check;
alter table public.ids_events add constraint ids_events_source_check
 check(source in ('app','waf','nginx'));

create or replace function public.record_ids_events(p_events jsonb) returns integer
language plpgsql security definer set search_path='' as $$
declare e jsonb; settings public.security_settings; incident public.ids_incidents; address inet;
 weight integer; n integer; total integer:=0; ids integer[]; added integer; event_time timestamptz;
begin
 if jsonb_typeof(p_events)<>'array' or jsonb_array_length(p_events)>100 then raise exception 'Invalid IDS batch'; end if;
 select * into strict settings from public.security_settings where singleton;
 for e in select value from jsonb_array_elements(p_events) loop
  if (e->>'id') !~ '^[a-f0-9]{64}$' or e->>'source' not in ('app','waf','nginx') then raise exception 'Invalid IDS event'; end if;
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

notify pgrst,'reload schema';
commit;
