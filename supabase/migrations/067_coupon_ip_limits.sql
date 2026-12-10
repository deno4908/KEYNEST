begin;

-- Host IPs are supplied only by the backend, never by a browser RPC. Historical
-- orders have no invented IP. Keep these private even when orders are listed.
create table public.coupon_ip_claims (
 order_id uuid primary key references public.orders(id) on delete cascade,
 code text not null references public.coupons(code),
 ip inet not null check(masklen(ip)=case family(ip) when 4 then 32 else 128 end
  and not (ip <<= '::ffff:0.0.0.0/96'::inet)),
 active boolean not null default true,
 created_at timestamptz not null default now()
);
create unique index coupon_one_active_ip on public.coupon_ip_claims(code,ip) where active;
alter table public.coupon_ip_claims enable row level security;
revoke all on public.coupon_ip_claims from public,anon,authenticated,service_role;

create function public.coupon_host_ip(p_ip inet) returns inet
language plpgsql immutable set search_path='' as $$
begin
 if p_ip is null or masklen(p_ip)<>(case family(p_ip) when 4 then 32 else 128 end) then
  raise exception 'Không xác định được IP để áp dụng mã giảm giá. Vui lòng thử lại.';
 end if;
 if p_ip <<= '::ffff:0.0.0.0/96'::inet then
  return '0.0.0.0'::inet+(p_ip-'::ffff:0.0.0.0'::inet);
 end if;
 return p_ip;
end $$;

create function public.sync_coupon_ip_claim() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 update public.coupon_ip_claims set active=new.status in ('pending','processing','completed','refunded')
  where order_id=new.id;
 return null;
exception when unique_violation then
 raise exception 'IP này đã dùng hoặc đang giữ lượt của mã giảm giá này.';
end $$;
create trigger coupon_ip_order_status after update of status on public.orders
 for each row when(old.status is distinct from new.status) execute function public.sync_coupon_ip_claim();

-- Preserve the established checkout transaction, snapshots, seller settlement,
-- inventory locks and idempotency. Only this wrapper can call the old path.
alter function public.create_order(uuid,jsonb,uuid) rename to create_order_without_ip;
revoke all on function public.create_order_without_ip(uuid,jsonb,uuid),
 public.create_order_before_sellers(uuid,jsonb,uuid) from public,anon,authenticated,service_role;

create function public.create_order_with_ip(p_user uuid,p_payload jsonb,p_idempotency uuid,p_ip inet)
returns uuid language plpgsql security definer set search_path='' as $$
declare previous_id uuid; target_id uuid; address inet; code text:=coalesce(p_payload->>'coupon','');
begin
 if code<>'' then address:=public.coupon_host_ip(p_ip); end if;
 select id into previous_id from public.orders where user_id=p_user and idempotency=p_idempotency;
 target_id:=public.create_order_without_ip(p_user,p_payload,p_idempotency);
 -- Retry returns the original order, including historical orders whose IP was
 -- never recorded. A retry from another network cannot consume another IP.
 if code='' or previous_id is not null or exists(select 1 from public.coupon_ip_claims where order_id=target_id) then
  return target_id;
 end if;
 if exists(select 1 from public.orders where id=target_id and status in ('pending','processing','completed','refunded')) then
  begin
   insert into public.coupon_ip_claims(order_id,code,ip) values(target_id,code,address);
  exception when unique_violation then
   raise exception 'IP này đã dùng hoặc đang giữ lượt của mã giảm giá này.';
  end;
 end if;
 return target_id;
end $$;

-- Old callers can still place orders without a coupon. Coupon orders require
-- the explicit server-supplied IP and cannot silently take the legacy path.
create function public.create_order(p_user uuid,p_payload jsonb,p_idempotency uuid)
returns uuid language sql security definer set search_path='' as $$
 select public.create_order_with_ip(p_user,p_payload,p_idempotency,null::inet);
$$;

create function public.quote_coupon_with_ip(p_user uuid,p_code text,p_items jsonb,p_ip inet)
returns jsonb language plpgsql security definer set search_path='' as $$
declare address inet:=public.coupon_host_ip(p_ip); result jsonb;
begin
 result:=public.quote_coupon(p_user,p_code,p_items);
 if exists(select 1 from public.coupon_ip_claims where code=p_code and ip=address and active) then
  raise exception 'IP này đã dùng hoặc đang giữ lượt của mã giảm giá này.';
 end if;
 return result;
end $$;

revoke all on function public.coupon_host_ip(inet),public.sync_coupon_ip_claim(),
 public.create_order_with_ip(uuid,jsonb,uuid,inet),public.create_order(uuid,jsonb,uuid),
 public.quote_coupon_with_ip(uuid,text,jsonb,inet) from public,anon,authenticated,service_role;
grant execute on function public.create_order_with_ip(uuid,jsonb,uuid,inet),
 public.create_order(uuid,jsonb,uuid),public.quote_coupon_with_ip(uuid,text,jsonb,inet) to service_role;

notify pgrst,'reload schema';
commit;
