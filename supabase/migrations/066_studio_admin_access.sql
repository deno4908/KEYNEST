begin;

-- Called only by the backend after validating a sealed Studio grant/cookie.
-- Read-only: Studio asset checks cannot recreate a revoked app/Auth session.
create or replace function public.studio_session_allowed(p_user uuid,p_session uuid,p_app uuid,p_oauth boolean)
returns boolean language sql stable security definer set search_path='' as $$
 select exists(
  select 1 from public.profiles p join auth.users u on u.id=p.id
  join auth.sessions s on s.user_id=p.id and s.id=p_session
  join public.app_sessions a on a.user_id=p.id and a.auth_session_id=s.id and a.id=p_app
  left join public.account_controls c on c.user_id=p.id
  where p.id=p_user and p.role='admin' and u.email_confirmed_at is not null
   and a.revoked_at is null and not coalesce(c.suspended,false)
   and coalesce((to_jsonb(s)->>'not_after')::timestamptz,'infinity'::timestamptz)>now()
   and (c.sessions_revoked_before is null or s.created_at>c.sessions_revoked_before or s.id=c.session_exception)
   and (not exists(select 1 from auth.mfa_factors f where f.user_id=p.id and f.status='verified') or s.aal='aal2')
   and (p_oauth is true or (public.password_age_policy(p.id)->>'expired')::boolean is false)
 );
$$;
revoke all on function public.studio_session_allowed(uuid,uuid,uuid,boolean) from public,anon,authenticated;
grant execute on function public.studio_session_allowed(uuid,uuid,uuid,boolean) to service_role;

notify pgrst,'reload schema';
commit;
