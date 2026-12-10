begin;

-- Zero requests one immediate password rotation for this activation. A new
-- password satisfies it; adding zero days to every change would lock users forever.
alter table public.security_settings drop constraint security_settings_password_max_age_days_check;
alter table public.security_settings add constraint security_settings_password_max_age_days_check
 check(password_max_age_days between 0 and 365);

create or replace function public.password_age_policy(p_user uuid) returns jsonb
language sql stable security definer set search_path='' as $$
 select jsonb_build_object('enabled',s.password_expiry_enabled,'max_age_days',s.password_max_age_days,
  'expires_at',case
   when a.user_id is null or (s.password_max_age_days=0 and a.changed_at>s.password_activated_at) then null
   when s.password_max_age_days=0 then s.password_activated_at
   else greatest(a.changed_at,s.password_activated_at)+make_interval(days=>s.password_max_age_days) end,
  'expired',s.password_expiry_enabled and a.user_id is not null and case
   when s.password_max_age_days=0 then a.changed_at<=s.password_activated_at
   else greatest(a.changed_at,s.password_activated_at)+make_interval(days=>s.password_max_age_days)<=now() end)
 from public.security_settings s left join public.password_age a on a.user_id=p_user where s.singleton;
$$;

create or replace function public.update_security_settings(p_actor uuid,p_settings jsonb) returns void
language plpgsql security definer set search_path='' as $$
begin
 if not exists(select 1 from public.profiles where id=p_actor and role='admin') or
  exists(select 1 from public.account_controls where user_id=p_actor and suspended) then raise exception 'Admin required'; end if;
 update public.security_settings set
  password_activated_at=case when (p_settings->>'password_expiry_enabled')::boolean and
   (not password_expiry_enabled or (password_max_age_days<>0 and (p_settings->>'password_max_age_days')::integer=0))
   then clock_timestamp() else password_activated_at end,
  password_expiry_enabled=(p_settings->>'password_expiry_enabled')::boolean,
  password_max_age_days=(p_settings->>'password_max_age_days')::integer,
  ids_email_enabled=(p_settings->>'ids_email_enabled')::boolean,ids_threshold=(p_settings->>'ids_threshold')::integer,
  ids_window_seconds=(p_settings->>'ids_window_seconds')::integer,
  ids_email_cooldown_minutes=(p_settings->>'ids_email_cooldown_minutes')::integer,updated_at=now() where singleton;
 insert into public.audit_logs(user_id,action,target) values(p_actor,'security_settings_updated',p_settings::text);
end $$;

revoke all on function public.password_age_policy(uuid),public.update_security_settings(uuid,jsonb) from public,anon,authenticated;
grant execute on function public.password_age_policy(uuid),public.update_security_settings(uuid,jsonb) to service_role;
notify pgrst,'reload schema';
commit;
