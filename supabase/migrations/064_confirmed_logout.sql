begin;

-- Only the API may supply this identity, from a sealed refresh cookie or a
-- provider-verified access token. No authenticated/anon browser RPC grants.
create function public.logout_app_session(p_user uuid,p_session uuid) returns boolean
language plpgsql security definer set search_path='' as $$
begin
 if p_user is null or p_session is null then return false; end if;
 -- Serialize with authorize_app_session so an in-flight request cannot recreate
 -- an accepted application session after logout. Suspension never blocks exit.
 perform 1 from public.profiles where id=p_user for update;
 if exists(select 1 from auth.sessions where id=p_session and user_id<>p_user) then return false; end if;
 update public.app_sessions set revoked_at=coalesce(revoked_at,clock_timestamp())
  where user_id=p_user and auth_session_id=p_session;
 delete from auth.refresh_tokens t using auth.sessions s
  where s.id=p_session and s.user_id=p_user and t.session_id=s.id;
 delete from auth.sessions where id=p_session and user_id=p_user;
 -- Already absent is an idempotent success, including a retry after a lost
 -- response. An untracked device can also log out before its first /me call.
 return true;
end $$;
revoke all on function public.logout_app_session(uuid,uuid) from public,anon,authenticated;
grant execute on function public.logout_app_session(uuid,uuid) to service_role;
notify pgrst,'reload schema';
commit;
