begin;

-- The backend's private exact-IP exception also applies to older queued mail.
-- Keep lease fencing, retry behaviour and all existing privileges unchanged.
create or replace function public.finish_security_alert_email(p_id uuid,p_claim uuid,p_sent boolean,p_error text default '') returns boolean
language plpgsql security definer set search_path='' as $$
begin
 update public.security_alert_emails q set status=case
   when p_sent then 'sent'
   when p_error='ids_exempt_ip' then 'cancelled'
   when q.attempts>=8 then 'failed' else 'pending' end,
  sent_at=case when p_sent then now() else null end,
  lease_until=null,claim_token=null,last_error=case when p_sent then null else left(p_error,100) end,
  available_at=now()+make_interval(secs=>least(3600,30*(2^q.attempts)::int))
 where q.id=p_id and q.claim_token=p_claim and q.status='sending';
 return found;
end $$;

notify pgrst,'reload schema';
commit;
