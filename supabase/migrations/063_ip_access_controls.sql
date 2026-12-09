begin;

-- Manual host bans are independent of IDS retention and score windows.
create table public.ip_bans (
 id uuid primary key default gen_random_uuid(),
 ip inet not null unique check(masklen(ip)=case family(ip) when 4 then 32 else 128 end
  and not (ip <<= '::ffff:0.0.0.0/96'::inet)),
 reason text not null check(char_length(btrim(reason)) between 3 and 300),
 created_at timestamptz not null default now(),
 expires_at timestamptz,
 created_by uuid references public.profiles(id) on delete set null,
 revoked_at timestamptz,
 revoked_by uuid references public.profiles(id) on delete set null
);
alter table public.ip_bans enable row level security;
revoke all on public.ip_bans from public,anon,authenticated;
grant select on public.ip_bans to service_role;

create function public.active_ip_bans() returns jsonb
language sql stable security definer set search_path='' as $$
 select coalesce(jsonb_agg(jsonb_build_object('id',b.id,'ip',host(b.ip),'reason',b.reason,
  'created_at',b.created_at,'expires_at',b.expires_at) order by b.created_at desc),'[]'::jsonb)
 from public.ip_bans b where b.revoked_at is null and (b.expires_at is null or b.expires_at>now());
$$;

create function public.set_ip_ban(p_actor uuid,p_ip inet,p_current_ip inet,p_reason text,p_minutes integer)
returns jsonb language plpgsql security definer set search_path='' as $$
declare target public.ip_bans;
begin
 if not exists(select 1 from public.profiles where id=p_actor and role='admin') or
  exists(select 1 from public.account_controls where user_id=p_actor and suspended) then raise exception 'Admin required'; end if;
 if p_current_ip is null or p_ip is null or p_ip=p_current_ip then raise exception 'Cannot ban current IP'; end if;
 if masklen(p_ip)<>(case family(p_ip) when 4 then 32 else 128 end) or p_ip <<= '::ffff:0.0.0.0/96'::inet then
  raise exception 'Host IP required'; end if;
 if p_reason is null or char_length(btrim(p_reason)) not between 3 and 300
  or (p_minutes is not null and p_minutes not between 15 and 525600) then raise exception 'Invalid IP ban'; end if;
 perform pg_advisory_xact_lock(hashtextextended('keynest-ip-bans',0));
 if not exists(select 1 from public.ip_bans where ip=p_ip and revoked_at is null and (expires_at is null or expires_at>now()))
  and (select count(*) from public.ip_bans where revoked_at is null and (expires_at is null or expires_at>now()))>=10000
  then raise exception 'IP ban capacity reached'; end if;
 insert into public.ip_bans(ip,reason,created_by,expires_at)
 values(p_ip,btrim(p_reason),p_actor,case when p_minutes is null then null else now()+make_interval(mins=>p_minutes) end)
 on conflict(ip) do update set reason=excluded.reason,created_by=excluded.created_by,created_at=now(),
  expires_at=excluded.expires_at,revoked_at=null,revoked_by=null returning * into target;
 insert into public.audit_logs(user_id,action,target) values(p_actor,'ip_banned',jsonb_build_object(
  'ip',host(target.ip),'reason',target.reason,'expires_at',target.expires_at)::text);
 return jsonb_build_object('id',target.id,'ip',host(target.ip),'reason',target.reason,
  'created_at',target.created_at,'expires_at',target.expires_at);
end $$;

create function public.revoke_ip_ban(p_actor uuid,p_id uuid) returns boolean
language plpgsql security definer set search_path='' as $$
declare address inet;
begin
 if not exists(select 1 from public.profiles where id=p_actor and role='admin') or
  exists(select 1 from public.account_controls where user_id=p_actor and suspended) then raise exception 'Admin required'; end if;
 perform pg_advisory_xact_lock(hashtextextended('keynest-ip-bans',0));
 update public.ip_bans set revoked_at=now(),revoked_by=p_actor where id=p_id and revoked_at is null returning ip into address;
 if not found then return false; end if;
 insert into public.audit_logs(user_id,action,target) values(p_actor,'ip_unbanned',host(address));
 return true;
end $$;

revoke all on function public.active_ip_bans(),public.set_ip_ban(uuid,inet,inet,text,integer),
 public.revoke_ip_ban(uuid,uuid) from public,anon,authenticated;
grant execute on function public.active_ip_bans(),public.set_ip_ban(uuid,inet,inet,text,integer),
 public.revoke_ip_ban(uuid,uuid) to service_role;
notify pgrst,'reload schema';
commit;
