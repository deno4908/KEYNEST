-- KEYNEST canonical application database SQL.
-- The only maintained SQL source: supabase/database.sql.
-- Fresh Supabase project: execute this whole file once in SQL Editor.
-- Existing project: apply only missing numbered steps; see README.md.
-- This defines the schema/RPCs/RLS; it is not a backup of live customer data.
-- Supabase manages auth and storage schemas separately.
-- Keep step order and identifiers stable. Add future changes at the end.

-- KEYNEST STEP 001_store BEGIN
-- Run once in Supabase SQL Editor on a fresh project.
create extension if not exists pgcrypto;
create table public.profiles (id uuid primary key references auth.users(id) on delete cascade, email text not null, name text not null default '', role text not null default 'customer' check(role in ('customer','admin')), balance bigint not null default 0 check(balance>=0));
create function public.handle_user() returns trigger language plpgsql security definer set search_path=public as $$ begin insert into profiles(id,email,name) values(new.id,new.email,coalesce(new.raw_user_meta_data->>'name','')); return new; end $$;
create trigger new_auth_user after insert on auth.users for each row execute function public.handle_user();
create table public.products(id uuid primary key default gen_random_uuid(),slug text unique not null,name text not null,category text not null check(category in ('game','gift','topup','mmo')),platform text not null,subtitle text not null default '',description text not null default '',image text not null default '',featured boolean not null default false,active boolean not null default true,sort_order integer not null default 0);
create table public.variants(id uuid primary key default gen_random_uuid(),product_id uuid not null references products(id),name text not null,price bigint not null check(price>0),original_price bigint not null check(original_price>0),delivery text not null check(delivery in ('key','manual')),stock integer not null default 0 check(stock>=0),region text not null default 'Global');
create table public.coupons(code text primary key,percent integer not null check(percent between 1 and 100),max_discount bigint not null check(max_discount>0),active boolean not null default true,expires_at timestamptz);
insert into coupons values('WELCOME10',10,100000,true,null);
create table public.orders(id uuid primary key default gen_random_uuid(),user_id uuid not null references profiles(id),number text unique not null default ('KN-'||upper(substr(replace(gen_random_uuid()::text,'-',''),1,12))),subtotal bigint not null,discount bigint not null default 0,total bigint not null check(total>=0),method text not null check(method in ('wallet','sepay')),status text not null check(status in ('pending','processing','completed','expired','cancelled','refunded')),customer_note text not null default '',coupon text not null default '',idempotency uuid not null,fingerprint jsonb not null,created_at timestamptz not null default now(),unique(user_id,idempotency));
create table public.order_items(id uuid primary key default gen_random_uuid(),order_id uuid not null references orders(id),variant_id uuid not null references variants(id),product_id uuid not null references products(id),name text not null,variant_name text not null,price bigint not null,quantity integer not null check(quantity between 1 and 10),delivery text not null);
create table public.inventory(id uuid primary key default gen_random_uuid(),variant_id uuid not null references variants(id),secret text not null,secret_hash text not null,order_id uuid references orders(id),item_id uuid references order_items(id),unique(variant_id,secret_hash));
create table public.payments(id uuid primary key default gen_random_uuid(),user_id uuid not null references profiles(id),order_id uuid unique references orders(id),amount bigint not null check(amount>0),code text unique not null default ('KN'||upper(encode(gen_random_bytes(8),'hex'))),status text not null default 'pending' check(status in ('pending','paid','expired','cancelled')),transaction_id text unique,created_at timestamptz not null default now(),expires_at timestamptz not null default (now()+interval '15 minutes'));
create table public.wallet_ledger(id uuid primary key default gen_random_uuid(),user_id uuid not null references profiles(id),amount bigint not null,description text not null,created_at timestamptz not null default now());
create table public.payment_events(transaction_id text primary key,code text not null,amount bigint not null,outcome text not null,created_at timestamptz not null default now());
create table public.tickets(id uuid primary key default gen_random_uuid(),user_id uuid not null references profiles(id),subject text not null,message text not null,status text not null default 'open',reply text not null default '',created_at timestamptz not null default now());
create table public.reviews(id uuid primary key default gen_random_uuid(),user_id uuid not null references profiles(id),product_id uuid not null references products(id),name text not null,rating integer not null check(rating between 1 and 5),comment text not null,created_at timestamptz not null default now(),unique(user_id,product_id));
create table public.audit_logs(id uuid primary key default gen_random_uuid(),user_id uuid references profiles(id),action text not null,target text not null,created_at timestamptz not null default now());
create index on orders(user_id,created_at desc);
create index on inventory(variant_id) where order_id is null;
create index on order_items(order_id);
create index on payments(status,expires_at);
create index on wallet_ledger(user_id,created_at desc);

-- All money, inventory and order mutations go through service-only transactions.
create function public.release_order(p_order uuid) returns void language plpgsql set search_path=public as $$ declare i record; begin
 for i in select * from order_items where order_id=p_order order by variant_id loop update variants set stock=stock+i.quantity where id=i.variant_id; end loop;
 update inventory set order_id=null,item_id=null where order_id=p_order;
end $$;
create function public.expire_payments() returns void language plpgsql set search_path=public as $$ declare p record; o orders; begin
 for p in select * from payments where status='pending' and expires_at<now() order by id for update skip locked loop
  if p.order_id is not null then select * into o from orders where id=p.order_id for update; if o.status='pending' then perform release_order(o.id); update orders set status='expired' where id=o.id; end if; end if;
  update payments set status='expired' where id=p.id;
 end loop;
end $$;
create function public.create_order(p_user uuid,p_payload jsonb,p_idempotency uuid) returns uuid language plpgsql set search_path=public as $$
declare u profiles; o orders; v variants; pr products; line jsonb; c coupons; sub bigint:=0; disc bigint:=0; oid uuid; iid uuid; inv uuid; n integer; method text:=p_payload->>'method'; has_manual boolean:=false;
begin
 perform expire_payments(); select * into u from profiles where id=p_user for update; if not found then raise exception 'Tài khoản không tồn tại'; end if;
 select * into o from orders where user_id=p_user and idempotency=p_idempotency;
 if found then if o.fingerprint<>p_payload then raise exception 'Mã yêu cầu đã dùng cho giỏ hàng khác'; end if; return o.id; end if;
 if method not in ('wallet','sepay') or jsonb_array_length(p_payload->'items') not between 1 and 20 then raise exception 'Giỏ hàng không hợp lệ'; end if;
 for line in select value from jsonb_array_elements(p_payload->'items') order by value->>'variant_id' loop
  select * into v from variants where id=(line->>'variant_id')::uuid for update;
  if not found then raise exception 'Không tìm thấy gói'; end if;
  select * into pr from products where id=v.product_id and active;
  n:=(line->>'quantity')::integer; if not found or n not between 1 and 10 or v.stock<n then raise exception 'Không đủ tồn kho'; end if;
  if v.delivery='manual' then has_manual:=true; if length(trim(p_payload->>'customer_note'))=0 then raise exception 'Cần UID hoặc thông tin dịch vụ'; end if; end if;
  sub:=sub+v.price*n;
 end loop;
 if coalesce(p_payload->>'coupon','')<>'' then select * into c from coupons where code=p_payload->>'coupon' and active and (expires_at is null or expires_at>now()); if not found then raise exception 'Mã giảm giá không hợp lệ'; end if; disc:=least(sub*c.percent/100,c.max_discount); end if;
 if method='wallet' and u.balance<sub-disc then raise exception 'Số dư ví không đủ'; end if;
 insert into orders(user_id,subtotal,discount,total,method,status,customer_note,coupon,idempotency,fingerprint) values(p_user,sub,disc,sub-disc,method,case when method='sepay' then 'pending' when has_manual then 'processing' else 'completed' end,coalesce(p_payload->>'customer_note',''),coalesce(p_payload->>'coupon',''),p_idempotency,p_payload) returning id into oid;
 for line in select value from jsonb_array_elements(p_payload->'items') order by value->>'variant_id' loop
  select * into v from variants where id=(line->>'variant_id')::uuid; select * into pr from products where id=v.product_id; n:=(line->>'quantity')::integer;
  insert into order_items(order_id,variant_id,product_id,name,variant_name,price,quantity,delivery) values(oid,v.id,pr.id,pr.name,v.name,v.price,n,v.delivery) returning id into iid;
  update variants set stock=stock-n where id=v.id;
  if v.delivery='key' then for j in 1..n loop
   select id into inv from inventory where variant_id=v.id and order_id is null order by id limit 1 for update skip locked;
   if inv is null then raise exception 'Kho mã không đủ'; end if;
   update inventory set order_id=oid,item_id=iid where id=inv;
  end loop; end if;
 end loop;
 if method='wallet' then update profiles set balance=balance-(sub-disc) where id=p_user; insert into wallet_ledger(user_id,amount,description) values(p_user,-(sub-disc),'Thanh toán '||(select number from orders where id=oid));
 else insert into payments(user_id,order_id,amount) values(p_user,oid,sub-disc); end if;
 return oid;
end $$;

create function public.settle_payment(p_transaction text,p_code text,p_amount bigint) returns jsonb language plpgsql set search_path=public as $$ declare p payments; o orders; begin
 perform expire_payments();
 insert into payment_events(transaction_id,code,amount,outcome) values(p_transaction,p_code,p_amount,'received') on conflict do nothing;
 if not found then return jsonb_build_object('duplicate',true); end if;
 select * into p from payments where code=p_code for update;
 if not found or p.status<>'pending' or p.amount<>p_amount then
  update payment_events set outcome='needs_review' where transaction_id=p_transaction;
  insert into audit_logs(action,target) values('payment_needs_review',p_code); return jsonb_build_object('review',true);
 end if;
 if p.order_id is not null then
  select * into o from orders where id=p.order_id for update;
  if o.status<>'pending' then raise exception 'Trạng thái đơn không hợp lệ'; end if;
  update orders set status=case when exists(select 1 from order_items where order_id=o.id and delivery='manual') then 'processing' else 'completed' end where id=o.id;
 else
  update profiles set balance=balance+p_amount where id=p.user_id;
  insert into wallet_ledger(user_id,amount,description) values(p.user_id,p_amount,'Nạp ví '||p_code);
 end if;
 update payments set status='paid',transaction_id=p_transaction where id=p.id;
 update payment_events set outcome='paid' where transaction_id=p_transaction; return jsonb_build_object('paid',true);
end $$;
create function public.cancel_order(p_user uuid,p_order uuid) returns void language plpgsql set search_path=public as $$ declare o orders; p payments; begin
 -- Lock payment first, same order as settlement/expiry, to prevent deadlocks.
 select * into p from payments where order_id=p_order for update;
 select * into o from orders where id=p_order and user_id=p_user for update;
 if not found or o.status<>'pending' then raise exception 'Chỉ hủy đơn chưa thanh toán của bạn'; end if;
 perform release_order(o.id); update orders set status='cancelled' where id=o.id; update payments set status='cancelled' where id=p.id;
end $$;
create function public.refund_order(p_order uuid) returns void language plpgsql set search_path=public as $$ declare o orders; uid uuid; begin
 select user_id into uid from orders where id=p_order; perform 1 from profiles where id=uid for update;
 select * into o from orders where id=p_order for update;
 if not found or o.status not in ('completed','processing') then raise exception 'Đơn không thể hoàn tiền'; end if;
 update profiles set balance=balance+o.total where id=o.user_id;
 insert into wallet_ledger(user_id,amount,description) values(o.user_id,o.total,'Hoàn tiền '||o.number); update orders set status='refunded' where id=o.id;
 -- Delivered codes never return to sale stock.
end $$;
create function public.import_keys(p_variant uuid,p_keys jsonb) returns void language plpgsql set search_path=public as $$ declare v variants; k jsonb; begin
 select * into v from variants where id=p_variant for update; if not found or v.delivery<>'key' then raise exception 'Gói không giao mã'; end if;
 for k in select value from jsonb_array_elements(p_keys) loop insert into inventory(variant_id,secret,secret_hash) values(p_variant,k->>'secret',k->>'hash'); end loop;
 update variants set stock=stock+jsonb_array_length(p_keys) where id=p_variant;
end $$;
create function public.fulfill_order(p_order uuid,p_results jsonb) returns void language plpgsql set search_path=public as $$ declare o orders; i record; n integer:=0; k jsonb; begin
 select * into o from orders where id=p_order for update; if not found or o.status<>'processing' then raise exception 'Đơn không chờ xử lý'; end if;
 if jsonb_array_length(p_results)<>(select coalesce(sum(quantity),0) from order_items where order_id=p_order and delivery='manual') then raise exception 'Cần một kết quả mỗi đơn vị dịch vụ'; end if;
 for i in select * from order_items where order_id=p_order and delivery='manual' order by id loop for j in 1..i.quantity loop
 k:=p_results->n; insert into inventory(variant_id,secret,secret_hash,order_id,item_id) values(i.variant_id,k->>'secret',k->>'hash',o.id,i.id); n:=n+1;
 end loop; end loop; update orders set status='completed' where id=o.id;
end $$;
create function public.save_variant(p_product uuid,p_data jsonb) returns uuid language plpgsql set search_path=public as $$ declare v variants; vid uuid; begin
 if p_data->>'id' is not null then
  select * into v from variants where id=(p_data->>'id')::uuid and product_id=p_product for update;
  if not found then raise exception 'Không tìm thấy gói'; end if;
  if v.delivery<>p_data->>'delivery' then raise exception 'Không đổi kiểu giao của gói'; end if;
  update variants set name=p_data->>'name',price=(p_data->>'price')::bigint,original_price=(p_data->>'original_price')::bigint,region=p_data->>'region',stock=case when v.delivery='key' then v.stock else (p_data->>'stock')::integer end where id=v.id; return v.id;
 end if;
 insert into variants(product_id,name,price,original_price,delivery,region,stock) values(p_product,p_data->>'name',(p_data->>'price')::bigint,(p_data->>'original_price')::bigint,p_data->>'delivery',p_data->>'region',case when p_data->>'delivery'='key' then 0 else (p_data->>'stock')::integer end) returning id into vid;return vid;
end $$;

-- Explicit grants + RLS. Browser cannot edit money, roles, inventory or orders.
do $$ declare t text; begin for t in select tablename from pg_tables where schemaname='public' and tablename in ('profiles','products','variants','coupons','orders','order_items','inventory','payments','wallet_ledger','payment_events','tickets','reviews','audit_logs') loop
 execute format('alter table public.%I enable row level security',t);
 execute format('revoke all on public.%I from anon, authenticated',t);
 execute format('grant all on public.%I to service_role',t);
end loop; end $$;
grant select on products,variants,reviews to anon,authenticated;
grant select on profiles,orders,order_items,payments,wallet_ledger,tickets to authenticated;
create policy products_public on products for select using(active);
create policy variants_public on variants for select using(exists(select 1 from products where products.id=variants.product_id and active));
create policy reviews_public on reviews for select using(true);
create policy profile_owner on profiles for select to authenticated using(id=auth.uid());
create policy orders_owner on orders for select to authenticated using(user_id=auth.uid());
create policy items_owner on order_items for select to authenticated using(exists(select 1 from orders where orders.id=order_items.order_id and user_id=auth.uid()));
create policy payments_owner on payments for select to authenticated using(user_id=auth.uid());
create policy ledger_owner on wallet_ledger for select to authenticated using(user_id=auth.uid());
create policy tickets_owner on tickets for select to authenticated using(user_id=auth.uid());
revoke all on function public.handle_user() from public,anon,authenticated;
revoke all on function public.release_order(uuid),public.expire_payments(),public.create_order(uuid,jsonb,uuid),public.settle_payment(text,text,bigint),public.cancel_order(uuid,uuid),public.refund_order(uuid),public.import_keys(uuid,jsonb),public.fulfill_order(uuid,jsonb),public.save_variant(uuid,jsonb) from public,anon,authenticated;
grant execute on function public.release_order(uuid),public.expire_payments(),public.create_order(uuid,jsonb,uuid),public.settle_payment(text,text,bigint),public.cancel_order(uuid,uuid),public.refund_order(uuid),public.import_keys(uuid,jsonb),public.fulfill_order(uuid,jsonb),public.save_variant(uuid,jsonb) to service_role;
-- KEYNEST STEP 001_store END

-- KEYNEST STEP 002_reconciliation BEGIN
alter table public.payment_events add column credited_user_id uuid references public.profiles(id);
alter table public.payment_events add column credited_at timestamptz;
alter table public.payment_events add column reason text;
create function public.credit_reviewed_payment(p_transaction text,p_user uuid,p_reason text,p_admin uuid) returns void language plpgsql set search_path=public as $$ declare e payment_events; begin
 if not exists(select 1 from profiles where id=p_admin and role='admin') then raise exception 'Không có quyền quản trị'; end if;
 if length(trim(p_reason))<10 then raise exception 'Cần lý do đối soát'; end if;
 perform 1 from profiles where id=p_user for update; if not found then raise exception 'Không tìm thấy khách hàng'; end if;
 select * into e from payment_events where transaction_id=p_transaction for update;
 if not found or e.outcome<>'needs_review' then raise exception 'Giao dịch không chờ đối soát hoặc đã xử lý'; end if;
 update profiles set balance=balance+e.amount where id=p_user;
 insert into wallet_ledger(user_id,amount,description) values(p_user,e.amount,'Đối soát giao dịch '||p_transaction);
 update payment_events set outcome='credited',credited_user_id=p_user,credited_at=now(),reason=p_reason where transaction_id=p_transaction;
 insert into audit_logs(user_id,action,target) values(p_admin,'credit_reviewed_payment',p_transaction);
end $$;
revoke all on function public.credit_reviewed_payment(text,uuid,text,uuid) from public,anon,authenticated;
grant execute on function public.credit_reviewed_payment(text,uuid,text,uuid) to service_role;
-- KEYNEST STEP 002_reconciliation END

-- KEYNEST STEP 003_storefront BEGIN
-- Storefront content; customers can read published banners, only the backend can write.
alter table public.products add column if not exists subcategory text not null default '' check (char_length(subcategory) <= 60);
update public.products set subcategory = case slug
  when 'elden-ring' then 'Hành động & nhập vai'
  when 'black-myth-wukong' then 'Hành động & nhập vai'
  when 'cyberpunk-2077' then 'Thế giới mở'
  when 'red-dead-redemption-2' then 'Thế giới mở'
  when 'hollow-knight' then 'Indie & phiêu lưu'
  when 'stardew-valley' then 'Mô phỏng & thư giãn'
  when 'steam-wallet' then 'Steam Wallet'
  when 'xbox-gift-card' then 'Xbox Gift Card'
  when 'valorant' then 'Valorant'
  when 'genshin-impact' then 'Genshin Impact'
  when 'residential-proxy' then 'Proxy dân cư'
  when 'private-proxy' then 'Proxy IPv4 riêng'
  else platform end where subcategory = '';
create index if not exists products_category_subcategory_idx on public.products(category, subcategory);
create table public.banners (
  id uuid primary key default gen_random_uuid(),
  title text not null check (char_length(title) between 2 and 100),
  eyebrow text not null default '' check (char_length(eyebrow) <= 60),
  description text not null default '' check (char_length(description) <= 240),
  image text not null check (image ~ '^https://shared[.]fastly[.]steamstatic[.]com/[a-zA-Z0-9_./-]+$'),
  href text not null check (href ~ '^/(products/[a-z0-9-]+|catalog([?][^[:space:]\\#]*)?|promotions|guide|wallet|support)$'),
  cta text not null check (char_length(cta) between 2 and 40),
  active boolean not null default false,
  sort_order integer not null default 0 check (sort_order between 0 and 999)
);
alter table public.banners enable row level security;
revoke all on public.banners from anon, authenticated;
grant select on public.banners to anon, authenticated;
grant all on public.banners to service_role;
create policy banners_published on public.banners for select to anon, authenticated using (active = true);
insert into public.banners(title,eyebrow,description,image,href,cta,active,sort_order) values
('Bước vào Lands Between','ELDEN RING / STEAM','Chọn phiên bản, kiểm tra khu vực và bắt đầu hành trình của bạn.','https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/1245620/library_hero.jpg','/products/elden-ring','Khám phá Elden Ring',true,0),
('Viết tiếp truyền thuyết','BLACK MYTH: WUKONG','Một hành trình hành động nhập vai lấy cảm hứng từ Tây Du Ký.','https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/2358720/library_hero.jpg','/products/black-myth-wukong','Xem các phiên bản',true,1),
('Night City đang chờ','CYBERPUNK 2077 / PC','Khám phá thế giới mở của Cyberpunk 2077 trên tài khoản Steam của bạn.','https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/1091500/library_hero.jpg','/products/cyberpunk-2077','Xem game',true,2);
-- KEYNEST STEP 003_storefront END

-- KEYNEST STEP 004_product_feedback BEGIN
-- Public discussion is separate from purchase-verified ratings.
create table public.product_comments (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.products(id) on delete cascade,
  user_id uuid not null references public.profiles(id),
  name text not null,
  body text not null check (char_length(btrim(body)) between 3 and 1000),
  created_at timestamptz not null default now()
);
create index product_comments_product_created on public.product_comments(product_id, created_at desc, id desc);
create index reviews_product_created on public.reviews(product_id, created_at desc, id desc);
alter table public.product_comments enable row level security;
revoke all on public.product_comments from anon, authenticated;
grant select on public.product_comments to anon, authenticated;
grant all on public.product_comments to service_role;
create policy comments_public on public.product_comments for select
  using (exists(select 1 from public.products p where p.id = product_id and p.active));

-- Backend-only aggregate: customer mutations never supply rating totals.
create view public.product_review_stats as
select product_id, count(*)::integer as review_count,
  round(avg(rating)::numeric, 1) as rating_average,
  jsonb_build_array(
    count(*) filter(where rating=1), count(*) filter(where rating=2),
    count(*) filter(where rating=3), count(*) filter(where rating=4),
    count(*) filter(where rating=5)
  ) as rating_counts
from public.reviews group by product_id;
revoke all on public.product_review_stats from public, anon, authenticated;
grant select on public.product_review_stats to service_role;
-- KEYNEST STEP 004_product_feedback END

-- KEYNEST STEP 005_order_warranty BEGIN
alter table public.variants add column warranty_days integer not null default 30 check(warranty_days between 0 and 3650);
alter table public.orders add column paid_at timestamptz, add column completed_at timestamptz;
-- Historic orders retain NULL: their delivery time / purchase-time policy is unknown.
alter table public.order_items add column warranty_days integer check(warranty_days between 0 and 3650),
  add column delivered_at timestamptz, add column product_image text not null default '', add column product_slug text not null default '';
alter table public.tickets add column kind text not null default 'support' check(kind in ('support','warranty')),
  add column order_id uuid references public.orders(id), add column warranty_key_ids uuid[] not null default '{}';
create unique index one_open_warranty_per_order on public.tickets(order_id) where kind='warranty' and status='open';

create function public.stamp_order_times() returns trigger language plpgsql set search_path=public as $$ begin
 if new.status in ('processing','completed') then
  if tg_op='INSERT' then new.paid_at:=coalesce(new.paid_at,now());
  elsif old.status='pending' then new.paid_at:=coalesce(new.paid_at,now()); end if;
 end if;
 if new.status='completed' then new.completed_at:=coalesce(new.completed_at,now()); end if;
 return new;
end $$;
create trigger order_times before insert or update of status on public.orders for each row execute function public.stamp_order_times();
create function public.snapshot_order_item() returns trigger language plpgsql set search_path=public as $$ declare v variants; p products; o orders; begin
 select * into v from variants where id=new.variant_id;
 select * into p from products where id=new.product_id;
 select * into o from orders where id=new.order_id;
 new.warranty_days:=v.warranty_days; new.product_image:=p.image; new.product_slug:=p.slug;
 if o.status='completed' or (o.status='processing' and new.delivery='key') then new.delivered_at:=coalesce(o.paid_at,now()); end if;
 return new;
end $$;
create trigger order_item_snapshot before insert on public.order_items for each row execute function public.snapshot_order_item();
create function public.stamp_item_delivery() returns trigger language plpgsql set search_path=public as $$ begin
 if new.status in ('processing','completed') then
  update order_items set delivered_at=coalesce(delivered_at,now()) where order_id=new.id and (new.status='completed' or delivery='key');
 end if;
 return new;
end $$;
create trigger item_delivery after update of status on public.orders for each row when(old.status is distinct from new.status) execute function public.stamp_item_delivery();

alter function public.save_variant(uuid,jsonb) rename to save_variant_core;
create function public.save_variant(p_product uuid,p_data jsonb) returns uuid language plpgsql set search_path=public as $$ declare vid uuid; begin
 vid:=save_variant_core(p_product,p_data);
 if p_data ? 'warranty_days' then update variants set warranty_days=(p_data->>'warranty_days')::integer where id=vid; end if;
 return vid;
end $$;

create function public.create_warranty(p_user uuid,p_order uuid,p_keys uuid[],p_message text) returns uuid language plpgsql set search_path=public as $$
declare o orders; k uuid; i order_items; tid uuid; begin
 select * into o from orders where id=p_order and user_id=p_user for update;
 if not found then raise exception 'Không tìm thấy đơn hàng'; end if;
 if o.status not in ('processing','completed') then raise exception 'Chỉ gửi bảo hành cho sản phẩm đã nhận, chưa hoàn tiền'; end if;
 if cardinality(p_keys) is null or cardinality(p_keys) not between 1 and 200 or cardinality(p_keys)<>(select count(distinct x) from unnest(p_keys) x) then raise exception 'Chọn sản phẩm bảo hành hợp lệ'; end if;
 if char_length(btrim(p_message)) not between 10 and 3000 then raise exception 'Mô tả cần từ 10 đến 3000 ký tự'; end if;
 if exists(select 1 from tickets where order_id=o.id and kind='warranty' and status='open') then raise exception 'Đơn này đã có yêu cầu bảo hành đang xử lý'; end if;
 foreach k in array p_keys loop
  select oi.* into i from order_items oi join inventory inv on inv.item_id=oi.id where inv.id=k and inv.order_id=o.id and oi.order_id=o.id;
  if not found or (i.delivery='manual' and o.status<>'completed') then raise exception 'Sản phẩm chưa được giao hoặc không thuộc đơn này'; end if;
  if i.warranty_days=0 then raise exception 'Gói sản phẩm không áp dụng bảo hành theo ngày'; end if;
  if i.warranty_days is not null and i.delivered_at is not null and now()>=i.delivered_at+make_interval(days=>i.warranty_days) then raise exception 'Sản phẩm đã hết thời hạn bảo hành'; end if;
 end loop;
 insert into tickets(user_id,subject,message,kind,order_id,warranty_key_ids)
 values(p_user,'Bảo hành đơn '||o.number,btrim(p_message),'warranty',o.id,p_keys) returning id into tid;
 return tid;
end $$;
revoke all on function public.stamp_order_times(),public.snapshot_order_item(),public.stamp_item_delivery(),public.save_variant(uuid,jsonb),public.create_warranty(uuid,uuid,uuid[],text) from public,anon,authenticated;
grant execute on function public.save_variant(uuid,jsonb),public.create_warranty(uuid,uuid,uuid[],text) to service_role;
-- KEYNEST STEP 005_order_warranty END

-- KEYNEST STEP 006_admin_operations BEGIN
-- Uploaded images are public storefront content, served by Node after sanitizing.
-- Browser roles cannot upload directly to this private bucket.
do $$ begin
 if to_regclass('storage.buckets') is not null then
  insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
  values('store-assets','store-assets',false,8388608,array['image/webp'])
  on conflict(id) do nothing;
 end if;
end $$;

alter table tickets add column priority text not null default 'normal' check(priority in ('low','normal','high')),
 add column updated_at timestamptz,
 add constraint ticket_status check(status in ('open','in_progress','closed'));
update tickets set updated_at=created_at;
alter table tickets alter column updated_at set default now(), alter column updated_at set not null;
drop index one_open_warranty_per_order;
create unique index one_open_warranty_per_order on tickets(order_id) where kind='warranty' and status in ('open','in_progress');
create table ticket_messages(
 id uuid primary key default gen_random_uuid(),ticket_id uuid not null references tickets(id),
 author_id uuid references profiles(id),role text not null check(role in ('admin','customer')),
 body text not null check(char_length(btrim(body)) between 3 and 3000),created_at timestamptz default now()
);
insert into ticket_messages(ticket_id,role,body,created_at) select id,'admin',reply,null from tickets where char_length(btrim(reply))>=3;
alter table ticket_messages enable row level security;
revoke all on ticket_messages from public,anon,authenticated;
grant all on ticket_messages to service_role;
grant select on ticket_messages to authenticated;
create policy ticket_messages_owner on ticket_messages for select to authenticated using(exists(select 1 from tickets where tickets.id=ticket_id and tickets.user_id=auth.uid()));
create index on ticket_messages(ticket_id,created_at);

create function add_ticket_message(p_actor uuid,p_ticket uuid,p_body text,p_status text default 'closed',p_priority text default 'normal') returns void language plpgsql set search_path=public as $$
declare t tickets; actor profiles; begin
 select * into actor from profiles where id=p_actor;
 select * into t from tickets where id=p_ticket for update;
 if not found or (actor.role<>'admin' and t.user_id<>p_actor) or actor.id is null then raise exception 'Không tìm thấy yêu cầu hỗ trợ'; end if;
 if actor.role<>'admin' then p_status:='open'; p_priority:=t.priority; end if;
 if p_status not in ('open','in_progress','closed') or p_priority not in ('low','normal','high') then raise exception 'Trạng thái không hợp lệ'; end if;
 if t.kind='warranty' and p_status<>'closed' and exists(select 1 from tickets where order_id=t.order_id and id<>t.id and kind='warranty' and status in ('open','in_progress')) then raise exception 'Đơn này có yêu cầu bảo hành khác đang mở. Vui lòng tiếp tục trong yêu cầu đó'; end if;
 insert into ticket_messages(ticket_id,author_id,role,body) values(t.id,actor.id,actor.role,btrim(p_body));
 update tickets set status=p_status,priority=p_priority,updated_at=now(),reply=case when actor.role='admin' then btrim(p_body) else reply end where id=t.id;
end $$;
revoke all on function add_ticket_message(uuid,uuid,text,text,text) from public,anon,authenticated;
grant execute on function add_ticket_message(uuid,uuid,text,text,text) to service_role;

alter table orders add column refunded_at timestamptz,
 add column refund_method text check(refund_method in ('wallet','external')),
 add column refund_reference text not null default '', add column refund_reason text not null default '',
 add column refund_ticket_id uuid references tickets(id),add column refunded_by uuid references profiles(id);
update orders set refund_method='wallet' where status='refunded';
create function resolve_warranty_refund(p_order uuid,p_ticket uuid,p_actor uuid,p_method text,p_reason text,p_reference text) returns void language plpgsql set search_path=public as $$
declare o orders; t tickets; uid uuid; reply_text text; begin
 if not exists(select 1 from profiles where id=p_actor and role='admin') then raise exception 'Cần quyền quản trị'; end if;
 if p_method is null or p_reason is null or p_method not in ('wallet','external') or char_length(btrim(p_reason)) not between 10 and 2000 or (p_method='external' and char_length(btrim(p_reference)) not between 3 and 200) then raise exception 'Nhập phương thức, lý do và mã giao dịch hoàn tiền hợp lệ'; end if;
 select user_id into uid from orders where id=p_order;
 perform 1 from profiles where id=uid for update;
 select * into o from orders where id=p_order for update;
 if not found or o.status not in ('processing','completed') then raise exception 'Đơn không thể hoàn tiền hoặc đã hoàn trước đó'; end if;
 select * into t from tickets where id=p_ticket and order_id=o.id and user_id=o.user_id and kind='warranty' for update;
 if not found then raise exception 'Hoàn tiền cần gắn với yêu cầu bảo hành của đơn'; end if;
 if p_method='wallet' then
  update profiles set balance=balance+o.total where id=o.user_id;
  insert into wallet_ledger(user_id,amount,description) values(o.user_id,o.total,'Hoàn tiền '||o.number);
 end if;
 update orders set status='refunded',refunded_at=now(),refund_method=p_method,refund_reference=coalesce(p_reference,''),refund_reason=btrim(p_reason),refund_ticket_id=t.id,refunded_by=p_actor where id=o.id;
 reply_text:=case when p_method='wallet' then 'Đã hoàn toàn bộ tiền vào ví KEYNEST. ' else 'Đã xác nhận hoàn tiền bên ngoài. Mã giao dịch: '||p_reference||'. ' end||btrim(p_reason);
 insert into ticket_messages(ticket_id,author_id,role,body) values(t.id,p_actor,'admin',reply_text);
 update tickets set status='closed',reply=reply_text,updated_at=now() where id=t.id;
 insert into audit_logs(user_id,action,target) values(p_actor,'refund_'||p_method,o.id::text);
end $$;
revoke all on function refund_order(uuid) from service_role;
revoke all on function resolve_warranty_refund(uuid,uuid,uuid,text,text,text) from public,anon,authenticated;
grant execute on function resolve_warranty_refund(uuid,uuid,uuid,text,text,text) to service_role;

alter table coupons add column discount_type text not null default 'percent' check(discount_type in ('percent','fixed')),
 add column fixed_amount bigint not null default 0 check(fixed_amount between 0 and 100000000),
 add column min_subtotal bigint not null default 0 check(min_subtotal between 0 and 100000000),
 add column total_limit integer check(total_limit between 1 and 1000000),
 add column per_user_limit integer check(per_user_limit between 1 and 1000000),
 add column starts_at timestamptz,
 add column product_ids uuid[] not null default '{}',
 add column category text not null default 'all' check(category in ('all','game','gift','topup','mmo')),
 add column first_order_only boolean not null default false,
 add constraint coupon_dates check(starts_at is null or expires_at is null or starts_at<expires_at),
 add constraint coupon_fixed_amount check(discount_type<>'fixed' or fixed_amount>0);
create index orders_coupon_usage on orders(coupon,user_id) where status in ('pending','processing','completed','refunded');
create view coupon_usage_stats as select c.code,
 count(o.id) filter(where o.status in ('processing','completed','refunded'))::integer as used_count,
 count(o.id) filter(where o.status='pending')::integer as reserved_count
 from coupons c left join orders o on o.coupon=c.code group by c.code;
revoke all on coupon_usage_stats from public,anon,authenticated;
grant select on coupon_usage_stats to service_role;

create function quote_coupon(p_user uuid,p_code text,p_items jsonb) returns jsonb language plpgsql set search_path=public as $$
declare c coupons; sub bigint; eligible bigint; disc bigint; used integer; own_used integer; begin
 select * into c from coupons where code=p_code and active and (starts_at is null or starts_at<=now()) and (expires_at is null or expires_at>now());
 if not found then raise exception 'Mã giảm giá chưa có hiệu lực hoặc đã hết hạn'; end if;
 select count(*),count(*) filter(where user_id=p_user) into used,own_used from orders where coupon=c.code and status in ('pending','processing','completed','refunded');
 if c.total_limit is not null and used>=c.total_limit then raise exception 'Mã giảm giá đã hết lượt sử dụng'; end if;
 if c.per_user_limit is not null and own_used>=c.per_user_limit then raise exception 'Bạn đã dùng hết lượt của mã giảm giá này'; end if;
 if c.first_order_only and exists(select 1 from orders where user_id=p_user and status in ('pending','processing','completed','refunded')) then raise exception 'Mã chỉ dành cho đơn hàng đầu tiên'; end if;
 if jsonb_array_length(p_items)<>(select count(*) from jsonb_array_elements(p_items) l join variants v on v.id=(l->>'variant_id')::uuid join products p on p.id=v.product_id and p.active) then raise exception 'Sản phẩm không còn bán'; end if;
 select sum(v.price*(l->>'quantity')::integer),coalesce(sum(v.price*(l->>'quantity')::integer) filter(where (c.category='all' or p.category=c.category) and (cardinality(c.product_ids)=0 or p.id=any(c.product_ids))),0)
 into sub,eligible from jsonb_array_elements(p_items) l join variants v on v.id=(l->>'variant_id')::uuid join products p on p.id=v.product_id and p.active;
 if sub<c.min_subtotal then raise exception 'Đơn hàng chưa đạt giá trị tối thiểu để dùng mã'; end if;
 if eligible<=0 then raise exception 'Mã không áp dụng cho sản phẩm trong giỏ hàng'; end if;
 disc:=least(eligible,greatest(sub-1000,0),case when c.discount_type='fixed' then c.fixed_amount else least(eligible*c.percent/100,c.max_discount) end);
 if disc<=0 then raise exception 'Giá trị đơn chưa đủ để áp dụng mã giảm giá'; end if;
 return jsonb_build_object('code',c.code,'subtotal',sub,'discount',disc,'total',sub-disc);
end $$;
revoke all on function quote_coupon(uuid,text,jsonb) from public,anon,authenticated;
grant execute on function quote_coupon(uuid,text,jsonb) to service_role;


create or replace function public.create_order(p_user uuid,p_payload jsonb,p_idempotency uuid) returns uuid language plpgsql set search_path=public as $$
declare u profiles; o orders; v variants; pr products; line jsonb; c coupons; sub bigint:=0; disc bigint:=0; oid uuid; iid uuid; inv uuid; n integer; method text:=p_payload->>'method'; has_manual boolean:=false;
begin
 perform expire_payments(); select * into u from profiles where id=p_user for update; if not found then raise exception 'Tài khoản không tồn tại'; end if;
 select * into o from orders where user_id=p_user and idempotency=p_idempotency;
 if found then if o.fingerprint<>p_payload then raise exception 'Mã yêu cầu đã dùng cho giỏ hàng khác'; end if; return o.id; end if;
 if method not in ('wallet','sepay') or jsonb_array_length(p_payload->'items') not between 1 and 20 then raise exception 'Giỏ hàng không hợp lệ'; end if;
 for line in select value from jsonb_array_elements(p_payload->'items') order by value->>'variant_id' loop
  select * into v from variants where id=(line->>'variant_id')::uuid for update;
  if not found then raise exception 'Không tìm thấy gói'; end if;
  select * into pr from products where id=v.product_id and active;
  n:=(line->>'quantity')::integer; if not found or n not between 1 and 10 or v.stock<n then raise exception 'Không đủ tồn kho'; end if;
  if v.delivery='manual' then has_manual:=true; if length(trim(p_payload->>'customer_note'))=0 then raise exception 'Cần UID hoặc thông tin dịch vụ'; end if; end if;
  sub:=sub+v.price*n;
 end loop;
 if coalesce(p_payload->>'coupon','')<>'' then
  perform 1 from coupons where code=p_payload->>'coupon' for update;
  disc:=(quote_coupon(p_user,p_payload->>'coupon',p_payload->'items')->>'discount')::bigint;
 end if;
 if method='wallet' and u.balance<sub-disc then raise exception 'Số dư ví không đủ'; end if;
 insert into orders(user_id,subtotal,discount,total,method,status,customer_note,coupon,idempotency,fingerprint) values(p_user,sub,disc,sub-disc,method,case when method='sepay' then 'pending' when has_manual then 'processing' else 'completed' end,coalesce(p_payload->>'customer_note',''),coalesce(p_payload->>'coupon',''),p_idempotency,p_payload) returning id into oid;
 for line in select value from jsonb_array_elements(p_payload->'items') order by value->>'variant_id' loop
  select * into v from variants where id=(line->>'variant_id')::uuid; select * into pr from products where id=v.product_id; n:=(line->>'quantity')::integer;
  insert into order_items(order_id,variant_id,product_id,name,variant_name,price,quantity,delivery) values(oid,v.id,pr.id,pr.name,v.name,v.price,n,v.delivery) returning id into iid;
  update variants set stock=stock-n where id=v.id;
  if v.delivery='key' then for j in 1..n loop
   select id into inv from inventory where variant_id=v.id and order_id is null order by id limit 1 for update skip locked;
   if inv is null then raise exception 'Kho mã không đủ'; end if;
   update inventory set order_id=oid,item_id=iid where id=inv;
  end loop; end if;
 end loop;
 if method='wallet' then update profiles set balance=balance-(sub-disc) where id=p_user; insert into wallet_ledger(user_id,amount,description) values(p_user,-(sub-disc),'Thanh toán '||(select number from orders where id=oid));
 else insert into payments(user_id,order_id,amount) values(p_user,oid,sub-disc); end if;
 return oid;
end $$;


create or replace function public.create_warranty(p_user uuid,p_order uuid,p_keys uuid[],p_message text) returns uuid language plpgsql set search_path=public as $$
declare o orders; k uuid; i order_items; tid uuid; begin
 select * into o from orders where id=p_order and user_id=p_user for update;
 if not found then raise exception 'Không tìm thấy đơn hàng'; end if;
 if o.status not in ('processing','completed') then raise exception 'Chỉ gửi bảo hành cho sản phẩm đã nhận, chưa hoàn tiền'; end if;
 if cardinality(p_keys) is null or cardinality(p_keys) not between 1 and 200 or cardinality(p_keys)<>(select count(distinct x) from unnest(p_keys) x) then raise exception 'Chọn sản phẩm bảo hành hợp lệ'; end if;
 if char_length(btrim(p_message)) not between 10 and 3000 then raise exception 'Mô tả cần từ 10 đến 3000 ký tự'; end if;
 if exists(select 1 from tickets where order_id=o.id and kind='warranty' and status in ('open','in_progress')) then raise exception 'Đơn này đã có yêu cầu bảo hành đang xử lý'; end if;
 foreach k in array p_keys loop
  select oi.* into i from order_items oi join inventory inv on inv.item_id=oi.id where inv.id=k and inv.order_id=o.id and oi.order_id=o.id;
  if not found or (i.delivery='manual' and o.status<>'completed') then raise exception 'Sản phẩm chưa được giao hoặc không thuộc đơn này'; end if;
  if i.warranty_days=0 then raise exception 'Gói sản phẩm không áp dụng bảo hành theo ngày'; end if;
  if i.warranty_days is not null and i.delivered_at is not null and now()>=i.delivered_at+make_interval(days=>i.warranty_days) then raise exception 'Sản phẩm đã hết thời hạn bảo hành'; end if;
 end loop;
 insert into tickets(user_id,subject,message,kind,order_id,warranty_key_ids)
 values(p_user,'Bảo hành đơn '||o.number,btrim(p_message),'warranty',o.id,p_keys) returning id into tid;
 return tid;
end $$;
-- KEYNEST STEP 006_admin_operations END

-- KEYNEST STEP 007_catalog_backend BEGIN
-- Service-only catalog search. No inventory secrets or customer data are exposed.
create function public.catalog_normalize(value text) returns text
language sql immutable strict set search_path=public as $$
  select btrim(lower(replace(replace(
    regexp_replace(normalize(value, NFD), '[' || chr(768) || '-' || chr(879) || ']', '', 'g'),
    'đ', 'd'), 'Đ', 'd')))
$$;

create function public.catalog_search(p_filters jsonb) returns jsonb
language plpgsql stable set search_path=public as $$
declare
  per_page integer := coalesce((p_filters->>'page_size')::integer,12);
  requested_page integer := coalesce((p_filters->>'page')::integer,1);
  category_filter text := coalesce(p_filters->>'category','all');
  sort_mode text := coalesce(p_filters->>'sort','featured');
  result jsonb;
begin
  if per_page not between 1 and 48 or requested_page not between 1 and 10000
    or category_filter not in ('all','game','gift','topup','mmo')
    or sort_mode not in ('featured','asc','desc','name') then
    raise exception 'Bộ lọc không hợp lệ';
  end if;
  with active as materialized (
    select p.*, coalesce(nullif(p.subcategory,''),nullif(p.platform,''),'Khác') as group_name
    from products p where p.active
  ), scoped as materialized (
    select * from active where category_filter='all' or category=category_filter
  ), filtered as (
    select p.*, (select min(v.price) from variants v where v.product_id=p.id) as min_price
    from scoped p
    where position(catalog_normalize(coalesce(p_filters->>'q','')) in
      catalog_normalize(p.name || ' ' || p.platform || ' ' || p.description || ' ' || p.group_name))>0
      and (coalesce(p_filters->>'sub','')='' or p.group_name=p_filters->>'sub')
      and (coalesce(p_filters->>'platform','')='' or p.platform=p_filters->>'platform')
      and exists(select 1 from variants v where v.product_id=p.id
        and v.price >= coalesce((p_filters->>'min')::bigint,0)
        and v.price <= coalesce((p_filters->>'max')::bigint,100000000)
        and (coalesce(p_filters->>'stock','0')<>'1' or v.stock>0)
        and (coalesce(p_filters->>'sale','0')<>'1' or v.original_price>v.price)
        and (coalesce(p_filters->>'delivery','')='' or v.delivery=p_filters->>'delivery')
        and (coalesce(p_filters->>'region','')='' or v.region=p_filters->>'region'))
  ), ranked as materialized (
    select *,row_number() over(order by
      case when sort_mode='asc' then min_price end asc,
      case when sort_mode='desc' then min_price end desc,
      case when sort_mode='name' then name end asc,
      case when sort_mode='featured' then featured end desc,
      case when sort_mode='featured' then sort_order end asc,id asc) as rank
    from filtered
  ), totals as (
    select count(*)::integer as total, greatest(1,ceil(count(*)::numeric/per_page)::integer) as pages from ranked
  ), pagination as (
    select *,least(requested_page,pages) as page from totals
  ), selected as (
    select r.* from ranked r cross join pagination pg
    where r.rank > (pg.page-1)*per_page and r.rank <= pg.page*per_page
  ), items as (
    select (to_jsonb(p)-'group_name'-'min_price'-'rank') || jsonb_build_object(
      'variants',coalesce((select jsonb_agg(to_jsonb(v) order by v.price,v.id) from variants v where v.product_id=p.id),'[]'::jsonb),
      'review_count',coalesce(s.review_count,0),
      'rating_average',coalesce(s.rating_average,0),
      'rating_counts',coalesce(s.rating_counts,'[0,0,0,0,0]'::jsonb)) as item,p.rank
    from selected p left join product_review_stats s on s.product_id=p.id
  )
  select jsonb_build_object('items',coalesce((select jsonb_agg(item order by rank) from items),'[]'::jsonb),
    'total',pg.total,'page',pg.page,'page_size',per_page,'pages',pg.pages,
    'facets',jsonb_build_object(
      'groups',coalesce((select jsonb_agg(g order by g) from (select distinct group_name g from scoped) x),'[]'::jsonb),
      'platforms',coalesce((select jsonb_agg(g order by g) from (select distinct platform g from scoped) x),'[]'::jsonb),
      'regions',coalesce((select jsonb_agg(g order by g) from (select distinct v.region g from variants v join scoped s on s.id=v.product_id) x),'[]'::jsonb),
      'categories',(select jsonb_object_agg(c,(select count(*) from active where c='all' or category=c))
        from unnest(array['all','game','gift','topup','mmo']) c))) into result from pagination pg;
  return result;
end $$;
revoke all on function public.catalog_normalize(text),public.catalog_search(jsonb) from public,anon,authenticated;
grant execute on function public.catalog_normalize(text),public.catalog_search(jsonb) to service_role;
-- KEYNEST STEP 007_catalog_backend END

-- KEYNEST STEP 008_operations BEGIN
-- Server-owned account controls, session revocation and customer notifications.
create table account_controls (
 user_id uuid primary key references profiles(id), suspended boolean not null default false,
 reason text not null default '', updated_at timestamptz not null default now()
);
create table app_sessions (
 id uuid primary key default gen_random_uuid(), user_id uuid not null references profiles(id),
 token_hash text not null unique, user_agent text not null default '',
 created_at timestamptz not null default now(), revoked_at timestamptz
);
create index on app_sessions(user_id,created_at desc);
create table notifications (
 id text primary key, user_id uuid not null references profiles(id),
 title text not null, href text not null, created_at timestamptz not null default now(), read_at timestamptz
);
create index on notifications(user_id,created_at desc);
alter table account_controls enable row level security;
alter table app_sessions enable row level security;
alter table notifications enable row level security;
revoke all on account_controls,app_sessions,notifications from public,anon,authenticated;
grant all on account_controls,app_sessions,notifications to service_role;

create function notify_store_event() returns trigger language plpgsql set search_path=public as $$
declare uid uuid;
begin
 if TG_TABLE_NAME='orders' then
  if TG_OP='UPDATE' then if new.status=old.status then return new; end if; end if;
  insert into notifications(id,user_id,title,href)
   values('order:'||new.id||':'||new.status,new.user_id,'Đơn '||new.number||': '||new.status,'/orders/'||new.id) on conflict do nothing;
 elsif TG_TABLE_NAME='ticket_messages' then
  if new.role='admin' then
   select user_id into uid from tickets where id=new.ticket_id;
   insert into notifications(id,user_id,title,href)
    values('reply:'||new.id,uid,'Có phản hồi mới cho yêu cầu hỗ trợ','/support') on conflict do nothing;
  end if;
 elsif TG_TABLE_NAME='payments' then
  if new.status='paid' and new.order_id is null and old.status is distinct from new.status then
   insert into notifications(id,user_id,title,href)
    values('topup:'||new.id,new.user_id,'Nạp ví thành công: '||new.amount||' VND','/wallet') on conflict do nothing;
  end if;
 end if;
 return new;
end $$;
create trigger order_notification after insert or update on orders for each row execute function notify_store_event();
create trigger ticket_notification after insert on ticket_messages for each row execute function notify_store_event();
create trigger topup_notification after update on payments for each row execute function notify_store_event();
revoke all on function notify_store_event() from public,anon,authenticated;

create function set_customer_access(p_actor uuid,p_user uuid,p_suspended boolean,p_reason text) returns void
language plpgsql set search_path=public as $$
begin
 if not exists(select 1 from profiles where id=p_actor and role='admin') then raise exception 'Không có quyền quản trị'; end if;
 perform 1 from profiles where id=p_user and role='customer' for update;
 if not found then raise exception 'Chỉ thay đổi quyền truy cập của khách hàng'; end if;
 insert into account_controls(user_id,suspended,reason) values(p_user,p_suspended,p_reason)
 on conflict(user_id) do update set suspended=excluded.suspended,reason=excluded.reason,updated_at=now();
 if p_suspended then update app_sessions set revoked_at=now() where user_id=p_user and revoked_at is null; end if;
 insert into audit_logs(user_id,action,target) values(p_actor,'customer_access',p_user||':'||p_suspended||':'||p_reason);
end $$;
revoke all on function set_customer_access(uuid,uuid,boolean,text) from public,anon,authenticated;
grant execute on function set_customer_access(uuid,uuid,boolean,text) to service_role;

create function discard_inventory(p_actor uuid,p_id uuid,p_reason text) returns void
language plpgsql set search_path=public as $$
declare vid uuid; row_inventory inventory;
begin
 if not exists(select 1 from profiles where id=p_actor and role='admin') then raise exception 'Không có quyền quản trị'; end if;
 select variant_id into vid from inventory where id=p_id;
 if vid is null then raise exception 'Không tìm thấy mã kho'; end if;
 -- Same variant -> inventory lock order as checkout/import.
 perform 1 from variants where id=vid for update;
 select * into row_inventory from inventory where id=p_id for update;
 if not found or row_inventory.order_id is not null then raise exception 'Chỉ loại mã chưa được giữ cho đơn hàng'; end if;
 update variants set stock=stock-1 where id=vid and stock>0;
 if not found then raise exception 'Tồn kho không hợp lệ'; end if;
 delete from inventory where id=p_id;
 insert into audit_logs(user_id,action,target) values(p_actor,'inventory_discard',p_id||':'||p_reason);
end $$;
revoke all on function discard_inventory(uuid,uuid,text) from public,anon,authenticated;
grant execute on function discard_inventory(uuid,uuid,text) to service_role;
-- KEYNEST STEP 008_operations END

-- KEYNEST STEP 009_oauth_avatar BEGIN
alter table public.profiles add column avatar_url text;

-- Provider metadata is user-controlled: accept only HTTPS image CDN URLs.
create function public.oauth_avatar(metadata jsonb) returns text
language sql immutable set search_path=public as $$
 select value from (values (1,metadata->>'avatar_url'),(2,metadata->>'picture')) as candidates(priority,value)
 where length(value) <= 2048
 and value ~ '^https://([a-zA-Z0-9-]+[.]googleusercontent[.]com|cdn[.]discordapp[.]com|media[.]discordapp[.]net)/[^[:space:]]+$'
 order by priority limit 1
$$;
revoke all on function public.oauth_avatar(jsonb) from public,anon,authenticated;
grant execute on function public.oauth_avatar(jsonb) to service_role;

create or replace function public.handle_user() returns trigger
language plpgsql security definer set search_path=public as $$
begin
 insert into public.profiles(id,email,name,avatar_url)
 values(new.id,new.email,coalesce(new.raw_user_meta_data->>'name',''),public.oauth_avatar(new.raw_user_meta_data));
 return new;
end $$;

create function public.sync_oauth_avatar() returns trigger
language plpgsql security definer set search_path=public as $$
begin
 update public.profiles set avatar_url=public.oauth_avatar(new.raw_user_meta_data)
 where id=new.id and avatar_url is distinct from public.oauth_avatar(new.raw_user_meta_data);
 return new;
end $$;
revoke all on function public.sync_oauth_avatar() from public,anon,authenticated;
create trigger sync_user_avatar after update of raw_user_meta_data on auth.users
for each row execute function public.sync_oauth_avatar();

-- Existing OAuth accounts also receive their current provider image.
update public.profiles p set avatar_url=public.oauth_avatar(u.raw_user_meta_data)
from auth.users u where u.id=p.id;
-- KEYNEST STEP 009_oauth_avatar END

-- KEYNEST STEP 010_avatar_upload BEGIN
alter table public.profiles add column avatar_source text not null default 'oauth'
 check (avatar_source in ('oauth','upload'));

-- A user-selected photo must survive subsequent social sign-ins.
create or replace function public.sync_oauth_avatar() returns trigger
language plpgsql security definer set search_path=public as $$
begin
 update public.profiles set avatar_url=public.oauth_avatar(new.raw_user_meta_data)
 where id=new.id and avatar_source='oauth'
 and avatar_url is distinct from public.oauth_avatar(new.raw_user_meta_data);
 return new;
end $$;
-- KEYNEST STEP 010_avatar_upload END

-- KEYNEST STEP 011_admin_notifications BEGIN
alter table public.notifications add column body text not null default '';
create table public.notification_campaigns (
 id uuid primary key, actor uuid not null references public.profiles(id),
 title text not null, body text not null, email text, recipients integer not null default 0,
 created_at timestamptz not null default now()
);
alter table public.notification_campaigns enable row level security;
revoke all on public.notification_campaigns from public,anon,authenticated;
grant all on public.notification_campaigns to service_role;

create function public.send_store_notification(p_id uuid,p_actor uuid,p_title text,p_body text,p_email text default null)
returns integer language plpgsql security definer set search_path=public as $$
declare n integer; existing notification_campaigns;
begin
 if not exists(select 1 from profiles where id=p_actor and role='admin') then raise exception 'Không có quyền quản trị'; end if;
 if length(trim(p_title)) not between 3 and 150 or length(trim(p_body)) not between 3 and 3000 then raise exception 'Nội dung không hợp lệ'; end if;
 perform pg_advisory_xact_lock(hashtextextended(p_id::text,0));
 select * into existing from notification_campaigns where id=p_id;
 if found then
  if existing.actor<>p_actor or existing.title<>p_title or existing.body<>p_body or existing.email is distinct from p_email then raise exception 'Mã gửi đã được sử dụng'; end if;
  return existing.recipients;
 end if;
 insert into notification_campaigns(id,actor,title,body,email) values(p_id,p_actor,p_title,p_body,p_email);
 insert into notifications(id,user_id,title,body,href)
 select 'campaign:'||p_id||':'||id,id,p_title,p_body,'/account'
 from profiles where (p_email is null and role='customer') or (p_email is not null and lower(email)=lower(p_email));
 get diagnostics n=row_count;
 if p_email is not null and n=0 then raise exception 'Không tìm thấy tài khoản'; end if;
 update notification_campaigns set recipients=n where id=p_id;
 insert into audit_logs(user_id,action,target) values(p_actor,'send_notification',p_id::text);
 return n;
end $$;
revoke all on function public.send_store_notification(uuid,uuid,text,text,text) from public,anon,authenticated;
grant execute on function public.send_store_notification(uuid,uuid,text,text,text) to service_role;

create function public.notify_ticket_completed() returns trigger language plpgsql set search_path=public as $$
begin
 if new.status='closed' and old.status is distinct from new.status then
  insert into notifications(id,user_id,title,body,href)
  values(gen_random_uuid()::text,new.user_id,
   case when new.kind='warranty' then 'Yêu cầu bảo hành đã được xử lý' else 'Yêu cầu hỗ trợ đã được xử lý' end,
   new.subject||' — Mở yêu cầu để xem kết quả và phản hồi.', '/support');
 end if;
 return new;
end $$;
create trigger ticket_completed_notification after update of status on public.tickets for each row execute function public.notify_ticket_completed();
revoke all on function public.notify_ticket_completed() from public,anon,authenticated;
-- KEYNEST STEP 011_admin_notifications END

-- KEYNEST STEP 012_announcements BEGIN
create table public.store_announcements (
 id uuid primary key, title text not null check(length(title) between 3 and 150),
 body text not null check(length(body) between 3 and 3000),
 active boolean not null default true, created_at timestamptz not null default now()
);
alter table public.store_announcements enable row level security;
revoke all on public.store_announcements from public,anon,authenticated;
grant all on public.store_announcements to service_role;
create index on public.store_announcements(active,created_at desc);
-- KEYNEST STEP 012_announcements END

-- KEYNEST STEP 013_notification_deletion BEGIN
alter table public.notification_campaigns add column deleted_at timestamptz;
create function public.delete_store_campaign(p_id uuid,p_actor uuid) returns void
language plpgsql security definer set search_path=public as $$
begin
 if not exists(select 1 from profiles where id=p_actor and role='admin') then raise exception 'Không có quyền quản trị'; end if;
 perform pg_advisory_xact_lock(hashtextextended(p_id::text,0));
 -- Retain the campaign ID so retries cannot send a deleted campaign again.
 update notification_campaigns set deleted_at=now() where id=p_id and deleted_at is null;
 delete from notifications where id like 'campaign:'||p_id||':%';
 insert into audit_logs(user_id,action,target) values(p_actor,'delete_notification',p_id::text);
end $$;
revoke all on function public.delete_store_campaign(uuid,uuid) from public,anon,authenticated;
grant execute on function public.delete_store_campaign(uuid,uuid) to service_role;
-- KEYNEST STEP 013_notification_deletion END

-- KEYNEST STEP 014_coupon_pin BEGIN
alter table public.coupons add column pinned boolean not null default false;
-- KEYNEST STEP 014_coupon_pin END

-- KEYNEST STEP 015_permission_hardening BEGIN
-- Browser roles may read only where earlier grants and RLS allow it.
-- All application writes and business RPCs must pass through the Node API.
revoke create on schema public from public, anon, authenticated;

do $$ declare r record; begin
 for r in
  select c.oid, c.relname, c.relkind from pg_class c
  join pg_namespace n on n.oid=c.relnamespace
  where n.nspname='public' and c.relkind in ('r','p','v','m','S')
  and not exists(select 1 from pg_depend d where d.classid='pg_class'::regclass and d.objid=c.oid and d.deptype='e')
 loop
  if r.relkind='S' then
   execute format('revoke all on sequence public.%I from public,anon,authenticated',r.relname);
  else
   execute format('revoke insert,update,delete,truncate,references,trigger on table public.%I from public,anon,authenticated',r.relname);
   -- Table-level REVOKE does not remove explicit column grants.
   execute (select format('revoke insert (%s),update (%s),references (%s) on public.%I from public,anon,authenticated',
    string_agg(quote_ident(attname),','),string_agg(quote_ident(attname),','),string_agg(quote_ident(attname),','),r.relname)
    from pg_attribute where attrelid=r.oid and attnum>0 and not attisdropped);
   if r.relkind in ('r','p') then
    execute format('alter table public.%I enable row level security',r.relname);
   end if;
  end if;
 end loop;
 for r in
  select p.oid::regprocedure as signature from pg_proc p
  join pg_namespace n on n.oid=p.pronamespace
  where n.nspname='public' and p.prokind='f'
  and not exists(select 1 from pg_depend d where d.classid='pg_proc'::regclass and d.objid=p.oid and d.deptype='e')
 loop
  execute format('revoke execute on function %s from public,anon,authenticated',r.signature);
 end loop;
end $$;

-- Defaults apply to objects created by the role running this migration.
-- New migrations must still explicitly grant access and enable RLS.
alter default privileges revoke execute on functions from public,anon,authenticated;
alter default privileges revoke all on tables from public,anon,authenticated;
alter default privileges revoke all on sequences from public,anon,authenticated;
alter default privileges in schema public revoke execute on functions from public,anon,authenticated;
alter default privileges in schema public revoke all on tables from public,anon,authenticated;
alter default privileges in schema public revoke all on sequences from public,anon,authenticated;
-- KEYNEST STEP 015_permission_hardening END

-- KEYNEST STEP 016_categories BEGIN
begin;
create table public.categories (
 id text primary key check(id ~ '^[a-z][a-z0-9-]{0,39}$' and id not in ('all','constructor','prototype')),
 name text not null check(length(btrim(name)) between 2 and 60),
 sort_order integer not null default 0 check(sort_order between 0 and 9999)
);
insert into public.categories(id,name,sort_order) values
 ('game','Game key',0),('gift','Gift card',1),('topup','Nạp game',2),('mmo','MMO & Proxy',3);
alter table public.categories enable row level security;
revoke all on public.categories from public,anon,authenticated;
grant select on public.categories to anon,authenticated;
grant all on public.categories to service_role;
create policy categories_public on public.categories for select to anon,authenticated using(true);
alter table public.products drop constraint products_category_check;
alter table public.products add constraint products_category_fkey foreign key(category) references public.categories(id);
alter table public.coupons drop constraint coupons_category_check;
alter table public.coupons add constraint coupons_category_check check(category ~ '^[a-z][a-z0-9-]{0,39}$');

create or replace function public.catalog_search(p_filters jsonb) returns jsonb
language plpgsql stable set search_path=public as $$
declare
  per_page integer := coalesce((p_filters->>'page_size')::integer,12);
  requested_page integer := coalesce((p_filters->>'page')::integer,1);
  category_filter text := coalesce(p_filters->>'category','all');
  sort_mode text := coalesce(p_filters->>'sort','featured');
  result jsonb;
begin
  if per_page not between 1 and 48 or requested_page not between 1 and 10000
    or category_filter !~ '^[a-z][a-z0-9-]{0,39}$'
    or sort_mode not in ('featured','asc','desc','name') then
    raise exception 'Bộ lọc không hợp lệ';
  end if;
  with active as materialized (
    select p.*, coalesce(nullif(p.subcategory,''),nullif(p.platform,''),'Khác') as group_name
    from products p where p.active
  ), scoped as materialized (
    select * from active where category_filter='all' or category=category_filter
  ), filtered as (
    select p.*, (select min(v.price) from variants v where v.product_id=p.id) as min_price
    from scoped p
    where position(catalog_normalize(coalesce(p_filters->>'q','')) in
      catalog_normalize(p.name || ' ' || p.platform || ' ' || p.description || ' ' || p.group_name))>0
      and (coalesce(p_filters->>'sub','')='' or p.group_name=p_filters->>'sub')
      and (coalesce(p_filters->>'platform','')='' or p.platform=p_filters->>'platform')
      and exists(select 1 from variants v where v.product_id=p.id
        and v.price >= coalesce((p_filters->>'min')::bigint,0)
        and v.price <= coalesce((p_filters->>'max')::bigint,100000000)
        and (coalesce(p_filters->>'stock','0')<>'1' or v.stock>0)
        and (coalesce(p_filters->>'sale','0')<>'1' or v.original_price>v.price)
        and (coalesce(p_filters->>'delivery','')='' or v.delivery=p_filters->>'delivery')
        and (coalesce(p_filters->>'region','')='' or v.region=p_filters->>'region'))
  ), ranked as materialized (
    select *,row_number() over(order by
      case when sort_mode='asc' then min_price end asc,
      case when sort_mode='desc' then min_price end desc,
      case when sort_mode='name' then name end asc,
      case when sort_mode='featured' then featured end desc,
      case when sort_mode='featured' then sort_order end asc,id asc) as rank
    from filtered
  ), totals as (
    select count(*)::integer as total, greatest(1,ceil(count(*)::numeric/per_page)::integer) as pages from ranked
  ), pagination as (
    select *,least(requested_page,pages) as page from totals
  ), selected as (
    select r.* from ranked r cross join pagination pg
    where r.rank > (pg.page-1)*per_page and r.rank <= pg.page*per_page
  ), items as (
    select (to_jsonb(p)-'group_name'-'min_price'-'rank') || jsonb_build_object(
      'variants',coalesce((select jsonb_agg(to_jsonb(v) order by v.price,v.id) from variants v where v.product_id=p.id),'[]'::jsonb),
      'review_count',coalesce(s.review_count,0),
      'rating_average',coalesce(s.rating_average,0),
      'rating_counts',coalesce(s.rating_counts,'[0,0,0,0,0]'::jsonb)) as item,p.rank
    from selected p left join product_review_stats s on s.product_id=p.id
  )
  select jsonb_build_object('items',coalesce((select jsonb_agg(item order by rank) from items),'[]'::jsonb),
    'total',pg.total,'page',pg.page,'page_size',per_page,'pages',pg.pages,
    'facets',jsonb_build_object(
      'groups',coalesce((select jsonb_agg(g order by g) from (select distinct group_name g from scoped) x),'[]'::jsonb),
      'platforms',coalesce((select jsonb_agg(g order by g) from (select distinct platform g from scoped) x),'[]'::jsonb),
      'regions',coalesce((select jsonb_agg(g order by g) from (select distinct v.region g from variants v join scoped s on s.id=v.product_id) x),'[]'::jsonb),
      'categories',(select jsonb_object_agg(c,(select count(*) from active where c='all' or category=c))
        from (select 'all' as c union all select id from public.categories) category_rows))) into result from pagination pg;
  return result;
end $$;
revoke all on function public.catalog_normalize(text),public.catalog_search(jsonb) from public,anon,authenticated;
grant execute on function public.catalog_normalize(text),public.catalog_search(jsonb) to service_role;
commit;
-- KEYNEST STEP 016_categories END

-- KEYNEST STEP 017_registration BEGIN
begin;
-- Separate the reserved registration name from editable/OAuth display names.
alter table public.profiles add column registration_name text;
create unique index profiles_registration_name_unique on public.profiles(registration_name);
-- Preserve existing accounts even if they already share a display name.
with names as (
 select id, lower(btrim(name)) as normalized,
 row_number() over(partition by lower(btrim(name)) order by id) as n
 from public.profiles where btrim(name)<>''
)
update public.profiles p set registration_name=n.normalized
from names n where p.id=n.id and n.n=1;

create or replace function public.handle_user() returns trigger
language plpgsql security definer set search_path=public as $$
begin
 insert into public.profiles(id,email,name,avatar_url,registration_name)
 values(new.id,new.email,coalesce(new.raw_user_meta_data->>'name',''),
 public.oauth_avatar(new.raw_user_meta_data),
 nullif(lower(btrim(new.raw_user_meta_data->>'registration_name')),''));
 return new;
end $$;
revoke all on function public.handle_user() from public,anon,authenticated;

create function public.registration_conflicts(p_email text,p_name text) returns jsonb
language sql stable security definer set search_path=public as $$
 select jsonb_build_object(
 'email',exists(select 1 from auth.users where lower(email)=lower(btrim(p_email))),
 'name',exists(select 1 from public.profiles where registration_name=lower(btrim(p_name))
 or lower(btrim(name))=lower(btrim(p_name))))
$$;
revoke all on function public.registration_conflicts(text,text) from public,anon,authenticated;
grant execute on function public.registration_conflicts(text,text) to service_role;
commit;
-- KEYNEST STEP 017_registration END

-- KEYNEST STEP 018_product_usage_notes BEGIN
-- Public product instructions; never store passwords or delivery keys here.
alter table public.products
  add column usage_notes text not null default ''
  check (length(usage_notes) <= 10000);
-- KEYNEST STEP 018_product_usage_notes END

-- KEYNEST STEP 019_reuse_wallet_topups BEGIN
-- Keep expired rows for late bank transfers and reconciliation.
create or replace function public.create_wallet_topup(p_user uuid, p_amount bigint)
returns public.payments language plpgsql security definer set search_path=public as $$
declare result public.payments;
begin
  if p_amount is null or p_amount < 10000 or p_amount > 50000000 then
    raise exception 'Số tiền nạp không hợp lệ';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('wallet-topup:' || p_user::text || ':' || p_amount::text, 0));
  select * into result from public.payments
    where user_id=p_user and amount=p_amount and order_id is null
      and status='pending' and expires_at > clock_timestamp()
    order by created_at desc, id limit 1 for update;
  if found and result.expires_at > clock_timestamp() then return result; end if;
  insert into public.payments(user_id, amount) values(p_user,p_amount) returning * into result;
  return result;
end $$;
revoke all on function public.create_wallet_topup(uuid,bigint) from public,anon,authenticated;
grant execute on function public.create_wallet_topup(uuid,bigint) to service_role;
create index if not exists payments_pending_wallet_lookup
  on public.payments(user_id,amount,created_at desc) where order_id is null and status='pending';
-- KEYNEST STEP 019_reuse_wallet_topups END

-- KEYNEST STEP 020_wallet_topup_amount_step BEGIN
-- Enforce the displayed 1,000 VND step even for direct API/RPC calls.
create or replace function public.create_wallet_topup(p_user uuid, p_amount bigint)
returns public.payments language plpgsql security definer set search_path=public as $$
declare result public.payments;
begin
  if p_amount is null or p_amount < 10000 or p_amount > 50000000 or p_amount % 1000 <> 0 then
    raise exception 'Số tiền nạp không hợp lệ';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('wallet-topup:' || p_user::text || ':' || p_amount::text, 0));
  select * into result from public.payments
    where user_id=p_user and amount=p_amount and order_id is null
      and status='pending' and expires_at > clock_timestamp()
    order by created_at desc, id limit 1 for update;
  if found and result.expires_at > clock_timestamp() then return result; end if;
  insert into public.payments(user_id, amount) values(p_user,p_amount) returning * into result;
  return result;
end $$;
revoke all on function public.create_wallet_topup(uuid,bigint) from public,anon,authenticated;
grant execute on function public.create_wallet_topup(uuid,bigint) to service_role;
-- KEYNEST STEP 020_wallet_topup_amount_step END

-- KEYNEST STEP 021_ticket_deletion BEGIN
-- Retain support/warranty history while removing deleted requests from the inbox.
alter table public.tickets add column deleted_at timestamptz;
-- KEYNEST STEP 021_ticket_deletion END

-- KEYNEST STEP 022_sellers BEGIN
-- Seller ownership, immutable purchase-time fees, transactional wallet settlement.
alter table profiles drop constraint profiles_role_check;
alter table profiles add constraint profiles_role_check check(role in ('customer','admin','seller'));
alter table profiles add column seller_name text not null default '',
 add column seller_social_links jsonb not null default '[]',
 add column seller_terms_version text,
 add column seller_terms_accepted_at timestamptz,
 add column seller_debt bigint not null default 0 check(seller_debt>=0);
alter table ticket_messages drop constraint ticket_messages_role_check;
alter table ticket_messages add constraint ticket_messages_role_check check(role in ('admin','customer','seller'));
alter table products add column seller_id uuid references profiles(id);
create index on products(seller_id);
alter table order_items add column seller_id uuid references profiles(id),
 add column seller_name text, add column seller_fee_bps integer check(seller_fee_bps between 0 and 10000),
 add column seller_gross bigint, add column seller_fee bigint, add column seller_net bigint,
 add column seller_settled_at timestamptz, add column seller_reversed_at timestamptz;
create index on order_items(seller_id,order_id);
create table seller_settings(id boolean primary key default true check(id), fee_bps integer not null check(fee_bps between 0 and 10000));
insert into seller_settings values(true,700);
create table seller_withdrawals(
 id uuid primary key default gen_random_uuid(),user_id uuid not null references profiles(id),
 amount bigint not null check(amount between 50000 and 100000000),
 bank text not null, account_number text not null, account_name text not null,
 status text not null default 'pending' check(status in ('pending','paid','rejected','cancelled')),
 reference text not null default '',reason text not null default '',
 created_at timestamptz not null default now(),resolved_at timestamptz,resolved_by uuid references profiles(id),
 idempotency uuid not null,unique(user_id,idempotency));
alter table seller_settings enable row level security;
alter table seller_withdrawals enable row level security;
grant all on seller_settings,seller_withdrawals to service_role;

create function require_seller(p_user uuid) returns void language plpgsql set search_path=public as $$ begin
 perform 1 from profiles where id=p_user and role='seller' and seller_terms_version='2026-10-11-v1'
 and jsonb_array_length(seller_social_links)>0 for update;
 if not found then raise exception 'Cần hoàn tất hồ sơ và điều khoản người bán'; end if;
 if exists(select 1 from account_controls where user_id=p_user and suspended) then raise exception 'Người bán đang bị khóa'; end if;
end $$;
create function snapshot_seller_item() returns trigger language plpgsql set search_path=public as $$ declare sid uuid; begin
 select seller_id into sid from products where id=new.product_id;
 if sid is not null then
  perform require_seller(sid);
  if sid=(select user_id from orders where id=new.order_id) then raise exception 'Không thể mua sản phẩm của chính mình'; end if;
  new.seller_id:=sid;
  select coalesce(nullif(seller_name,''),name) into new.seller_name from profiles where id=sid;
  select fee_bps into new.seller_fee_bps from seller_settings where id;
 end if;
 return new;
end $$;
create trigger seller_item_snapshot before insert on order_items for each row execute function snapshot_seller_item();

create function settle_seller_revenue(p_order uuid) returns void language plpgsql set search_path=public as $$
declare o orders; i order_items; u profiles; w seller_withdrawals; cumulative numeric:=0; previous numeric; gross bigint; fee bigint; net bigint; offset_amount bigint; credited bigint;
begin
 select * into o from orders where id=p_order for update;
 if o.status not in ('processing','completed','refunded') then return; end if;
 -- Lock seller balances consistently, and serialize payouts/refunds/withdrawals.
 perform 1 from profiles where id in (select seller_id from order_items where order_id=o.id) order by id for update;
 for i in select * from order_items where order_id=o.id order by id for update loop
  previous:=cumulative; cumulative:=cumulative+i.price::numeric*i.quantity;
  if i.seller_id is null then continue; end if;
  select * into u from profiles where id=i.seller_id;
  if o.status='refunded' then
   if i.seller_settled_at is null or i.seller_reversed_at is not null then continue; end if;
   for w in select * from seller_withdrawals where user_id=u.id and status='pending' order by id for update loop
    update seller_withdrawals set status='cancelled',reason='Hủy để đối soát hoàn tiền đơn hàng',resolved_at=now() where id=w.id;
    update profiles set balance=balance+w.amount where id=u.id;
    insert into wallet_ledger(user_id,amount,description) values(u.id,w.amount,'Hủy yêu cầu rút '||w.id||' để đối soát');
   end loop;
   select * into u from profiles where id=i.seller_id;
   credited:=least(u.balance,i.seller_net);
   update profiles set balance=balance-credited,seller_debt=seller_debt+i.seller_net-credited where id=u.id;
   update order_items set seller_reversed_at=now() where id=i.id;
   insert into wallet_ledger(user_id,amount,description) values(u.id,-credited,'Thu hồi doanh thu '||o.number||' · '||i.name);
  elsif i.seller_settled_at is null then
   gross:=case when o.subtotal=0 then 0 else floor(cumulative*o.total/o.subtotal)-floor(previous*o.total/o.subtotal) end;
   fee:=floor(gross::numeric*i.seller_fee_bps/10000); net:=gross-fee;
   offset_amount:=least(u.seller_debt,net); credited:=net-offset_amount;
   update profiles set balance=balance+credited,seller_debt=seller_debt-offset_amount where id=u.id;
   update order_items set seller_gross=gross,seller_fee=fee,seller_net=net,seller_settled_at=now() where id=i.id;
   insert into wallet_ledger(user_id,amount,description) values(u.id,credited,'Doanh thu sau phí / bù trừ '||o.number||' · '||i.name);
  end if;
 end loop;
end $$;
-- Wallet orders are already paid when inserted, but items do not exist yet.
alter function create_order(uuid,jsonb,uuid) rename to create_order_before_sellers;
create function create_order(p_user uuid,p_payload jsonb,p_idempotency uuid) returns uuid language plpgsql set search_path=public as $$ declare oid uuid; begin
 oid:=create_order_before_sellers(p_user,p_payload,p_idempotency);
 perform settle_seller_revenue(oid); return oid;
end $$;
create function seller_order_status() returns trigger language plpgsql set search_path=public as $$ begin
 perform settle_seller_revenue(new.id); return new;
end $$;
create trigger seller_order_settlement after update of status on orders for each row when(old.status is distinct from new.status) execute function seller_order_status();

-- One service-only transaction boundary for ownership-sensitive writes.
create function seller_command(p_actor uuid,p_action text,p_data jsonb) returns jsonb language plpgsql set search_path=public as $$
declare u profiles; pr products; v variants; i order_items; o orders; w seller_withdrawals; target uuid; result_id uuid; k jsonb; keys jsonb; amount bigint;
begin
 select * into u from profiles where id=p_actor for update;
 if u.id is null then raise exception 'Tài khoản không tồn tại'; end if;
 if p_action in ('role','fee','withdrawal_review') then
  if u.role<>'admin' then raise exception 'Cần quyền quản trị'; end if;
 elsif p_action='profile' then
  if u.role<>'seller' then raise exception 'Cần quyền người bán'; end if;
 else perform require_seller(p_actor);
 end if;
 if p_action='profile' then
  if p_data->>'terms_version'<>'2026-10-11-v1' or (p_data->>'fee_bps')::int<>(select fee_bps from seller_settings where id) then raise exception 'Điều khoản hoặc phí đã thay đổi. Tải lại trang'; end if;
  if char_length(btrim(p_data->>'name')) not between 2 and 80 or jsonb_array_length(p_data->'social_links') not between 1 and 5 then raise exception 'Hồ sơ không hợp lệ'; end if;
  update profiles set seller_name=btrim(p_data->>'name'),seller_social_links=p_data->'social_links',seller_terms_version=p_data->>'terms_version',seller_terms_accepted_at=coalesce(seller_terms_accepted_at,now()) where id=p_actor;
 elsif p_action='role' then
  target:=(p_data->>'user_id')::uuid;
  if p_data->>'role' not in ('customer','seller') then raise exception 'Vai trò không hợp lệ'; end if;
  perform 1 from profiles where id=target and role<>'admin' for update;
  if not found then raise exception 'Chỉ đổi vai trò tài khoản khách hoặc seller'; end if;
  update profiles set role=p_data->>'role' where id=target;
  if p_data->>'role'='customer' then update products set active=false where seller_id=target; end if;
 elsif p_action='fee' then
  update seller_settings set fee_bps=(p_data->>'fee_bps')::int where id;
 elsif p_action='product' then
  target:=nullif(p_data->>'id','')::uuid;
  if target is not null then
   select * into pr from products where id=target and seller_id=p_actor for update;
   if not found then raise exception 'Không có quyền sửa sản phẩm'; end if;
   update products set slug=p_data->>'slug',name=p_data->>'name',category=p_data->>'category',platform=p_data->>'platform',subcategory=p_data->>'subcategory',subtitle=p_data->>'subtitle',description=p_data->>'description',usage_notes=coalesce(p_data->>'usage_notes',''),image=p_data->>'image',active=(p_data->>'active')::boolean where id=target;
  else
   insert into products(seller_id,slug,name,category,platform,subcategory,subtitle,description,usage_notes,image,active,featured)
   values(p_actor,p_data->>'slug',p_data->>'name',p_data->>'category',p_data->>'platform',p_data->>'subcategory',p_data->>'subtitle',p_data->>'description',coalesce(p_data->>'usage_notes',''),p_data->>'image',(p_data->>'active')::boolean,false) returning id into target;
  end if;
  insert into audit_logs(user_id,action,target) values(p_actor,'seller_product',target::text);
  return (select to_jsonb(p) from products p where id=target);
 elsif p_action in ('variant','keys') then
  if p_action='variant' then target:=(p_data->>'product_id')::uuid;
  else select product_id into target from variants where id=(p_data->>'variant_id')::uuid; end if;
  perform 1 from products where id=target and seller_id=p_actor;
  if not found then raise exception 'Không có quyền quản lý kho này'; end if;
  if p_action='variant' then result_id:=save_variant(target,p_data->'variant');
  else perform import_keys((p_data->>'variant_id')::uuid,p_data->'keys'); end if;
 elsif p_action='fulfill' then
  target:=(p_data->>'item_id')::uuid;
  select orders.* into o from orders join order_items oi on oi.order_id=orders.id where oi.id=target for update of orders;
  select * into i from order_items where id=target and seller_id=p_actor for update;
  if i.id is null or o.status<>'processing' or i.delivery<>'manual' or i.delivered_at is not null then raise exception 'Không có gói đang chờ giao của bạn'; end if;
  keys:=p_data->'keys';
  if jsonb_array_length(keys)<>i.quantity then raise exception 'Cần một kết quả cho mỗi đơn vị sản phẩm'; end if;
  for k in select value from jsonb_array_elements(keys) loop
   insert into inventory(variant_id,order_id,item_id,secret,secret_hash) values(i.variant_id,o.id,i.id,k->>'secret',k->>'hash');
  end loop;
  update order_items set delivered_at=now() where id=i.id;
  if not exists(select 1 from order_items where order_id=o.id and delivered_at is null) then update orders set status='completed' where id=o.id; end if;
 elsif p_action='withdraw' then
  select * into w from seller_withdrawals where user_id=p_actor and idempotency=(p_data->>'idempotency')::uuid;
  if found then
   if w.amount<>(p_data->>'amount')::bigint or w.bank<>p_data->>'bank' or w.account_number<>p_data->>'account_number' or w.account_name<>p_data->>'account_name' then raise exception 'Mã yêu cầu đã được sử dụng'; end if;
   return to_jsonb(w);
  end if;
  amount:=(p_data->>'amount')::bigint;
  if u.seller_debt>0 or amount<50000 or amount>u.balance then raise exception 'Số dư không đủ hoặc còn khoản cần bù trừ'; end if;
  insert into seller_withdrawals(user_id,amount,bank,account_number,account_name,idempotency) values(p_actor,amount,p_data->>'bank',p_data->>'account_number',p_data->>'account_name',(p_data->>'idempotency')::uuid) returning * into w;
  update profiles set balance=balance-amount where id=p_actor;
  insert into wallet_ledger(user_id,amount,description) values(p_actor,-amount,'Giữ tiền yêu cầu rút '||w.id);
  insert into audit_logs(user_id,action,target) values(p_actor,'seller_withdraw',w.id::text);
  return to_jsonb(w);
 elsif p_action='withdrawal_review' then
  target:=(p_data->>'id')::uuid;
  -- Match settlement lock order: profile before withdrawal.
  perform 1 from profiles where id=(select user_id from seller_withdrawals where id=target) for update;
  select * into w from seller_withdrawals where id=target for update;
  if not found or w.status<>'pending' then raise exception 'Yêu cầu đã xử lý hoặc không tồn tại'; end if;
  if p_data->>'status' not in ('paid','rejected') then raise exception 'Trạng thái không hợp lệ'; end if;
  if p_data->>'status'='paid' and char_length(btrim(p_data->>'reference'))<3 then raise exception 'Cần mã giao dịch chuyển khoản'; end if;
  if p_data->>'status'='rejected' then
   update profiles set balance=balance+w.amount where id=w.user_id;
   insert into wallet_ledger(user_id,amount,description) values(w.user_id,w.amount,'Trả tiền yêu cầu rút bị từ chối '||w.id);
  end if;
  update seller_withdrawals set status=p_data->>'status',reference=p_data->>'reference',reason=p_data->>'reason',resolved_at=now(),resolved_by=p_actor where id=w.id;
 else raise exception 'Thao tác không hợp lệ';
 end if;
 insert into audit_logs(user_id,action,target) values(p_actor,'seller_'||p_action,coalesce(target::text,p_actor::text));
 return jsonb_build_object('ok',true);
end $$;

-- Admin delivers only the remaining items after a seller has delivered their part.
do $$ declare definition text; begin
 select pg_get_functiondef('fulfill_order(uuid,jsonb)'::regprocedure) into definition;
 execute replace(definition,'delivery=''manual''','delivery=''manual'' and delivered_at is null');
end $$;
revoke all on function require_seller(uuid),snapshot_seller_item(),settle_seller_revenue(uuid),create_order(uuid,jsonb,uuid),seller_order_status(),seller_command(uuid,text,jsonb) from public,anon,authenticated;
grant execute on function require_seller(uuid),snapshot_seller_item(),settle_seller_revenue(uuid),create_order(uuid,jsonb,uuid),seller_order_status(),seller_command(uuid,text,jsonb) to service_role;

-- Existing support and account controls also apply to sellers as customers.
do $$ declare definition text; begin
 select pg_get_functiondef('set_customer_access(uuid,uuid,boolean,text)'::regprocedure) into definition;
 execute replace(definition,'role=''customer''','role in (''customer'',''seller'')');
end $$;
-- KEYNEST STEP 022_sellers END

-- KEYNEST STEP 023_restore_customer_profiles BEGIN
begin;
-- Auth accounts created before the profile trigger was installed must also
-- appear in the admin customer list. Never overwrite existing roles or money.
insert into public.profiles(id,email,name,avatar_url)
select u.id,u.email,coalesce(u.raw_user_meta_data->>'name',u.raw_user_meta_data->>'full_name',''),
 public.oauth_avatar(u.raw_user_meta_data)
from auth.users u
where u.email is not null
on conflict (id) do nothing;

-- Reattach the existing registration handler if the trigger was removed.
drop trigger if exists new_auth_user on auth.users;
create trigger new_auth_user after insert on auth.users
for each row execute function public.handle_user();
commit;
-- KEYNEST STEP 023_restore_customer_profiles END

-- KEYNEST STEP 024_seller_without_social BEGIN
begin;
-- Keep existing installations compatible: social contacts are no longer required.
update profiles set seller_social_links='[]'::jsonb where seller_social_links<>'[]'::jsonb;
create or replace function require_seller(p_user uuid) returns void language plpgsql set search_path=public as $$ begin
 perform 1 from profiles where id=p_user and role='seller' and seller_terms_version='2026-10-11-v1' for update;
 if not found then raise exception 'Cần hoàn tất hồ sơ và điều khoản người bán'; end if;
 if exists(select 1 from account_controls where user_id=p_user and suspended) then raise exception 'Người bán đang bị khóa'; end if;
end $$;
do $$ declare definition text; begin
 select pg_get_functiondef('seller_command(uuid,text,jsonb)'::regprocedure) into definition;
 definition:=replace(definition,' or jsonb_array_length(p_data->''social_links'') not between 1 and 5','');
 definition:=replace(definition,'seller_social_links=p_data->''social_links''','seller_social_links=''[]''::jsonb');
 if position('jsonb_array_length(p_data->''social_links'')' in definition)>0
    or position('seller_social_links=p_data->''social_links''' in definition)>0 then
  raise exception 'Could not remove seller social link requirements from seller_command';
 end if;
 execute definition;
end $$;
commit;
-- KEYNEST STEP 024_seller_without_social END

-- KEYNEST STEP 025_catalog_deletion BEGIN
begin;

-- Delete catalog records only when they have no purchase or customer-feedback history.
-- Unassigned inventory is removed with its variant/product; assigned codes are retained.
create function public.delete_catalog_product(p_actor uuid, p_product uuid)
returns void language plpgsql set search_path=public as $$
declare actor_role text; owner_id uuid;
begin
  select role into actor_role from profiles where id=p_actor for update;
  if actor_role is null then raise exception 'Tài khoản không tồn tại'; end if;
  if actor_role not in ('admin','seller') then raise exception 'Cần quyền quản lý sản phẩm'; end if;
  if actor_role='seller' then perform require_seller(p_actor); end if;

  select seller_id into owner_id from products where id=p_product for update;
  if not found then raise exception 'Không tìm thấy sản phẩm'; end if;
  if actor_role='seller' and owner_id is distinct from p_actor then
    raise exception 'Không có quyền xóa sản phẩm này';
  end if;

  perform 1 from variants where product_id=p_product order by id for update;
  if exists(select 1 from order_items where product_id=p_product)
     or exists(select 1 from order_items oi join variants v on v.id=oi.variant_id where v.product_id=p_product)
     or exists(select 1 from inventory i join variants v on v.id=i.variant_id where v.product_id=p_product and (i.order_id is not null or i.item_id is not null))
     or exists(select 1 from reviews where product_id=p_product)
     or exists(select 1 from product_comments where product_id=p_product) then
    raise exception 'Sản phẩm đã có lịch sử đơn hàng, đánh giá hoặc bình luận; hãy tắt “Đang bán” thay vì xóa';
  end if;

  delete from inventory where variant_id in (select id from variants where product_id=p_product)
    and order_id is null and item_id is null;
  delete from variants where product_id=p_product;
  delete from products where id=p_product;
  insert into audit_logs(user_id,action,target) values(p_actor,'delete_product',p_product::text);
end $$;

create function public.delete_catalog_variant(p_actor uuid, p_variant uuid)
returns void language plpgsql set search_path=public as $$
declare actor_role text; owner_id uuid; product_key uuid;
begin
  select role into actor_role from profiles where id=p_actor for update;
  if actor_role is null then raise exception 'Tài khoản không tồn tại'; end if;
  if actor_role not in ('admin','seller') then raise exception 'Cần quyền quản lý gói'; end if;
  if actor_role='seller' then perform require_seller(p_actor); end if;

  select product_id into product_key from variants where id=p_variant;
  if product_key is null then raise exception 'Không tìm thấy gói sản phẩm'; end if;
  select seller_id into owner_id from products where id=product_key for update;
  if not found then raise exception 'Không tìm thấy sản phẩm'; end if;
  if actor_role='seller' and owner_id is distinct from p_actor then
    raise exception 'Không có quyền xóa gói này';
  end if;
  perform 1 from variants where id=p_variant and product_id=product_key for update;
  if not found then raise exception 'Gói sản phẩm đã thay đổi; hãy tải lại trang'; end if;

  if exists(select 1 from order_items where variant_id=p_variant)
     or exists(select 1 from inventory where variant_id=p_variant and (order_id is not null or item_id is not null)) then
    raise exception 'Gói đã có lịch sử đơn hàng; hãy tắt sản phẩm thay vì xóa gói';
  end if;

  delete from inventory where variant_id=p_variant and order_id is null and item_id is null;
  delete from variants where id=p_variant;
  insert into audit_logs(user_id,action,target) values(p_actor,'delete_variant',p_variant::text);
end $$;

revoke all on function public.delete_catalog_product(uuid,uuid), public.delete_catalog_variant(uuid,uuid)
  from public, anon, authenticated;
grant execute on function public.delete_catalog_product(uuid,uuid), public.delete_catalog_variant(uuid,uuid)
  to service_role;

commit;
-- KEYNEST STEP 025_catalog_deletion END

-- KEYNEST STEP 026_admin_deletion BEGIN
begin;
create function delete_admin_record(p_actor uuid, p_kind text, p_id text)
returns void language plpgsql set search_path=public as $$
begin
 perform 1 from profiles where id=p_actor and role='admin' for update;
 if not found then raise exception 'Cần quyền quản trị.'; end if;
 if p_kind='category' then
  perform 1 from categories where id=p_id for update;
  if not found then raise exception 'Không tìm thấy danh mục.'; end if;
  if exists(select 1 from products where category=p_id) or exists(select 1 from coupons where category=p_id) then
   raise exception 'Danh mục còn sản phẩm hoặc mã giảm giá. Hãy chuyển chúng sang danh mục khác trước khi xóa.';
  end if;
  delete from categories where id=p_id;
 elsif p_kind='coupon' then
  perform 1 from coupons where code=p_id for update;
  if not found then raise exception 'Không tìm thấy mã giảm giá.'; end if;
  if exists(select 1 from orders where coupon=p_id) then
   raise exception 'Mã đã gắn với đơn hàng. Hãy tắt mã để giữ lịch sử sử dụng.';
  end if;
  delete from coupons where code=p_id;
 elsif p_kind='banner' then
  delete from banners where id=p_id::uuid;
  if not found then raise exception 'Không tìm thấy banner.'; end if;
 else raise exception 'Thao tác không hợp lệ.';
 end if;
 insert into audit_logs(user_id,action,target) values(p_actor,'delete_'||p_kind,p_id);
end $$;
revoke all on function delete_admin_record(uuid,text,text) from public,anon,authenticated;
grant execute on function delete_admin_record(uuid,text,text) to service_role;
commit;
-- KEYNEST STEP 026_admin_deletion END

-- KEYNEST STEP 027_password_recovery_links BEGIN
begin;

create table public.password_recovery_links (
  email_hash text primary key check (email_hash ~ '^[a-f0-9]{64}$'),
  recovery_id uuid not null unique,
  expires_at timestamptz not null,
  consumed_at timestamptz,
  created_at timestamptz not null default now()
);

create table public.password_recovery_tickets (
  ticket_hash text primary key check (ticket_hash ~ '^[a-f0-9]{64}$'),
  email_hash text not null,
  recovery_id uuid not null,
  user_id uuid not null references auth.users(id) on delete cascade,
  encrypted_session text not null,
  expires_at timestamptz not null,
  consumed_at timestamptz,
  created_at timestamptz not null default now(),
  foreign key (email_hash) references public.password_recovery_links(email_hash)
    on update cascade on delete cascade
);

alter table public.password_recovery_links enable row level security;
alter table public.password_recovery_tickets enable row level security;
revoke all on public.password_recovery_links, public.password_recovery_tickets
  from public, anon, authenticated;
grant select, insert, update, delete on public.password_recovery_links,
  public.password_recovery_tickets to service_role;

create function public.claim_password_recovery_reset(
  p_ticket_hash text,
  p_now timestamptz
)
returns table(user_id uuid, encrypted_session text)
language plpgsql
security definer
set search_path = public
as $$
declare
  found_ticket public.password_recovery_tickets%rowtype;
begin
  select t.* into found_ticket
  from public.password_recovery_tickets t
  join public.password_recovery_links l
    on l.email_hash = t.email_hash
   and l.recovery_id = t.recovery_id
   and l.consumed_at is not null
   and l.expires_at > p_now
  where t.ticket_hash = p_ticket_hash
    and t.consumed_at is null
    and t.expires_at > p_now
  for update of t, l;

  if not found then return; end if;

  update public.password_recovery_tickets t
  set consumed_at = p_now
  where t.ticket_hash = p_ticket_hash
  returning t.user_id, t.encrypted_session
    into user_id, encrypted_session;

  return next;
end;
$$;

revoke all on function public.claim_password_recovery_reset(text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.claim_password_recovery_reset(text, timestamptz)
  to service_role;

commit;
-- KEYNEST STEP 027_password_recovery_links END

-- KEYNEST STEP 028_password_recovery_delivery BEGIN
begin;

-- Keep the last delivered generation until the provider accepts the next email.
create table public.password_recovery_sends (
  email_hash text primary key,
  recovery_id uuid not null,
  requested_at timestamptz not null default now()
);
alter table public.password_recovery_sends enable row level security;
revoke all on public.password_recovery_sends from public, anon, authenticated;
grant all on public.password_recovery_sends to service_role;

create function public.reserve_password_recovery(p_email_hash text, p_recovery_id uuid)
returns boolean language plpgsql security definer set search_path = public as $$
declare claimed uuid;
begin
  insert into password_recovery_sends(email_hash, recovery_id) values(p_email_hash, p_recovery_id)
  on conflict(email_hash) do update
    set recovery_id = excluded.recovery_id, requested_at = now()
    where password_recovery_sends.requested_at <= now() - interval '90 seconds'
  returning recovery_id into claimed;
  return claimed is not null;
end;
$$;

create function public.finish_password_recovery(p_email_hash text, p_recovery_id uuid, p_sent boolean)
returns boolean language plpgsql security definer set search_path = public as $$
declare sent_at timestamptz;
begin
  select requested_at into sent_at from password_recovery_sends
    where email_hash = p_email_hash and recovery_id = p_recovery_id for update;
  if not found then return false; end if;
  if not p_sent then
    delete from password_recovery_sends where email_hash = p_email_hash;
    return true;
  end if;
  insert into password_recovery_links(email_hash, recovery_id, expires_at, consumed_at)
    values(p_email_hash, p_recovery_id, sent_at + interval '10 minutes', null)
  on conflict(email_hash) do update set recovery_id = excluded.recovery_id,
    expires_at = excluded.expires_at, consumed_at = null, created_at = sent_at;
  return true;
end;
$$;

-- Consumption and ticket persistence must either both succeed or both roll back.
create function public.redeem_password_recovery(p_ticket jsonb)
returns boolean language plpgsql security definer set search_path = public as $$
declare deadline timestamptz;
begin
  update password_recovery_links set consumed_at=now()
    where email_hash=p_ticket->>'email_hash'
      and recovery_id=(p_ticket->>'recovery_id')::uuid
      and consumed_at is null and expires_at > now()
    returning expires_at into deadline;
  if not found then return false; end if;
  insert into password_recovery_tickets(ticket_hash,email_hash,recovery_id,user_id,encrypted_session,expires_at)
    values(p_ticket->>'ticket_hash',p_ticket->>'email_hash',(p_ticket->>'recovery_id')::uuid,
      (p_ticket->>'user_id')::uuid,p_ticket->>'encrypted_session',deadline);
  return true;
end;
$$;

revoke all on function public.redeem_password_recovery(jsonb) from public, anon, authenticated;
grant execute on function public.redeem_password_recovery(jsonb) to service_role;
revoke all on function public.reserve_password_recovery(text, uuid),
  public.finish_password_recovery(text, uuid, boolean) from public, anon, authenticated;
grant execute on function public.reserve_password_recovery(text, uuid),
  public.finish_password_recovery(text, uuid, boolean) to service_role;
commit;
-- KEYNEST STEP 028_password_recovery_delivery END

-- KEYNEST STEP 029_password_history BEGIN
begin;

-- Keep only salted hashes. Current passwords remain managed by Supabase Auth.
create table public.password_history (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  password_hash text not null,
  retired_at timestamptz not null default now()
);
create index password_history_user_time on public.password_history(user_id, retired_at);
alter table public.password_history enable row level security;
revoke all on public.password_history from public, anon, authenticated;
grant select, delete on public.password_history to service_role;

create function public.record_password_history()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if old.encrypted_password is distinct from new.encrypted_password
     and coalesce(old.encrypted_password, '') <> '' then
    insert into public.password_history(user_id, password_hash, retired_at)
      values(old.id, old.encrypted_password, now());
    delete from public.password_history where user_id = old.id
      and retired_at <= now() - interval '30 days';
  end if;
  return new;
end;
$$;
revoke all on function public.record_password_history() from public, anon, authenticated;
create trigger keynest_password_history after update of encrypted_password on auth.users
  for each row execute function public.record_password_history();

-- Serialize password changes across application instances while Auth updates.
create table public.password_change_locks (
  user_id uuid primary key references auth.users(id) on delete cascade,
  lock_id uuid not null,
  expires_at timestamptz not null
);
alter table public.password_change_locks enable row level security;
revoke all on public.password_change_locks from public, anon, authenticated;

create function public.begin_password_change(p_user_id uuid, p_lock_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare claimed uuid; current_hash text; old_hashes jsonb;
begin
  insert into public.password_change_locks values(p_user_id, p_lock_id, now() + interval '2 minutes')
  on conflict(user_id) do update set lock_id = excluded.lock_id, expires_at = excluded.expires_at
    where public.password_change_locks.expires_at <= now()
  returning lock_id into claimed;
  if claimed is null then return null; end if;
  select encrypted_password into current_hash from auth.users where id = p_user_id;
  delete from public.password_history where user_id = p_user_id and retired_at <= now() - interval '30 days';
  select coalesce(jsonb_agg(password_hash), '[]'::jsonb) into old_hashes
    from public.password_history where user_id = p_user_id and retired_at > now() - interval '30 days';
  return jsonb_build_object('current_hash', current_hash, 'history', old_hashes);
end;
$$;
create function public.finish_password_change(p_user_id uuid, p_lock_id uuid)
returns void language sql security definer set search_path = '' as $$
  delete from public.password_change_locks where user_id = p_user_id and lock_id = p_lock_id;
$$;
revoke all on function public.begin_password_change(uuid, uuid), public.finish_password_change(uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.begin_password_change(uuid, uuid), public.finish_password_change(uuid, uuid) to service_role;

-- Inspect before enforcing the password policy. A rejected password must not
-- consume the reset ticket; the existing claim function still consumes once.
create function public.inspect_password_recovery_reset(p_ticket_hash text)
returns table(user_id uuid)
language sql security definer set search_path = '' as $$
  select t.user_id from public.password_recovery_tickets t
  join public.password_recovery_links l on l.email_hash = t.email_hash
    and l.recovery_id = t.recovery_id and l.consumed_at is not null
    and l.expires_at > now()
  where t.ticket_hash = p_ticket_hash and t.consumed_at is null and t.expires_at > now();
$$;
revoke all on function public.inspect_password_recovery_reset(text) from public, anon, authenticated;
grant execute on function public.inspect_password_recovery_reset(text) to service_role;
commit;
-- KEYNEST STEP 029_password_history END

-- KEYNEST STEP 030_password_request_nonces BEGIN
begin;

create table public.password_request_nonces (
  nonce_hash text primary key check(nonce_hash ~ '^[a-f0-9]{64}$'),
  expires_at timestamptz not null
);
create index password_request_nonces_expiry on public.password_request_nonces(expires_at);
alter table public.password_request_nonces enable row level security;
revoke all on public.password_request_nonces from public, anon, authenticated;

create function public.consume_password_request_nonce(p_nonce_hash text, p_expires_at timestamptz)
returns boolean language plpgsql security definer set search_path = '' as $$
declare claimed text;
begin
  if p_expires_at is null or p_expires_at <= clock_timestamp()
     or p_expires_at > clock_timestamp() + interval '125 seconds' then
    return false;
  end if;
  delete from public.password_request_nonces where expires_at <= clock_timestamp();
  insert into public.password_request_nonces(nonce_hash, expires_at)
    values(p_nonce_hash, p_expires_at)
    on conflict(nonce_hash) do nothing returning nonce_hash into claimed;
  return claimed is not null;
end;
$$;
revoke all on function public.consume_password_request_nonce(text, timestamptz) from public, anon, authenticated;
grant execute on function public.consume_password_request_nonce(text, timestamptz) to service_role;
commit;
-- KEYNEST STEP 030_password_request_nonces END

-- KEYNEST STEP 031_private_data_sessions BEGIN
begin;

-- Private data is served by Node, which enforces MFA, suspension and sessions.
do $$ declare t text; columns text; begin
  foreach t in array array['profiles','orders','order_items','payments','wallet_ledger','tickets','ticket_messages'] loop
    execute format('revoke all on public.%I from public,anon,authenticated', t);
    select string_agg(quote_ident(attname), ',') into columns from pg_attribute
      where attrelid=format('public.%I',t)::regclass and attnum>0 and not attisdropped;
    execute format('revoke select (%s) on public.%I from public,anon,authenticated', columns,t);
  end loop;
end $$;

alter table public.account_controls add column sessions_revoked_before timestamptz;
alter table public.account_controls add column session_exception uuid;
alter table public.app_sessions add column auth_session_id uuid;

-- All session decisions serialize on the profile row, including set_customer_access.
-- Use Auth's original creation time, never the refreshed JWT's iat.
create function public.authorize_app_session(p_user uuid,p_session uuid,p_hash text,p_agent text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare control public.account_controls%rowtype; original_time timestamptz; tracked public.app_sessions%rowtype;
begin
  perform 1 from public.profiles where id=p_user for update;
  if not found then return jsonb_build_object('status','revoked'); end if;
  select * into control from public.account_controls where user_id=p_user;
  if control.suspended then return jsonb_build_object('status','suspended'); end if;
  select created_at into original_time from auth.sessions where id=p_session and user_id=p_user;
  if original_time is null or (original_time <= control.sessions_revoked_before
      and p_session is distinct from control.session_exception) then
    return jsonb_build_object('status','revoked');
  end if;
  insert into public.app_sessions(user_id,token_hash,user_agent,auth_session_id,created_at)
    values(p_user,p_hash,left(coalesce(p_agent,''),300),p_session,original_time)
    on conflict(token_hash) do nothing;
  select * into tracked from public.app_sessions where token_hash=p_hash and user_id=p_user;
  if not found or tracked.revoked_at is not null then return jsonb_build_object('status','revoked'); end if;
  update public.app_sessions set auth_session_id=p_session where id=tracked.id;
  return jsonb_build_object('status','ok','id',tracked.id);
end $$;

create function public.revoke_app_sessions(p_user uuid,p_id uuid default null,p_except uuid default null)
returns boolean language plpgsql security definer set search_path='' as $$
declare keep_session uuid; cutoff timestamptz;
begin
  perform 1 from public.profiles where id=p_user for update;
  if not found then return false; end if;
  if exists(select 1 from public.account_controls where user_id=p_user and suspended) then return false; end if;
  if p_except is not null then
    select auth_session_id into keep_session from public.app_sessions
      where id=p_except and user_id=p_user and revoked_at is null;
    if keep_session is null then return false; end if;
  end if;
  cutoff := clock_timestamp();
  if p_id is null then
    insert into public.account_controls(user_id,sessions_revoked_before,session_exception)
      values(p_user,cutoff,keep_session)
      on conflict(user_id) do update set sessions_revoked_before=excluded.sessions_revoked_before,
        session_exception=excluded.session_exception;
  end if;
  update public.app_sessions set revoked_at=coalesce(revoked_at,cutoff)
    where user_id=p_user and (p_id is null or id=p_id) and id is distinct from p_except;
  return p_id is null or found;
end $$;

-- Unblocking an account must not resurrect unregistered sessions from before suspension.
create function public.suspend_session_cutoff() returns trigger
language plpgsql set search_path='' as $$
begin
  if new.suspended then
    new.sessions_revoked_before := clock_timestamp();
    new.session_exception := null;
  end if;
  return new;
end $$;
create trigger suspend_session_cutoff before insert or update of suspended on public.account_controls
  for each row execute function public.suspend_session_cutoff();
update public.account_controls set suspended=suspended where suspended;

revoke all on function public.authorize_app_session(uuid,uuid,text,text),
  public.revoke_app_sessions(uuid,uuid,uuid),public.suspend_session_cutoff() from public,anon,authenticated;
grant execute on function public.authorize_app_session(uuid,uuid,text,text),
  public.revoke_app_sessions(uuid,uuid,uuid) to service_role;
commit;
-- KEYNEST STEP 031_private_data_sessions END

-- KEYNEST STEP 032_seller_support BEGIN
begin;
-- A shared order conversation can contain another seller's delivery secrets.
-- Only conversations for orders fulfilled entirely by this seller are exposed.
create function public.seller_support(p_actor uuid,p_ticket uuid default null,p_body text default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare target_ticket public.tickets%rowtype;
begin
  perform public.require_seller(p_actor);
  if p_body is not null then
    if char_length(btrim(p_body)) not between 3 and 3000 then raise exception 'Nội dung phải có 3–3000 ký tự'; end if;
    select * into target_ticket from public.tickets where id=p_ticket and deleted_at is null for update;
    if not found or target_ticket.order_id is null or not exists(select 1 from public.order_items where order_id=target_ticket.order_id and seller_id=p_actor)
      or exists(select 1 from public.order_items where order_id=target_ticket.order_id and seller_id is distinct from p_actor)
      then raise exception 'Không tìm thấy yêu cầu của gian hàng'; end if;
    if target_ticket.status='closed' then raise exception 'Yêu cầu đã đóng'; end if;
    insert into public.ticket_messages(ticket_id,author_id,role,body) values(target_ticket.id,p_actor,'seller',btrim(p_body));
    update public.tickets set updated_at=now() where id=target_ticket.id;
    insert into public.notifications(id,user_id,title,href)
      values('seller-reply:'||gen_random_uuid(),target_ticket.user_id,'Người bán đã phản hồi yêu cầu hỗ trợ','/support');
    return jsonb_build_object('ok',true);
  end if;
  return coalesce((select jsonb_agg(result order by result->>'updated_at' desc) from (
    select jsonb_build_object('id',t.id,'subject',t.subject,'message',t.message,'kind',t.kind,
      'status',t.status,'created_at',t.created_at,'updated_at',t.updated_at,'order_number',o.number,
      'messages',coalesce((select jsonb_agg(jsonb_build_object('id',m.id,'role',m.role,'body',m.body,'created_at',m.created_at) order by m.created_at)
        from public.ticket_messages m where m.ticket_id=t.id),'[]'::jsonb)) result
    from public.tickets t join public.orders o on o.id=t.order_id
    where t.deleted_at is null and (p_ticket is null or t.id=p_ticket)
      and exists(select 1 from public.order_items where order_id=t.order_id and seller_id=p_actor)
      and not exists(select 1 from public.order_items where order_id=t.order_id and seller_id is distinct from p_actor)
  ) rows),'[]'::jsonb);
end $$;
revoke all on function public.seller_support(uuid,uuid,text) from public,anon,authenticated;
grant execute on function public.seller_support(uuid,uuid,text) to service_role;
commit;
-- KEYNEST STEP 032_seller_support END

-- KEYNEST STEP 033_seller_escrow_chat BEGIN
begin;

alter table public.order_items add column seller_hold_until timestamptz;
create index seller_unreleased on public.order_items(order_id) where seller_id is not null and seller_settled_at is null and seller_reversed_at is null;
create table public.seller_chat_messages (
 id uuid primary key default gen_random_uuid(), item_id uuid not null references public.order_items(id),
 author_id uuid not null references public.profiles(id), body text not null check(char_length(btrim(body)) between 1 and 3000),
 request_id uuid not null, created_at timestamptz not null default now(), unique(author_id,request_id)
);
create index on public.seller_chat_messages(item_id,created_at,id);
-- Refunds use the existing whole-order refund workflow. One dispute per order.
create table public.seller_disputes (
 order_id uuid primary key references public.orders(id), item_id uuid not null references public.order_items(id),
 requested_by uuid not null references public.profiles(id), seller_id uuid not null references public.profiles(id),
 ticket_id uuid not null references public.tickets(id), reason text not null,
 status text not null default 'open' check(status in ('open','agreed','rejected','refunded')),
 resolution text not null default '', created_at timestamptz not null default now(), resolved_at timestamptz
);
alter table public.seller_chat_messages enable row level security;
alter table public.seller_disputes enable row level security;
revoke all on public.seller_chat_messages, public.seller_disputes from public,anon,authenticated;
grant all on public.seller_chat_messages, public.seller_disputes to service_role;

-- Existing credited revenue is left intact; uncredited revenue is escrowed.
create or replace function public.settle_seller_revenue(p_order uuid) returns void language plpgsql set search_path=public as $$
declare o orders; i order_items; u profiles; w seller_withdrawals; cumulative numeric:=0; previous numeric; gross bigint; fee bigint; net bigint; offset_amount bigint; credited bigint; deadline timestamptz;
begin
 select * into o from orders where id=p_order for update;
 if o.status not in ('processing','completed','refunded') then return; end if;
 perform 1 from profiles where id in (select seller_id from order_items where order_id=o.id) order by id for update;
 for i in select * from order_items where order_id=o.id order by id for update loop
  previous:=cumulative; cumulative:=cumulative+i.price::numeric*i.quantity;
  if i.seller_id is null or i.seller_reversed_at is not null then continue; end if;
  select * into u from profiles where id=i.seller_id;
  if o.status='refunded' then
   if i.seller_settled_at is null then
    update order_items set seller_reversed_at=now() where id=i.id;
    continue;
   end if;
   for w in select * from seller_withdrawals where user_id=u.id and status='pending' order by id for update loop
    update seller_withdrawals set status='cancelled',reason='Hủy để đối soát hoàn tiền đơn hàng',resolved_at=now() where id=w.id;
    update profiles set balance=balance+w.amount where id=u.id;
    insert into wallet_ledger(user_id,amount,description) values(u.id,w.amount,'Hủy yêu cầu rút '||w.id||' để đối soát');
   end loop;
   select * into u from profiles where id=i.seller_id;
   credited:=least(u.balance,i.seller_net);
   update profiles set balance=balance-credited,seller_debt=seller_debt+i.seller_net-credited where id=u.id;
   update order_items set seller_reversed_at=now() where id=i.id;
   insert into wallet_ledger(user_id,amount,description) values(u.id,-credited,'Thu hồi doanh thu '||o.number||' · '||i.name);
  elsif i.seller_settled_at is null then
   gross:=case when o.subtotal=0 then 0 else floor(cumulative*o.total/o.subtotal)-floor(previous*o.total/o.subtotal) end;
   fee:=floor(gross::numeric*i.seller_fee_bps/10000); net:=gross-fee;
   deadline:=i.delivered_at+interval '48 hours';
   update order_items set seller_gross=gross,seller_fee=fee,seller_net=net,seller_hold_until=deadline where id=i.id;
   if deadline is null or deadline>clock_timestamp() or exists(select 1 from seller_disputes where order_id=o.id and status in ('open','agreed')) then continue; end if;
   offset_amount:=least(u.seller_debt,net); credited:=net-offset_amount;
   update profiles set balance=balance+credited,seller_debt=seller_debt-offset_amount where id=u.id;
   update order_items set seller_settled_at=now() where id=i.id;
   insert into wallet_ledger(user_id,amount,description) values(u.id,credited,'Giải ngân sau 48 giờ / bù trừ '||o.number||' · '||i.name);
  end if;
 end loop;
 if o.status='refunded' then update seller_disputes set status='refunded',resolved_at=now() where order_id=o.id; end if;
end $$;

create function public.release_seller_funds(p_seller uuid default null) returns void language plpgsql security definer set search_path='' as $$
declare oid uuid;
begin
 for oid in select o.id from public.orders o where o.status in ('processing','completed') and exists(
  select 1 from public.order_items i where i.order_id=o.id and i.seller_id is not null
   and (p_seller is null or i.seller_id=p_seller) and i.seller_settled_at is null and i.seller_reversed_at is null
   and i.delivered_at + interval '48 hours' <= clock_timestamp()
   and not exists(select 1 from public.seller_disputes d where d.order_id=o.id and d.status in ('open','agreed'))
 ) order by o.id for update of o skip locked limit 200 loop
  perform public.settle_seller_revenue(oid);
 end loop;
end $$;

create function public.seller_conversation(p_actor uuid,p_item uuid,p_action text default 'read',p_body text default '',p_request uuid default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare i public.order_items; o public.orders; d public.seller_disputes; tid uuid; actor_role text; old_message public.seller_chat_messages; message_id uuid;
begin
 select role into actor_role from public.profiles where id=p_actor;
 if actor_role is null or exists(select 1 from public.account_controls where user_id=p_actor and suspended) then raise exception 'Không có quyền truy cập'; end if;
 select * into i from public.order_items where id=p_item;
 if i.seller_id is null or exists(select 1 from public.profiles where id=i.seller_id and role='admin') then raise exception 'Sản phẩm này được hỗ trợ qua KEYNEST'; end if;
 -- Lock buyer before order, matching the existing refund transaction.
 if p_action='read' then
  select * into o from public.orders where id=i.order_id;
 else
  perform 1 from public.profiles where id=(select user_id from public.orders where id=i.order_id) for update;
  select * into o from public.orders where id=i.order_id for update;
  -- Re-read after acquiring the order lock: a release may have just committed.
  select * into i from public.order_items where id=p_item;
 end if;
 if p_actor not in (o.user_id,i.seller_id) and actor_role<>'admin' then raise exception 'Không có quyền truy cập cuộc trò chuyện'; end if;
 if p_action='message' then
  if actor_role='admin' or char_length(btrim(p_body)) not between 1 and 3000 or p_request is null then raise exception 'Tin nhắn không hợp lệ'; end if;
  select * into old_message from public.seller_chat_messages where author_id=p_actor and request_id=p_request;
  if found and (old_message.item_id<>p_item or old_message.body<>btrim(p_body)) then raise exception 'Mã gửi đã được sử dụng'; end if;
  insert into public.seller_chat_messages(item_id,author_id,body,request_id) values(p_item,p_actor,btrim(p_body),p_request) on conflict(author_id,request_id) do nothing returning id into message_id;
  if message_id is not null then
   insert into public.notifications(id,user_id,title,href) values('seller-chat:'||message_id,
    case when p_actor=o.user_id then i.seller_id else o.user_id end,
    'Tin nhắn mới · '||o.number||' · '||i.name,
    case when p_actor=o.user_id then '/seller?tab=sales' else '/orders/'||o.id end);
  end if;
 elsif p_action='request' then
  if actor_role='admin' or char_length(btrim(p_body)) not between 10 and 2000 or o.status not in ('processing','completed') then raise exception 'Không thể yêu cầu hoàn tiền'; end if;
  -- The order lock serializes the request against release, including deadline races.
  if i.seller_settled_at is not null or i.seller_reversed_at is not null or (i.delivered_at is not null and i.delivered_at+interval '48 hours'<=clock_timestamp()) then raise exception 'Đã hết thời gian giữ tiền. Liên hệ Trung tâm hỗ trợ'; end if;
  if exists(select 1 from public.seller_disputes where order_id=o.id) then raise exception 'Đơn đã có yêu cầu hoàn tiền. Tiếp tục trao đổi với hỗ trợ'; end if;
  select id into tid from public.tickets where order_id=o.id and kind='warranty' and status in ('open','in_progress') limit 1;
  if tid is null then
   insert into public.tickets(user_id,order_id,kind,subject,message) values(o.user_id,o.id,'warranty','Yêu cầu hoàn tiền '||o.number,btrim(p_body)) returning id into tid;
  end if;
  insert into public.seller_disputes(order_id,item_id,requested_by,seller_id,ticket_id,reason) values(o.id,i.id,p_actor,i.seller_id,tid,btrim(p_body));
 elsif p_action in ('agree','reject','refund') then
  select * into d from public.seller_disputes where order_id=o.id and item_id=p_item for update;
  if not found or d.status not in ('open','agreed') then raise exception 'Yêu cầu đã xử lý hoặc không tồn tại'; end if;
  if p_action='agree' then
   if p_actor=d.requested_by or p_actor not in (o.user_id,d.seller_id) then raise exception 'Chỉ bên còn lại được xác nhận đồng ý'; end if;
   update public.seller_disputes set status='agreed' where order_id=o.id;
  else
   if actor_role<>'admin' or char_length(btrim(p_body)) not between 10 and 2000 then raise exception 'Cần quản trị viên và lý do xử lý'; end if;
   if p_action='refund' then
    perform public.resolve_warranty_refund(o.id,d.ticket_id,p_actor,'wallet',btrim(p_body),'');
   end if;
   update public.seller_disputes set status=case when p_action='refund' then 'refunded' else 'rejected' end,resolution=btrim(p_body),resolved_at=now() where order_id=o.id;
   insert into public.audit_logs(user_id,action,target) values(p_actor,'seller_dispute_'||p_action,o.id::text);
  end if;
 elsif p_action<>'read' then raise exception 'Thao tác không hợp lệ'; end if;
 return jsonb_build_object('item_id',i.id,'name',i.name,'seller_name',i.seller_name,'order_number',o.number,'order_status',o.status,'order_total',o.total,
  'seller_hold_until',i.delivered_at+interval '48 hours','seller_settled_at',i.seller_settled_at,
  'can_request',p_actor in(o.user_id,i.seller_id) and o.status in('processing','completed') and i.seller_settled_at is null and i.seller_reversed_at is null and (i.delivered_at is null or i.delivered_at+interval '48 hours'>clock_timestamp()),
  'dispute',(select case when s.item_id=p_item or actor_role='admin' or p_actor=o.user_id then to_jsonb(s)||jsonb_build_object('can_agree',s.item_id=p_item and p_actor<>s.requested_by and p_actor in(o.user_id,s.seller_id)) else jsonb_build_object('status',s.status,'can_agree',false) end from public.seller_disputes s where s.order_id=o.id),
  'messages',coalesce((select jsonb_agg(to_jsonb(m) order by m.created_at,m.id) from (
   select id,body,created_at,case when author_id=o.user_id then 'customer' else 'seller' end as role from public.seller_chat_messages where item_id=p_item order by created_at desc,id desc limit 200
  ) m),'[]'::jsonb));
end $$;
revoke all on function public.release_seller_funds(uuid),public.seller_conversation(uuid,uuid,text,text,uuid) from public,anon,authenticated;
grant execute on function public.release_seller_funds(uuid),public.seller_conversation(uuid,uuid,text,text,uuid) to service_role;

-- A changed payout policy requires one acceptance of the new version.
do $$ declare definition text; signature text; begin
 foreach signature in array array['public.require_seller(uuid)','public.seller_command(uuid,text,jsonb)'] loop
  select pg_get_functiondef(signature::regprocedure) into definition;
  definition:=replace(definition,'2026-10-11-v1','2026-10-14-v2');
  definition:=replace(definition,'seller_terms_accepted_at=coalesce(seller_terms_accepted_at,now())',
   'seller_terms_accepted_at=case when seller_terms_version=p_data->>''terms_version'' then coalesce(seller_terms_accepted_at,now()) else now() end');
  execute definition;
 end loop;
end $$;
commit;
-- KEYNEST STEP 033_seller_escrow_chat END

-- KEYNEST STEP 034_revoke_provider_session BEGIN
begin;

-- A locally revoked device must also lose access to Supabase Auth endpoints.
-- No browser grants on auth.sessions: deletion stays inside this service RPC.
create or replace function public.revoke_app_sessions(p_user uuid,p_id uuid default null,p_except uuid default null)
returns boolean language plpgsql security definer set search_path='' as $$
declare keep_session uuid; target_session uuid; cutoff timestamptz;
begin
  perform 1 from public.profiles where id=p_user for update;
  if not found then return false; end if;
  if exists(select 1 from public.account_controls where user_id=p_user and suspended) then return false; end if;
  if p_except is not null then
    select auth_session_id into keep_session from public.app_sessions
      where id=p_except and user_id=p_user and revoked_at is null;
    if keep_session is null then return false; end if;
  end if;
  cutoff := clock_timestamp();
  if p_id is not null then
    select auth_session_id into target_session from public.app_sessions
      where id=p_id and user_id=p_user and id is distinct from p_except for update;
    if not found then return false; end if;
    if target_session is null then
      raise exception 'Phiên cũ chưa có mã thiết bị. Hãy dùng Thu hồi các phiên khác';
    end if;
    update public.app_sessions set revoked_at=coalesce(revoked_at,cutoff)
      where id=p_id and user_id=p_user;
    -- Auth rejects a missing session_id; dependent refresh tokens are removed
    -- by Auth's foreign-key cascade. Never delete by a client-supplied Auth ID.
    delete from auth.sessions where id=target_session and user_id=p_user;
    return true;
  end if;
  insert into public.account_controls(user_id,sessions_revoked_before,session_exception)
    values(p_user,cutoff,keep_session)
    on conflict(user_id) do update set sessions_revoked_before=excluded.sessions_revoked_before,
      session_exception=excluded.session_exception;
  update public.app_sessions set revoked_at=coalesce(revoked_at,cutoff)
    where user_id=p_user and id is distinct from p_except;
  -- Bulk provider revocation continues through Auth's signOut API in Node.
  return true;
end $$;

revoke all on function public.revoke_app_sessions(uuid,uuid,uuid) from public,anon,authenticated;
grant execute on function public.revoke_app_sessions(uuid,uuid,uuid) to service_role;

-- Close the same gap for previously revoked, identified devices.
delete from auth.sessions s using public.app_sessions a
  where a.auth_session_id=s.id and a.user_id=s.user_id and a.revoked_at is not null;

commit;
-- KEYNEST STEP 034_revoke_provider_session END

-- KEYNEST STEP 035_preorders BEGIN
begin;
-- Preorders use paid/manual fulfillment. stock counts remaining reservations.
alter table public.variants add column is_preorder boolean not null default false,
  add column expected_delivery date,
  add constraint preorder_delivery check(not is_preorder or (delivery='manual' and expected_delivery is not null));
alter table public.order_items add column is_preorder boolean not null default false,
  add column expected_delivery date;
create or replace function public.save_variant(p_product uuid,p_data jsonb) returns uuid
language plpgsql set search_path=public as $$ declare vid uuid; begin
 vid:=save_variant_core(p_product,p_data);
 if p_data ? 'warranty_days' then update variants set warranty_days=(p_data->>'warranty_days')::integer where id=vid; end if;
 if p_data ? 'is_preorder' then
  update variants set is_preorder=(p_data->>'is_preorder')::boolean,
   expected_delivery=case when (p_data->>'is_preorder')::boolean then (p_data->>'expected_delivery')::date else null end where id=vid;
 end if;
 return vid;
end $$;
create function public.snapshot_preorder() returns trigger language plpgsql set search_path='' as $$
declare v public.variants;
begin
 select * into v from public.variants where id=new.variant_id;
 new.is_preorder:=v.is_preorder; new.expected_delivery:=v.expected_delivery;
 if v.is_preorder and v.expected_delivery < (now() at time zone 'Asia/Ho_Chi_Minh')::date then
  raise exception 'Đợt đặt trước đã hết hạn. Vui lòng chờ cửa hàng cập nhật ngày giao';
 end if;
 return new;
end $$;
create trigger preorder_snapshot before insert on public.order_items for each row execute function public.snapshot_preorder();
do $$ declare definition text; old_check text := 'if length(trim(p_payload->>''customer_note''))=0 then'; begin
 select pg_get_functiondef('public.create_order_before_sellers(uuid,jsonb,uuid)'::regprocedure) into definition;
 if position(old_check in definition)=0 then raise exception 'Unexpected create_order implementation'; end if;
 execute replace(definition,old_check,'if not v.is_preorder and length(trim(p_payload->>''customer_note''))=0 then');
end $$;
revoke all on function public.snapshot_preorder() from public,anon,authenticated;
commit;
-- KEYNEST STEP 035_preorders END

-- KEYNEST STEP 036_order_receipts BEGIN
begin;
create table public.order_receipts (
 id uuid primary key default gen_random_uuid(),
 order_id uuid not null unique references public.orders(id),
 payload jsonb not null,
 status text not null default 'pending' check(status in ('pending','sending','sent','failed')),
 attempts integer not null default 0,
 available_at timestamptz not null default now(),
 lease_until timestamptz,
 claim_token uuid,
 last_error text,
 sent_at timestamptz,
 created_at timestamptz not null default now()
);
create index order_receipts_pending on public.order_receipts(available_at) where status in ('pending','sending');
alter table public.order_receipts enable row level security;
revoke all on public.order_receipts from public,anon,authenticated;
grant select,insert,update on public.order_receipts to service_role;

-- Deferred until items and wallet/bank payment changes have all committed.
-- No old orders are backfilled. Unique order_id deduplicates repeated webhooks.
create function public.queue_order_receipt() returns trigger language plpgsql security definer set search_path='' as $$
declare o public.orders; recipient text;
begin
 select * into o from public.orders where id=new.id;
 if o.paid_at is null or o.status not in ('processing','completed') then return null; end if;
 select email into recipient from auth.users where id=o.user_id;
 if recipient is null or recipient='' then return null; end if;
 insert into public.order_receipts(order_id,payload) values(o.id,jsonb_build_object(
  'id',o.id,'number',o.number,'email',recipient,'paid_at',o.paid_at,'method',o.method,
  'subtotal',o.subtotal,'discount',o.discount,'total',o.total,
  'items',coalesce((select jsonb_agg(jsonb_build_object('name',i.name,'variant_name',i.variant_name,
   'price',i.price,'quantity',i.quantity,'is_preorder',i.is_preorder,'expected_delivery',i.expected_delivery) order by i.id)
   from public.order_items i where i.order_id=o.id),'[]'::jsonb))) on conflict(order_id) do nothing;
 return null;
end $$;
create constraint trigger order_receipt_paid after insert or update of status on public.orders
 deferrable initially deferred for each row execute function public.queue_order_receipt();

create function public.claim_order_receipt() returns setof public.order_receipts language plpgsql security definer set search_path='' as $$
declare target uuid;
begin
 update public.order_receipts set status='failed',last_error='worker_lease_exhausted',claim_token=null,lease_until=null
  where status='sending' and lease_until<=now() and attempts>=8;
 select id into target from public.order_receipts
 where attempts<8 and ((status='pending' and available_at<=now()) or (status='sending' and lease_until<=now()))
 order by available_at,id for update skip locked limit 1;
 if target is null then return; end if;
 return query update public.order_receipts set status='sending',attempts=attempts+1,
  lease_until=now()+interval '2 minutes',claim_token=gen_random_uuid() where id=target returning *;
end $$;
create function public.finish_order_receipt(p_id uuid,p_claim uuid,p_sent boolean,p_error text default '') returns boolean
language plpgsql security definer set search_path='' as $$
begin
 update public.order_receipts set status=case when p_sent then 'sent' when attempts>=8 then 'failed' else 'pending' end,
  sent_at=case when p_sent then now() else null end,lease_until=null,claim_token=null,
  last_error=case when p_sent then null else left(p_error,100) end,
  available_at=now()+make_interval(secs=>least(3600,30*(2^attempts)::int))
 where id=p_id and claim_token=p_claim and status='sending';
 return found;
end $$;
revoke all on function public.queue_order_receipt(),public.claim_order_receipt(),public.finish_order_receipt(uuid,uuid,boolean,text) from public,anon,authenticated;
grant execute on function public.claim_order_receipt(),public.finish_order_receipt(uuid,uuid,boolean,text) to service_role;
commit;
-- KEYNEST STEP 036_order_receipts END

-- KEYNEST STEP 037_tingee_payments BEGIN
begin;
-- Existing payments retain their original transfer instructions. New payments
-- cannot be credited by a provider until routing is durably committed.
create table public.payment_routes (
 payment_id uuid primary key references public.payments(id),
 provider text check(provider in ('tingee','pay2s','sepay')),
 state text not null default 'unassigned' check(state in ('unassigned','creating','ready','failed')),
 claim_token uuid, lease_until timestamptz, attempts integer not null default 0,
 bill_id text unique, qr_account text, qr_image text, qr_expires_at timestamptz,
 bank text, account text, account_name text,
 bank_bin text, va_account text,
 next_poll_at timestamptz not null default now(), remote_closed boolean not null default false,
 last_error text, created_at timestamptz not null default now()
);
create index payment_routes_poll on public.payment_routes(next_poll_at) where provider='tingee' and state='ready' and not remote_closed;
alter table public.payment_routes enable row level security;
revoke all on public.payment_routes from public,anon,authenticated;
grant select,insert,update on public.payment_routes to service_role;
create function public.new_payment_route() returns trigger language plpgsql security definer set search_path='' as $$
begin insert into public.payment_routes(payment_id) values(new.id); return new; end $$;
create trigger new_payment_route after insert on public.payments for each row execute function public.new_payment_route();

create function public.claim_payment_route(p_id uuid,p_claim uuid) returns setof public.payment_routes
language plpgsql security definer set search_path='' as $$
begin
 -- Same lock order as settlement/expiry: payment, then route.
 perform 1 from public.payments where id=p_id and status='pending' and expires_at>now() for update;
 if found then
  update public.payment_routes set state='creating',claim_token=p_claim,lease_until=now()+interval '45 seconds',attempts=attempts+1
  where payment_id=p_id and (state='unassigned' or (state='creating' and lease_until<=now()));
 end if;
 return query select * from public.payment_routes where payment_id=p_id;
end $$;
create function public.finish_payment_route(p_id uuid,p_claim uuid,p_data jsonb) returns boolean
language plpgsql security definer set search_path='' as $$
begin
 perform 1 from public.payments where id=p_id and status='pending' and expires_at>now() for update;
 if not found then return false; end if;
 if p_data->>'provider'='tingee' and (coalesce(p_data->>'bill_id','')='' or coalesce(p_data->>'qr_account','')='' or coalesce(p_data->>'qr_image','')='') then raise exception 'Missing dynamic QR'; end if;
 update public.payment_routes set state=case when p_data->>'provider' is null then 'failed' else 'ready' end,
  provider=p_data->>'provider',bill_id=p_data->>'bill_id',qr_account=p_data->>'qr_account',qr_image=p_data->>'qr_image',
  bank=p_data->>'bank',account=p_data->>'account',account_name=p_data->>'account_name',
  bank_bin=p_data->>'bank_bin',va_account=p_data->>'va_account',qr_expires_at=(p_data->>'expires_at')::timestamptz,
  last_error=p_data->>'error',claim_token=null,lease_until=null
 where payment_id=p_id and state='creating' and claim_token=p_claim;
 if not found then return false; end if;
 if p_data->>'provider'='tingee' then
  update public.payments set expires_at=least(expires_at,(p_data->>'expires_at')::timestamptz) where id=p_id;
 end if;
 return true;
end $$;

create function public.claim_tingee_polls() returns setof jsonb language plpgsql security definer set search_path='' as $$
declare r public.payment_routes; p public.payments;
begin
 for r in select * from public.payment_routes where provider='tingee' and state='ready' and not remote_closed
  and next_poll_at<=now() order by next_poll_at,payment_id for update skip locked limit 20 loop
  -- Lease covers all five batches, each with up to three 8-second API calls.
  update public.payment_routes set next_poll_at=now()+interval '3 minutes' where payment_id=r.payment_id;
  select * into p from public.payments where id=r.payment_id;
  return next to_jsonb(r)||jsonb_build_object('payment',to_jsonb(p));
 end loop;
end $$;

-- Only authenticated provider data can reach this service-only RPC. Guard
-- source and amount at the same time as settlement, including fallback races.
create function public.settle_routed_payment(p_source text,p_transaction text,p_code text,p_amount bigint,p_bill text default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare p public.payments; r public.payment_routes;
begin
 perform public.expire_payments();
 select * into p from public.payments where code=p_code for update;
 if found then
  select * into r from public.payment_routes where payment_id=p.id;
  if (found and (r.state<>'ready' or r.provider is distinct from p_source or (p_source='tingee' and r.bill_id is distinct from p_bill)))
     or (not found and p_source='tingee') then
   -- A second provider can report the same bank transfer. Never offer that
   -- report for manual credit while the assigned provider is reconciling it.
   insert into public.payment_events(transaction_id,code,amount,outcome) values(p_transaction,p_code,p_amount,'provider_mismatch') on conflict do nothing;
   return jsonb_build_object('ignored',true);
  end if;
 end if;
 if p_source not in ('tingee','pay2s','sepay') then raise exception 'Invalid payment source'; end if;
 return public.settle_payment(p_transaction,p_code,p_amount);
end $$;
revoke all on function public.new_payment_route(),public.claim_payment_route(uuid,uuid),public.finish_payment_route(uuid,uuid,jsonb),public.claim_tingee_polls(),public.settle_routed_payment(text,text,text,bigint,text) from public,anon,authenticated;
grant execute on function public.claim_payment_route(uuid,uuid),public.finish_payment_route(uuid,uuid,jsonb),public.claim_tingee_polls(),public.settle_routed_payment(text,text,text,bigint,text) to service_role;
commit;
-- KEYNEST STEP 037_tingee_payments END

-- KEYNEST STEP 038_tingee_static_qr BEGIN
begin;
-- Existing dynamic bills keep their original reconciliation path.
alter table public.payment_routes add column if not exists qr_kind text not null default 'dynamic' check(qr_kind in ('static','dynamic'));

create or replace function public.finish_payment_route(p_id uuid,p_claim uuid,p_data jsonb) returns boolean
language plpgsql security definer set search_path='' as $$
begin
 perform 1 from public.payments where id=p_id and status='pending' and expires_at>now() for update;
 if not found then return false; end if;
 if coalesce(p_data->>'qr_kind','dynamic') not in ('static','dynamic') then raise exception 'Invalid QR kind'; end if;
 if p_data->>'provider'='tingee' and ((coalesce(p_data->>'qr_kind','dynamic')='dynamic' and coalesce(p_data->>'bill_id','')='') or coalesce(p_data->>'qr_account','')='' or coalesce(p_data->>'qr_image','')='') then raise exception 'Missing QR'; end if;
 update public.payment_routes set state=case when p_data->>'provider' is null then 'failed' else 'ready' end,
  qr_kind=coalesce(p_data->>'qr_kind','dynamic'),provider=p_data->>'provider',bill_id=p_data->>'bill_id',qr_account=p_data->>'qr_account',qr_image=p_data->>'qr_image',
  bank=p_data->>'bank',account=p_data->>'account',account_name=p_data->>'account_name',
  bank_bin=p_data->>'bank_bin',va_account=p_data->>'va_account',qr_expires_at=(p_data->>'expires_at')::timestamptz,
  last_error=p_data->>'error',claim_token=null,lease_until=null
 where payment_id=p_id and state='creating' and claim_token=p_claim;
 if not found then return false; end if;
 if p_data->>'provider'='tingee' then
  update public.payments set expires_at=least(expires_at,(p_data->>'expires_at')::timestamptz) where id=p_id;
 end if;
 return true;
end $$;

create or replace function public.settle_routed_payment(p_source text,p_transaction text,p_code text,p_amount bigint,p_bill text default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare p public.payments; r public.payment_routes;
begin
 perform public.expire_payments();
 select * into p from public.payments where code=p_code for update;
 if found then
  select * into r from public.payment_routes where payment_id=p.id;
  if (found and (r.state<>'ready' or r.provider is distinct from p_source or (p_source='tingee' and (r.qr_kind<>'dynamic' or r.bill_id is distinct from p_bill))))
     or (not found and p_source='tingee') then
   -- A second provider can report the same bank transfer. Never offer that
   -- report for manual credit while the assigned provider is reconciling it.
   insert into public.payment_events(transaction_id,code,amount,outcome) values(p_transaction,p_code,p_amount,'provider_mismatch') on conflict do nothing;
   return jsonb_build_object('ignored',true);
  end if;
 end if;
 if p_source not in ('tingee','pay2s','sepay') then raise exception 'Invalid payment source'; end if;
 return public.settle_payment(p_transaction,p_code,p_amount);
end $$;

-- Only server-verified CREDIT transactions from the signed history API reach here.
-- Persist source identity so retries and two payments cannot spend the same transfer.
create function public.settle_tingee_static(p_transaction text,p_code text,p_amount bigint,p_account text,p_bank text,p_time timestamptz)
returns jsonb language plpgsql security definer set search_path='' as $$
declare p public.payments; r public.payment_routes;
begin
 perform public.expire_payments();
 select * into p from public.payments where code=p_code for update;
 if not found then return jsonb_build_object('ignored',true); end if;
 select * into r from public.payment_routes where payment_id=p.id;
 if not found or r.provider is distinct from 'tingee' or r.state<>'ready' or r.qr_kind<>'static'
   or p_account is distinct from r.account or p_bank is distinct from r.bank_bin
   or p_time is null or p_time < date_trunc('second',p.created_at) or p_time > clock_timestamp()+interval '5 minutes'
   or p_transaction is null or p_transaction !~ '^tingee-static:[a-f0-9]{64}$' or p_amount is null or p_amount<=0 then
  return jsonb_build_object('ignored',true);
 end if;
 if p_time > p.expires_at then
  insert into public.payment_events(transaction_id,code,amount,outcome) values(p_transaction,p_code,p_amount,'needs_review') on conflict do nothing;
  return jsonb_build_object('review',true);
 end if;
 return public.settle_payment(p_transaction,p_code,p_amount);
end $$;
revoke all on function public.settle_tingee_static(text,text,bigint,text,text,timestamptz) from public,anon,authenticated;
grant execute on function public.settle_tingee_static(text,text,bigint,text,text,timestamptz) to service_role;
commit;
-- KEYNEST STEP 038_tingee_static_qr END

-- KEYNEST STEP 039_tingee_late_wallet_credit BEGIN
begin;

-- Tingee may expose a bank credit only after a static QR's payment deadline.
-- A verified wallet top-up received before that deadline is safe to credit
-- even if polling observes it later. Expired orders still require review since
-- their reserved inventory may already have been released.
create or replace function public.settle_tingee_static(
  p_transaction text,
  p_code text,
  p_amount bigint,
  p_account text,
  p_bank text,
  p_time timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  p public.payments;
  r public.payment_routes;
  e public.payment_events;
begin
  perform public.expire_payments();

  select * into p
  from public.payments
  where code = p_code
  for update;
  if not found then return jsonb_build_object('ignored', true); end if;

  select * into r
  from public.payment_routes
  where payment_id = p.id
  for update;
  if not found
     or r.provider is distinct from 'tingee'
     or r.state <> 'ready'
     or r.qr_kind <> 'static'
     or p_account is distinct from r.account
     or p_bank is distinct from r.bank_bin
     or p_time is null
     or p_time < date_trunc('second', p.created_at)
     or p_time > clock_timestamp() + interval '5 minutes'
     or p_transaction is null
     or p_transaction !~ '^tingee-static:[a-f0-9]{64}$'
     or p_amount is null
     or p_amount <= 0 then
    return jsonb_build_object('ignored', true);
  end if;

  if p_time > p.expires_at then
    insert into public.payment_events(transaction_id, code, amount, outcome)
    values (p_transaction, p_code, p_amount, 'needs_review')
    on conflict (transaction_id) do nothing;
    return jsonb_build_object('review', true);
  end if;

  -- For wallet top-ups, timestamp and exact amount prove that the transfer
  -- was made in time. Handle pending or expired rows directly because the
  -- shared settle_payment() intentionally rejects expired payments.
  if p.order_id is null
     and p.status in ('pending', 'expired')
     and p.amount = p_amount then
    select * into e
    from public.payment_events
    where transaction_id = p_transaction
    for update;

    if found then
      if e.code is distinct from p_code or e.amount is distinct from p_amount then
        return jsonb_build_object('ignored', true);
      end if;
      if e.outcome in ('paid', 'credited') then
        return jsonb_build_object('duplicate', true);
      end if;
      if e.outcome not in ('received', 'needs_review') then
        return jsonb_build_object('ignored', true);
      end if;
      update public.payment_events
      set outcome = 'received', reason = null
      where transaction_id = p_transaction;
    else
      insert into public.payment_events(transaction_id, code, amount, outcome)
      values (p_transaction, p_code, p_amount, 'received')
      on conflict (transaction_id) do nothing;

      if not found then
        select * into e
        from public.payment_events
        where transaction_id = p_transaction
        for update;
        if not found
           or e.code is distinct from p_code
           or e.amount is distinct from p_amount then
          return jsonb_build_object('ignored', true);
        end if;
        if e.outcome in ('paid', 'credited') then
          return jsonb_build_object('duplicate', true);
        end if;
        if e.outcome not in ('received', 'needs_review') then
          return jsonb_build_object('ignored', true);
        end if;
        update public.payment_events
        set outcome = 'received', reason = null
        where transaction_id = p_transaction;
      end if;
    end if;

    update public.profiles
    set balance = balance + p_amount
    where id = p.user_id;
    if not found then raise exception 'Payment owner profile is missing'; end if;

    insert into public.wallet_ledger(user_id, amount, description)
    values (p.user_id, p_amount, 'Nạp ví ' || p_code);

    update public.payments
    set status = 'paid', transaction_id = p_transaction
    where id = p.id;

    update public.payment_events
    set outcome = 'paid'
    where transaction_id = p_transaction;

    return jsonb_build_object('paid', true);
  end if;

  -- Preserve the standard path for in-deadline orders and route all other
  -- cases (late transfer, wrong amount, cancelled payment) to review.
  return public.settle_payment(p_transaction, p_code, p_amount);
end;
$$;

revoke all on function public.settle_tingee_static(text, text, bigint, text, text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.settle_tingee_static(text, text, bigint, text, text, timestamptz)
  to service_role;

commit;
-- KEYNEST STEP 039_tingee_late_wallet_credit END

-- KEYNEST STEP 040_variant_visibility_delivery_receipts BEGIN
begin;
alter table public.variants add column active boolean not null default true;
do $$ declare definition text; begin
 select pg_get_functiondef('public.save_variant(uuid,jsonb)'::regprocedure) into definition;
 execute replace(definition,'return vid;', 'if p_data ? ''active'' then update public.variants set active=(p_data->>''active'')::boolean where id=vid; end if; return vid;');
 select pg_get_functiondef('public.snapshot_preorder()'::regprocedure) into definition;
 execute replace(definition,'new.is_preorder:=v.is_preorder;', 'if not v.active then raise exception ''Gói sản phẩm đã ngừng bán''; end if; new.is_preorder:=v.is_preorder;');
 select pg_get_functiondef('public.catalog_search(jsonb)'::regprocedure) into definition;
 execute replace(definition,'v.product_id=p.id','v.product_id=p.id and v.active');
end $$;

alter table public.order_receipts drop constraint order_receipts_order_id_key;
alter table public.order_receipts add column kind text not null default 'payment' check(kind in ('payment','delivery'));
alter table public.order_receipts add constraint order_receipts_order_kind_key unique(order_id,kind);

-- Snapshots contain encrypted inventory only. Decryption happens in the email worker.
do $$ declare definition text; begin
 select pg_get_functiondef('public.queue_order_receipt()'::regprocedure) into definition;
 definition:=replace(definition,'''expected_delivery'',i.expected_delivery)', '''expected_delivery'',i.expected_delivery,''delivered_at'',i.delivered_at,''encrypted_keys'',coalesce((select jsonb_agg(k.secret order by k.id) from public.inventory k where k.order_id=o.id and k.item_id=i.id),''[]''::jsonb))');
 definition:=replace(definition,'on conflict(order_id)', 'on conflict(order_id,kind)');
 execute definition;
end $$;

create function public.queue_delivery_receipt() returns trigger language plpgsql security definer set search_path='' as $$
declare o public.orders; recipient text;
begin
 select * into o from public.orders where id=new.order_id;
 if o.paid_at is null or o.status not in ('processing','completed') then return null; end if;
 if not exists(select 1 from public.order_items where order_id=o.id and delivery='manual')
   or exists(select 1 from public.order_items where order_id=o.id and delivered_at is null) then return null; end if;
 select email into recipient from auth.users where id=o.user_id;
 if recipient is null or recipient='' then return null; end if;
 insert into public.order_receipts(order_id,kind,payload) values(o.id,'delivery',jsonb_build_object(
  'id',o.id,'number',o.number,'email',recipient,'paid_at',o.paid_at,'method',o.method,'kind','delivery',
  'subtotal',o.subtotal,'discount',o.discount,'total',o.total,
  'items',(select jsonb_agg(jsonb_build_object('name',i.name,'variant_name',i.variant_name,'quantity',i.quantity,'price',i.price,
    'is_preorder',i.is_preorder,'expected_delivery',i.expected_delivery,'delivered_at',i.delivered_at,
    'encrypted_keys',coalesce((select jsonb_agg(k.secret order by k.id) from public.inventory k where k.order_id=o.id and k.item_id=i.id),'[]'::jsonb)) order by i.id)
    from public.order_items i where i.order_id=o.id))) on conflict(order_id,kind) do nothing;
 return null;
end $$;
create constraint trigger order_delivery_receipt after update of delivered_at on public.order_items
 deferrable initially deferred for each row execute function public.queue_delivery_receipt();
revoke all on function public.queue_delivery_receipt() from public,anon,authenticated;
commit;
-- KEYNEST STEP 040_variant_visibility_delivery_receipts END

-- KEYNEST STEP 041_allow_repeated_inventory_data BEGIN
begin;
-- Each inventory row is one sellable unit, even when its contents match
-- another row. Allocation and warranty tracking continue to use inventory.id.
alter table public.inventory drop constraint inventory_variant_id_secret_hash_key;
commit;
-- KEYNEST STEP 041_allow_repeated_inventory_data END

-- KEYNEST STEP 042_unlimited_shared_key BEGIN
begin;
alter table public.variants add column unlimited boolean not null default false;
alter table public.variants add constraint unlimited_key_only check(not unlimited or (delivery='key' and not is_preorder));
create table public.variant_shared_keys (
 variant_id uuid primary key references public.variants(id) on delete cascade,
 secret text not null,
 secret_hash text not null
);
alter table public.variant_shared_keys enable row level security;
revoke all on public.variant_shared_keys from public,anon,authenticated;
grant select,insert,update,delete on public.variant_shared_keys to service_role;

create or replace function public.save_variant(p_product uuid,p_data jsonb) returns uuid
language plpgsql set search_path=public as $$ declare vid uuid; old public.variants; unlimited_mode boolean; begin
 if p_data->>'id' is not null then
  select * into old from variants where id=(p_data->>'id')::uuid and product_id=p_product for update;
  if not found then raise exception 'Không tìm thấy gói'; end if;
 end if;
 unlimited_mode:=coalesce((p_data->>'unlimited')::boolean,old.unlimited,false);
 if old.id is not null and old.unlimited<>unlimited_mode then raise exception 'Hãy tạo gói mới để đổi chế độ kho'; end if;
 if unlimited_mode and (p_data->>'delivery'<>'key' or coalesce((p_data->>'is_preorder')::boolean,false)) then raise exception 'Gói dùng chung key phải giao mã tự động'; end if;
 if unlimited_mode and old.id is null and coalesce(p_data->'shared_key'->>'secret','')='' then raise exception 'Cần nhập key dùng chung'; end if;
 vid:=save_variant_core(p_product,p_data);
 if p_data ? 'warranty_days' then update variants set warranty_days=(p_data->>'warranty_days')::integer where id=vid; end if;
 if p_data ? 'is_preorder' then update variants set is_preorder=(p_data->>'is_preorder')::boolean,
 expected_delivery=case when (p_data->>'is_preorder')::boolean then (p_data->>'expected_delivery')::date else null end where id=vid; end if;
 if p_data ? 'active' then update variants set active=(p_data->>'active')::boolean where id=vid; end if;
 -- Availability compatibility for existing catalog/cart clients. Never decremented.
 update variants set unlimited=unlimited_mode,stock=case when unlimited_mode then 100000 else stock end where id=vid;
 if unlimited_mode and coalesce(p_data->'shared_key'->>'secret','')<>'' then
  insert into variant_shared_keys(variant_id,secret,secret_hash) values(vid,p_data->'shared_key'->>'secret',p_data->'shared_key'->>'hash')
  on conflict(variant_id) do update set secret=excluded.secret,secret_hash=excluded.secret_hash;
 end if;
 return vid;
end $$;

do $$ declare definition text; needle text; begin
 select pg_get_functiondef('public.create_order_before_sellers(uuid,jsonb,uuid)'::regprocedure) into definition;
 needle:='update variants set stock=stock-n where id=v.id;';
 if position(needle in definition)=0 then raise exception 'Unexpected checkout implementation'; end if;
 definition:=replace(definition,needle,'if not v.unlimited then update variants set stock=stock-n where id=v.id; end if;');
 needle:='if v.delivery=''key'' then for j in 1..n loop';
 if position(needle in definition)=0 then raise exception 'Unexpected key allocation implementation'; end if;
 definition:=replace(definition,needle,'if v.unlimited then
   if not exists(select 1 from public.variant_shared_keys where variant_id=v.id) then raise exception ''Chưa cấu hình key dùng chung''; end if;
   insert into public.inventory(variant_id,secret,secret_hash,order_id,item_id)
    select v.id,k.secret,k.secret_hash,oid,iid from public.variant_shared_keys k cross join generate_series(1,n) where k.variant_id=v.id;
  elsif v.delivery=''key'' then for j in 1..n loop');
 execute definition;
 select pg_get_functiondef('public.release_order(uuid)'::regprocedure) into definition;
 definition:=replace(definition,'where id=i.variant_id;', 'where id=i.variant_id and not unlimited;');
 definition:=replace(definition,'update inventory set order_id=null,item_id=null where order_id=p_order;', 'delete from public.inventory k using public.variants v where k.variant_id=v.id and v.unlimited and k.order_id=p_order; update inventory set order_id=null,item_id=null where order_id=p_order;');
 execute definition;
 select pg_get_functiondef('public.import_keys(uuid,jsonb)'::regprocedure) into definition;
 definition:=replace(definition,'v.delivery<>''key''', '(v.delivery<>''key'' or v.unlimited)');
 execute definition;
end $$;
commit;
-- KEYNEST STEP 042_unlimited_shared_key END

-- KEYNEST STEP 043_product_delivery_kind BEGIN
begin;
alter table public.products add column product_kind text not null default 'key'
  check (product_kind in ('key','account','source','product','service'));
alter table public.order_items add column product_kind text not null default 'key'
  check (product_kind in ('key','account','source','product','service'));

-- Preserve the purchased classification independently of later catalog edits.
create function public.snapshot_product_kind() returns trigger
language plpgsql set search_path='' as $$
begin
  select p.product_kind into new.product_kind from public.products p where p.id=new.product_id;
  return new;
end $$;
create trigger order_product_kind before insert on public.order_items
  for each row execute function public.snapshot_product_kind();
revoke all on function public.snapshot_product_kind() from public,anon,authenticated;

-- Seller edits use the same field and existing ownership checks.
do $$ declare definition text; marker text; begin
  select pg_get_functiondef('public.seller_command(uuid,text,jsonb)'::regprocedure) into definition;
  marker := 'insert into audit_logs(user_id,action,target) values(p_actor,''seller_product'',target::text);';
  if strpos(definition,marker)=0 then raise exception 'seller product marker not found'; end if;
  execute replace(definition,marker,
    'if p_data ? ''product_kind'' then update products set product_kind=p_data->>''product_kind'' where id=target; end if; ' || marker);
end $$;
commit;
-- KEYNEST STEP 043_product_delivery_kind END

-- KEYNEST STEP 044_account_carts BEGIN
begin;
create table public.account_carts (
  user_id uuid primary key references public.profiles(id) on delete cascade,
  items jsonb not null default '[]' check(jsonb_typeof(items)='array' and jsonb_array_length(items)<=20),
  updated_at timestamptz not null default now()
);
alter table public.account_carts enable row level security;
revoke all on public.account_carts from public,anon,authenticated;
grant select,insert,update,delete on public.account_carts to service_role;
commit;
-- KEYNEST STEP 044_account_carts END

-- KEYNEST STEP 045_seller_product_review BEGIN
begin;
alter table public.products
 add column review_status text not null default 'pending' check(review_status in ('pending','approved','rejected')),
 add column review_reason text not null default '',
 add column review_version integer not null default 1;
-- Existing seller listings also require inspection; purchased orders are unchanged.
update public.products set active=false where seller_id is not null;
create function public.guard_product_review() returns trigger language plpgsql set search_path='' as $$
begin
 if new.seller_id is null then return new; end if;
 if tg_op='INSERT' then new.review_status:='pending'; new.review_version:=1;
 elsif (to_jsonb(new)-array['active','featured','sort_order','review_status','review_reason','review_version']) is distinct from
       (to_jsonb(old)-array['active','featured','sort_order','review_status','review_reason','review_version']) then
  new.review_status:='pending'; new.review_reason:=''; new.review_version:=old.review_version+1;
 end if;
 if new.review_status<>'approved' then new.active:=false; end if;
 return new;
end $$;
create trigger guard_product_review before insert or update on public.products for each row execute function public.guard_product_review();

create function public.invalidate_product_review() returns trigger language plpgsql security definer set search_path='' as $$
declare pid uuid;
begin
 if tg_table_name='variants' then
  if tg_op='UPDATE' and (to_jsonb(new)-'stock')=(to_jsonb(old)-'stock') then return null; end if;
  if tg_op='DELETE' then pid:=old.product_id; else pid:=new.product_id; end if;
 else
  -- Allocating inventory to paid orders does not change the reviewed offering.
  if tg_table_name='inventory' then
   if new.order_id is not null then return null; end if;
  end if;
  select product_id into pid from public.variants where id=new.variant_id;
 end if;
 update public.products set review_status='pending',review_reason='',review_version=review_version+1,active=false
 where id=pid and seller_id is not null;
 return null;
end $$;
create trigger variant_product_review after insert or update or delete on public.variants for each row execute function public.invalidate_product_review();
create trigger inventory_product_review after insert on public.inventory for each row execute function public.invalidate_product_review();
create trigger shared_key_product_review after insert or update on public.variant_shared_keys for each row execute function public.invalidate_product_review();

create function public.review_seller_product(p_actor uuid,p_product uuid,p_version integer,p_approve boolean,p_reason text)
returns void language plpgsql security definer set search_path='' as $$
declare p public.products;
begin
 if not exists(select 1 from public.profiles where id=p_actor and role='admin')
 or exists(select 1 from public.account_controls where user_id=p_actor and suspended) then raise exception 'Cần quyền quản trị'; end if;
 select * into p from public.products where id=p_product and seller_id is not null for update;
 if not found or p.review_version<>p_version then raise exception 'Sản phẩm đã thay đổi. Tải lại để kiểm tra trước khi duyệt'; end if;
 if not p_approve and char_length(btrim(coalesce(p_reason,'')))<10 then raise exception 'Nhập lý do từ chối ít nhất 10 ký tự'; end if;
 if p_approve and not exists(select 1 from public.variants where product_id=p.id and active) then raise exception 'Cần ít nhất một gói đang hoạt động'; end if;
 update public.products set review_status=case when p_approve then 'approved' else 'rejected' end,
 review_reason=btrim(coalesce(p_reason,'')),active=p_approve,review_version=review_version+1 where id=p.id;
 insert into public.audit_logs(user_id,action,target) values(p_actor,case when p_approve then 'seller_product_approved' else 'seller_product_rejected' end,p.id::text);
end $$;
revoke all on function public.guard_product_review(),public.invalidate_product_review(),public.review_seller_product(uuid,uuid,integer,boolean,text) from public,anon,authenticated;
grant execute on function public.review_seller_product(uuid,uuid,integer,boolean,text) to service_role;
commit;
-- KEYNEST STEP 045_seller_product_review END

-- KEYNEST STEP 046_seller_review_notifications BEGIN
begin;
create function public.notify_seller_product_review() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if new.seller_id is null or new.review_status not in ('approved','rejected') then return null; end if;
 if new.review_status=old.review_status and new.review_reason=old.review_reason then return null; end if;
 insert into public.notifications(id,user_id,title,body,href)
 values('seller-review:'||new.id||':'||new.review_version,new.seller_id,
  case when new.review_status='approved' then 'Sản phẩm đã được duyệt · ' else 'Sản phẩm bị từ chối · ' end||new.name,
  case when new.review_status='approved' then 'Admin đã duyệt sản phẩm của bạn và mở bán trên cửa hàng.'
   else 'Lý do: '||new.review_reason||E'\nChỉnh sửa sản phẩm để admin kiểm tra lại.' end,
  '/seller?tab=products') on conflict(id) do nothing;
 return null;
end $$;
create trigger seller_product_review_notification after update on public.products
for each row execute function public.notify_seller_product_review();
revoke all on function public.notify_seller_product_review() from public,anon,authenticated;
commit;
-- KEYNEST STEP 046_seller_review_notifications END

-- KEYNEST STEP 047_chat_viewer_permissions BEGIN
begin;
do $$ declare definition text; begin
 select pg_get_functiondef('public.seller_conversation(uuid,uuid,text,text,uuid)'::regprocedure) into definition;
 if strpos(definition,'''item_id'',i.id')=0 then raise exception 'Conversation return marker missing'; end if;
 definition:=replace(definition,'''item_id'',i.id',
  '''can_message'',actor_role<>''admin'',''viewer_role'',case when actor_role=''admin'' then ''admin'' when p_actor=o.user_id then ''customer'' else ''seller'' end,''item_id'',i.id');
 definition:=replace(definition,'if actor_role=''admin'' or char_length(btrim(p_body)) not between 1 and 3000 or p_request is null then',
  'if actor_role=''admin'' then raise exception ''Quản trị viên chỉ được xem cuộc trò chuyện. Hãy phản hồi qua yêu cầu hỗ trợ''; end if; if p_body is null or char_length(btrim(p_body)) not between 1 and 3000 or p_request is null then');
 execute definition;
end $$;
commit;
-- KEYNEST STEP 047_chat_viewer_permissions END

-- KEYNEST STEP 048_admin_buyer_chat BEGIN
begin;
do $$ declare definition text; begin
 select pg_get_functiondef('public.seller_conversation(uuid,uuid,text,text,uuid)'::regprocedure) into definition;
 if strpos(definition,'''can_message'',actor_role<>''admin''')=0 then raise exception 'Apply migration 047 before 048'; end if;
 definition:=replace(definition,
  'if actor_role=''admin'' then raise exception ''Quản trị viên chỉ được xem cuộc trò chuyện. Hãy phản hồi qua yêu cầu hỗ trợ'';',
  'if actor_role=''admin'' and p_actor<>o.user_id then raise exception ''Quản trị viên chỉ được xem cuộc trò chuyện. Hãy phản hồi qua yêu cầu hỗ trợ'';');
 definition:=replace(definition,'''can_message'',actor_role<>''admin''',
  '''can_message'',(p_actor=o.user_id or (p_actor=i.seller_id and actor_role<>''admin''))');
 definition:=replace(definition,
  'case when actor_role=''admin'' then ''admin'' when p_actor=o.user_id then ''customer'' else ''seller'' end',
  'case when p_actor=o.user_id then ''customer'' when actor_role=''admin'' then ''admin'' else ''seller'' end');
 execute definition;
end $$;
commit;
-- KEYNEST STEP 048_admin_buyer_chat END

-- KEYNEST STEP 049_admin_buyer_refund_request BEGIN
begin;
-- An administrator purchasing from a seller has the same request rights as a buyer.
-- Observer administrators cannot open a dispute for someone else's order.
do $$
declare definition text; marker text;
begin
 select pg_get_functiondef('public.seller_conversation(uuid,uuid,text,text,uuid)'::regprocedure) into definition;
 marker := 'if actor_role=''admin'' or char_length(btrim(p_body)) not between 10 and 2000 or o.status';
 if strpos(definition,marker)=0 then raise exception 'Refund request guard not found'; end if;
 definition := replace(definition,marker,
  'if (actor_role=''admin'' and p_actor<>o.user_id) or p_body is null or char_length(btrim(p_body)) not between 10 and 2000 or o.status');
 execute definition;
end $$;
commit;
-- KEYNEST STEP 049_admin_buyer_refund_request END

-- KEYNEST STEP 050_chat_reply_marks_read BEGIN
begin;
do $$
declare definition text; marker text;
begin
 select pg_get_functiondef('public.seller_conversation(uuid,uuid,text,text,uuid)'::regprocedure) into definition;
 marker := 'if message_id is not null then';
 if strpos(definition,marker)=0 then raise exception 'Chat message insert marker not found'; end if;
 -- Only a newly accepted reply acknowledges incoming messages in this conversation.
 -- Retrying an old request must not clear notifications for newer messages.
 definition := replace(definition,marker,marker || '
   update public.notifications n set read_at=now()
   where n.user_id=p_actor and n.read_at is null and exists (
    select 1 from public.seller_chat_messages m
    where m.item_id=p_item and m.author_id<>p_actor and n.id=''seller-chat:''||m.id
   );');
 execute definition;
end $$;
commit;
-- KEYNEST STEP 050_chat_reply_marks_read END

-- KEYNEST STEP 051_seller_refund_notifications BEGIN
begin;
create function public.notify_seller_refund_request() returns trigger
language plpgsql security definer set search_path='' as $$
declare o public.orders; i public.order_items;
begin
 select * into o from public.orders where id=new.order_id;
 select * into i from public.order_items where id=new.item_id;
 insert into public.notifications(id,user_id,title,body,href)
 values('seller-refund:'||new.order_id,
  case when new.requested_by=o.user_id then new.seller_id else o.user_id end,
  'Yêu cầu hoàn tiền · '||o.number||' · '||i.name,new.reason,
  case when new.requested_by=o.user_id then '/seller?tab=sales' else '/orders/'||o.id end)
 on conflict(id) do nothing;
 return null;
end $$;
create trigger seller_refund_request_notification after insert on public.seller_disputes
 for each row execute function public.notify_seller_refund_request();
revoke all on function public.notify_seller_refund_request() from public,anon,authenticated;
-- Surface still-pending requests created before this migration, too.
insert into public.notifications(id,user_id,title,body,href)
select 'seller-refund:'||d.order_id,
 case when d.requested_by=o.user_id then d.seller_id else o.user_id end,
 'Yêu cầu hoàn tiền · '||o.number||' · '||i.name,d.reason,
 case when d.requested_by=o.user_id then '/seller?tab=sales' else '/orders/'||o.id end
from public.seller_disputes d join public.orders o on o.id=d.order_id
join public.order_items i on i.id=d.item_id where d.status='open'
on conflict(id) do nothing;
commit;
-- KEYNEST STEP 051_seller_refund_notifications END

-- KEYNEST STEP 052_item_refunds BEGIN
begin;
alter table public.order_items add column refund_amount bigint not null default 0 check(refund_amount>=0), add column refunded_at timestamptz;
alter table public.tickets add column refund_item_id uuid references public.order_items(id);
alter table public.seller_disputes drop constraint seller_disputes_pkey;
alter table public.seller_disputes add primary key(item_id);
create index seller_disputes_order on public.seller_disputes(order_id);
alter table public.seller_disputes add column amount bigint not null default 0 check(amount>=0), add column agreed_by uuid references public.profiles(id);
-- Use the same discount allocation and rounding as seller settlement.
create function public.item_paid_amount(p_item uuid) returns bigint language sql stable set search_path='' as $$
 select case when o.subtotal=0 then 0 else
  floor((select sum(x.price::numeric*x.quantity) from public.order_items x where x.order_id=o.id and x.id<=i.id)*o.total/o.subtotal)
  -floor(coalesce((select sum(x.price::numeric*x.quantity) from public.order_items x where x.order_id=o.id and x.id<i.id),0)*o.total/o.subtotal) end::bigint
 from public.order_items i join public.orders o on o.id=i.order_id where i.id=p_item
$$;
revoke all on function public.item_paid_amount(uuid) from public,anon,authenticated;
update public.seller_disputes set amount=public.item_paid_amount(item_id);
update public.tickets t set refund_item_id=d.item_id from public.seller_disputes d where d.ticket_id=t.id;
drop index public.one_open_warranty_per_order;
create unique index one_open_warranty_per_order on public.tickets(order_id) where kind='warranty' and status in ('open','in_progress') and refund_item_id is null;
create unique index one_open_refund_per_item on public.tickets(refund_item_id) where status in ('open','in_progress');

-- Internal only: the chat function locks buyer, order, item and dispute first.
create function public.complete_item_refund(p_item uuid,p_actor uuid,p_reason text) returns void
language plpgsql security definer set search_path='' as $$
declare i public.order_items; o public.orders; d public.seller_disputes; uid uuid;
begin
 select * into i from public.order_items where id=p_item;
 perform 1 from public.profiles where id=(select user_id from public.orders where id=i.order_id) for update;
 select * into o from public.orders where id=i.order_id for update;
 select * into i from public.order_items where id=p_item for update;
 select * into d from public.seller_disputes where item_id=p_item for update;
 if d.item_id is null or d.status not in ('open','agreed') or i.refunded_at is not null or i.seller_reversed_at is not null
  or i.seller_settled_at is not null or o.status not in ('processing','completed') or o.paid_at is null
  or d.amount<>public.item_paid_amount(p_item) then raise exception 'Sản phẩm không thể hoàn tiền hoặc đã hoàn trước đó'; end if;
 if ((d.agreed_by=p_actor and p_actor<>d.requested_by and p_actor in(o.user_id,i.seller_id) and d.requested_by in(o.user_id,i.seller_id))
  or (p_actor not in(o.user_id,i.seller_id) and exists(select 1 from public.profiles where id=p_actor and role='admin'))) is not true
  or exists(select 1 from public.account_controls where user_id=p_actor and suspended) then raise exception 'Không có quyền hoàn tiền sản phẩm'; end if;
 update public.profiles set balance=balance+d.amount where id=o.user_id;
 insert into public.wallet_ledger(user_id,amount,description) values(o.user_id,d.amount,'Hoàn sản phẩm '||o.number||' · '||i.name||' · '||i.id);
 update public.order_items set refund_amount=d.amount,refunded_at=now(),seller_reversed_at=now() where id=i.id;
 update public.seller_disputes set status='refunded',resolution=p_reason,resolved_at=now() where item_id=i.id;
 if not exists(select 1 from public.order_items where order_id=o.id and refunded_at is null) then
  update public.orders set status='refunded',refunded_at=now(),refund_method='wallet',refund_reason=p_reason,refund_ticket_id=d.ticket_id,refunded_by=p_actor where id=o.id;
 elsif o.status='processing' and not exists(select 1 from public.order_items where order_id=o.id and refunded_at is null and delivered_at is null) then
  update public.orders set status='completed' where id=o.id;
 end if;
 update public.tickets set status='closed',reply=p_reason,updated_at=now() where id=d.ticket_id;
 insert into public.audit_logs(user_id,action,target) values(p_actor,'refund_item_wallet',i.id::text);
 update public.notifications set read_at=coalesce(read_at,now()) where id='seller-refund:'||i.id or id='seller-refund:'||o.id;
 foreach uid in array array[o.user_id,i.seller_id] loop
  insert into public.notifications(id,user_id,title,body,href) values('seller-refund:done:'||i.id||':'||uid,uid,
   'Đã hoàn tiền sản phẩm · '||o.number,i.name||' · '||d.amount||' ₫ đã hoàn vào ví người mua.',
   case when uid=o.user_id then '/orders/'||o.id else '/seller?tab=sales' end) on conflict(id) do nothing;
 end loop;
end $$;
revoke all on function public.complete_item_refund(uuid,uuid,text) from public,anon,authenticated,service_role;

create or replace function public.seller_conversation(p_actor uuid,p_item uuid,p_action text default 'read',p_body text default '',p_request uuid default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare i public.order_items; o public.orders; d public.seller_disputes; tid uuid; actor_role text; old_message public.seller_chat_messages; message_id uuid; eligible boolean; participant boolean;
begin
 select role into actor_role from public.profiles where id=p_actor;
 if actor_role is null or exists(select 1 from public.account_controls where user_id=p_actor and suspended) then raise exception 'Không có quyền truy cập'; end if;
 select * into i from public.order_items where id=p_item;
 if i.id is null or i.seller_id is null or exists(select 1 from public.profiles where id=i.seller_id and role='admin') then raise exception 'Sản phẩm này được hỗ trợ qua KEYNEST'; end if;
 if p_action='read' then select * into o from public.orders where id=i.order_id;
 else
  perform 1 from public.profiles where id=(select user_id from public.orders where id=i.order_id) for update;
  select * into o from public.orders where id=i.order_id for update;
  select * into i from public.order_items where id=p_item for update;
 end if;
 participant:=p_actor in(o.user_id,i.seller_id);
 if not participant and actor_role<>'admin' then raise exception 'Không có quyền truy cập cuộc trò chuyện'; end if;
 select * into d from public.seller_disputes where item_id=i.id;
 eligible:=participant and o.paid_at is not null and o.status in('processing','completed') and i.seller_settled_at is null and i.seller_reversed_at is null and i.refunded_at is null and (i.delivered_at is null or i.delivered_at+interval '48 hours'>clock_timestamp());
 if p_action='message' then
  if not participant then raise exception 'Quản trị viên chỉ được xem cuộc trò chuyện. Hãy phản hồi qua yêu cầu hỗ trợ'; end if;
  if p_body is null or char_length(btrim(p_body)) not between 1 and 3000 or p_request is null then raise exception 'Tin nhắn không hợp lệ'; end if;
  select * into old_message from public.seller_chat_messages where author_id=p_actor and request_id=p_request;
  if found and (old_message.item_id<>p_item or old_message.body<>btrim(p_body)) then raise exception 'Mã gửi đã được sử dụng'; end if;
  insert into public.seller_chat_messages(item_id,author_id,body,request_id) values(p_item,p_actor,btrim(p_body),p_request) on conflict(author_id,request_id) do nothing returning id into message_id;
  if message_id is not null then
   update public.notifications n set read_at=now() where n.user_id=p_actor and n.read_at is null and exists(select 1 from public.seller_chat_messages m where m.item_id=p_item and m.author_id<>p_actor and n.id='seller-chat:'||m.id);
   insert into public.notifications(id,user_id,title,href) values('seller-chat:'||message_id,case when p_actor=o.user_id then i.seller_id else o.user_id end,'Tin nhắn mới · '||o.number||' · '||i.name,case when p_actor=o.user_id then '/seller?tab=sales' else '/orders/'||o.id end);
  end if;
 elsif p_action='request' then
  if not eligible or d.item_id is not null or p_body is null or char_length(btrim(p_body)) not between 10 and 2000 then raise exception 'Không thể yêu cầu hoàn tiền sản phẩm'; end if;
  insert into public.tickets(user_id,order_id,refund_item_id,kind,subject,message) values(o.user_id,o.id,i.id,'warranty','Hoàn tiền sản phẩm · '||i.name||' · '||o.number,btrim(p_body)) returning id into tid;
  insert into public.seller_disputes(order_id,item_id,requested_by,seller_id,ticket_id,reason,amount) values(o.id,i.id,p_actor,i.seller_id,tid,btrim(p_body),public.item_paid_amount(i.id));
 elsif p_action in('agree','reject','refund') then
  if p_action in('reject','refund') and (actor_role<>'admin' or participant) then raise exception 'Cần quản trị viên không tham gia đơn hàng'; end if;
  select * into d from public.seller_disputes where item_id=p_item for update;
  if not found or d.status not in('open','agreed') then raise exception 'Yêu cầu đã xử lý hoặc không tồn tại'; end if;
  if p_action='agree' then
   if not participant or p_actor=d.requested_by then raise exception 'Chỉ bên còn lại được xác nhận đồng ý'; end if;
   if d.created_at+interval '48 hours'<=clock_timestamp() then raise exception 'Yêu cầu quá 48 giờ, vui lòng chờ admin xử lý'; end if;
   update public.seller_disputes set agreed_by=p_actor,status='agreed' where item_id=i.id;
   perform public.complete_item_refund(i.id,p_actor,'Hai bên đã đồng ý. Đã hoàn tiền sản phẩm vào ví người mua.');
  else
   if p_body is null or char_length(btrim(p_body)) not between 10 and 2000 then raise exception 'Nhập lý do xử lý từ 10 đến 2000 ký tự'; end if;
   if p_action='refund' then perform public.complete_item_refund(i.id,p_actor,btrim(p_body));
   else
    update public.seller_disputes set status='rejected',resolution=btrim(p_body),resolved_at=now() where item_id=i.id;
    update public.tickets set status='closed',reply=btrim(p_body),updated_at=now() where id=d.ticket_id;
   end if;
   insert into public.audit_logs(user_id,action,target) values(p_actor,'seller_dispute_'||p_action,i.id::text);
  end if;
 elsif p_action<>'read' then raise exception 'Thao tác không hợp lệ'; end if;
 select * into d from public.seller_disputes where item_id=i.id;
 select * into o from public.orders where id=o.id;
 return jsonb_build_object('item_id',i.id,'name',i.name,'variant_name',i.variant_name,'quantity',i.quantity,'seller_name',i.seller_name,'order_number',o.number,'order_status',o.status,'order_total',o.total,'refund_amount',coalesce(d.amount,public.item_paid_amount(i.id)),
 'can_message',participant,'viewer_role',case when p_actor=o.user_id then 'customer' when p_actor=i.seller_id then 'seller' else 'admin' end,
 'seller_hold_until',i.delivered_at+interval '48 hours','seller_settled_at',i.seller_settled_at,'can_request',eligible and d.item_id is null,
 'dispute',case when d.item_id is null then null else to_jsonb(d)||jsonb_build_object('response_due_at',d.created_at+interval '48 hours','needs_admin',d.status in('open','agreed') and d.created_at+interval '48 hours'<=clock_timestamp(),'can_resolve',actor_role='admin' and not participant,'can_agree',participant and p_actor<>d.requested_by and d.status='open' and d.created_at+interval '48 hours'>clock_timestamp()) end,
 'messages',coalesce((select jsonb_agg(to_jsonb(m) order by m.created_at,m.id) from (select id,body,created_at,case when author_id=o.user_id then 'customer' else 'seller' end as role from public.seller_chat_messages where item_id=p_item order by created_at desc,id desc limit 200) m),'[]'::jsonb));
end $$;

create or replace function public.notify_seller_refund_request() returns trigger language plpgsql security definer set search_path='' as $$
declare o public.orders; i public.order_items;
begin
 select * into o from public.orders where id=new.order_id;
 select * into i from public.order_items where id=new.item_id;
 insert into public.notifications(id,user_id,title,body,href) values('seller-refund:'||new.item_id,
 case when new.requested_by=o.user_id then new.seller_id else o.user_id end,'Yêu cầu hoàn tiền · '||o.number||' · '||i.name,new.reason,
 case when new.requested_by=o.user_id then '/seller?tab=sales' else '/orders/'||o.id end) on conflict(id) do nothing;
 return null;
end $$;

-- Release unrelated products normally, and never pay out a refunded product.
do $$ declare definition text; begin
 select pg_get_functiondef('public.settle_seller_revenue(uuid)'::regprocedure) into definition;
 definition:=replace(definition,'where order_id=o.id and status in (''open'',''agreed'')','where item_id=i.id and status in (''open'',''agreed'')');
 execute definition;
 select pg_get_functiondef('public.release_seller_funds(uuid)'::regprocedure) into definition;
 definition:=replace(definition,'where d.order_id=o.id and d.status','where d.item_id=i.id and d.status');
 execute definition;
 select pg_get_functiondef('public.seller_command(uuid,text,jsonb)'::regprocedure) into definition;
 definition:=replace(definition,'or i.delivered_at is not null then','or i.delivered_at is not null or i.refunded_at is not null then');
 definition:=replace(definition,'where order_id=o.id and delivered_at is null','where order_id=o.id and delivered_at is null and refunded_at is null');
 execute definition;
 -- A later whole-order admin refund must only return the remaining paid balance.
 select pg_get_functiondef('public.resolve_warranty_refund(uuid,uuid,uuid,text,text,text)'::regprocedure) into definition;
 definition:=replace(definition,'if p_method=''wallet'' then', 'if t.refund_item_id is not null then raise exception ''Yêu cầu này chỉ hoàn sản phẩm. Xử lý tại trao đổi sản phẩm''; end if; if p_method=''wallet'' then');
 definition:=replace(definition,'reply_text text;', 'reply_text text; remaining bigint;');
 definition:=replace(definition,'if p_method=''wallet'' then', 'remaining:=o.total-coalesce((select sum(refund_amount) from order_items where order_id=o.id),0); if remaining<0 then raise exception ''Invalid remaining refund''; end if; if p_method=''wallet'' then');
 definition:=replace(definition,'balance=balance+o.total','balance=balance+remaining');
 definition:=replace(definition,'values(o.user_id,o.total,','values(o.user_id,remaining,');
 execute definition;
 select pg_get_functiondef('public.fulfill_order(uuid,jsonb)'::regprocedure) into definition;
 definition:=replace(definition,'and delivered_at is null','and delivered_at is null and refunded_at is null');
 execute definition;
 select pg_get_functiondef('public.create_warranty(uuid,uuid,uuid[],text)'::regprocedure) into definition;
 definition:=replace(definition,'where order_id=o.id and kind=''warranty''', 'where order_id=o.id and refund_item_id is null and kind=''warranty''');
 definition:=replace(definition,'if i.warranty_days=0 then', 'if i.refunded_at is not null then raise exception ''Sản phẩm đã hoàn tiền''; end if; if i.warranty_days=0 then');
 execute definition;
 select pg_get_functiondef('public.stamp_item_delivery()'::regprocedure) into definition;
 definition:=replace(definition,'where order_id=new.id and', 'where order_id=new.id and refunded_at is null and');
 execute definition;
end $$;
-- Keep item-specific support private to its seller, including mixed-seller orders.
do $$ declare definition text; begin
 select pg_get_functiondef('public.seller_support(uuid,uuid,text)'::regprocedure) into definition;
 definition:=replace(definition,
  'or exists(select 1 from public.order_items where order_id=target_ticket.order_id and seller_id is distinct from p_actor)',
  'or (target_ticket.refund_item_id is not null and not exists(select 1 from public.order_items where id=target_ticket.refund_item_id and seller_id=p_actor)) or (target_ticket.refund_item_id is null and exists(select 1 from public.order_items where order_id=target_ticket.order_id and seller_id is distinct from p_actor))');
 definition:=replace(definition,
  'and not exists(select 1 from public.order_items where order_id=t.order_id and seller_id is distinct from p_actor)',
  'and ((t.refund_item_id is not null and exists(select 1 from public.order_items where id=t.refund_item_id and seller_id=p_actor)) or (t.refund_item_id is null and not exists(select 1 from public.order_items where order_id=t.order_id and seller_id is distinct from p_actor)))');
 definition:=replace(definition,'''status'',t.status,',
  '''refund_item_id'',t.refund_item_id,''refund'',(select to_jsonb(d)||jsonb_build_object(''response_due_at'',d.created_at+interval ''48 hours'',''needs_admin'',d.status in(''open'',''agreed'') and d.created_at+interval ''48 hours''<=clock_timestamp()) from public.seller_disputes d where d.item_id=t.refund_item_id),''status'',t.status,');
 execute definition;
end $$;
commit;
-- KEYNEST STEP 052_item_refunds END

-- KEYNEST STEP 053_checkout_cart BEGIN
begin;

-- Consume each newly created order line in the same transaction as checkout.
-- An idempotent retry reuses existing lines, so it cannot consume the cart twice.
create function public.consume_order_item_cart() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 update public.account_carts c
 set items=coalesce((
  select jsonb_agg(
   case when entry.value->>'variant_id'=new.variant_id::text then
    jsonb_set(entry.value,'{quantity}',to_jsonb((entry.value->>'quantity')::integer-new.quantity))
   else entry.value end order by entry.ordinality
  )
  from jsonb_array_elements(c.items) with ordinality as entry(value,ordinality)
  where entry.value->>'variant_id' is distinct from new.variant_id::text
   or (entry.value->>'quantity')::integer>new.quantity
 ),'[]'::jsonb), updated_at=now()
 where c.user_id=(select o.user_id from public.orders o where o.id=new.order_id)
  and exists(select 1 from jsonb_array_elements(c.items) as entry(value)
   where entry.value->>'variant_id'=new.variant_id::text);
 return new;
end $$;

create trigger consume_order_item_cart after insert on public.order_items
 for each row execute function public.consume_order_item_cart();
revoke all on function public.consume_order_item_cart() from public,anon,authenticated,service_role;

commit;
-- KEYNEST STEP 053_checkout_cart END

-- KEYNEST STEP 054_admin_event_notifications BEGIN
begin;

-- Only trusted triggers create operational inbox entries. No inventory secrets,
-- payment credentials or bank account details are copied into notifications.
create function public.notify_active_admins(p_key text,p_title text,p_body text,p_href text,
 p_time timestamptz default now(),p_exclude uuid default null) returns void
language sql security definer set search_path='' as $$
 insert into public.notifications(id,user_id,title,body,href,created_at)
 select 'admin:'||p_key||':'||p.id,p.id,p_title,p_body,p_href,coalesce(p_time,now())
 from public.profiles p where p.role='admin' and p.id is distinct from p_exclude
 and not exists(select 1 from public.account_controls c where c.user_id=p.id and c.suspended)
 on conflict(id) do nothing
$$;

create function public.notify_admin_order(p_order uuid) returns void
language plpgsql security definer set search_path='' as $$
declare o public.orders; preorder boolean; manual_pending boolean;
begin
 select * into o from public.orders where id=p_order;
 if not found then return; end if;
 select bool_or(i.is_preorder),bool_or(i.delivery='manual' and i.delivered_at is null and i.refunded_at is null)
 into preorder,manual_pending from public.order_items i where i.order_id=o.id;
 if preorder and o.status='pending' then
  perform public.notify_active_admins('preorder:'||o.id,'Đơn đặt trước mới · '||o.number,
   'Khách đã đặt trước, đang chờ thanh toán.','/admin?tab=orders&order='||o.id,o.created_at);
 end if;
 if o.paid_at is not null and o.status in('processing','completed') then
  perform public.notify_active_admins('order-paid:'||o.id,
   case when preorder then 'Đơn đặt trước đã thanh toán' else 'Đơn hàng đã thanh toán' end||' · '||o.number,
   case when manual_pending then 'Có sản phẩm cần giao thủ công. Kiểm tra thông tin và thời gian giao hàng.'
    else 'Đơn hàng đã được ghi nhận thanh toán.' end,'/admin?tab=orders&order='||o.id,o.paid_at);
 end if;
end $$;

create function public.notify_admin_business_event() returns trigger
language plpgsql security definer set search_path='' as $$
declare t public.tickets; p public.products; e public.payment_events;
begin
 if tg_table_name='orders' then
  perform public.notify_admin_order(new.id);
 elsif tg_table_name='order_items' then
  perform public.notify_admin_order(new.order_id);
 elsif tg_table_name='tickets' then
  if new.deleted_at is null and new.refund_item_id is null and new.status in('open','in_progress') then
   perform public.notify_active_admins('ticket:'||new.id,
    case when new.kind='warranty' then 'Yêu cầu bảo hành mới' else 'Yêu cầu hỗ trợ mới' end||' · '||new.subject,
    'Có yêu cầu cần kiểm tra và phản hồi.','/admin?tab=tickets&ticket='||new.id,new.created_at);
  end if;
 elsif tg_table_name='ticket_messages' then
  select * into t from public.tickets where id=new.ticket_id;
  if new.role in('customer','seller') and t.deleted_at is null then
   perform public.notify_active_admins('ticket-message:'||new.id,'Phản hồi hỗ trợ mới · '||t.subject,
    'Khách hàng hoặc người bán vừa gửi thêm trao đổi.','/admin?tab=tickets&ticket='||t.id,new.created_at,new.author_id);
  end if;
 elsif tg_table_name='products' then
  -- Deferred: read the final version after variant/inventory changes in the same
  -- transaction. Multiple invalidations must produce just one review notice.
  select * into p from public.products where id=new.id;
  if p.seller_id is not null and p.review_status='pending' then
   perform public.notify_active_admins('product-review:'||p.id||':'||p.review_version,'Sản phẩm chờ duyệt · '||p.name,
    'Người bán đã gửi sản phẩm hoặc cập nhật nội dung cần kiểm tra lại.','/admin?tab=products');
  end if;
 elsif tg_table_name='seller_withdrawals' then
  if new.status='pending' then
   perform public.notify_active_admins('withdrawal:'||new.id,'Yêu cầu rút tiền của người bán',
    new.amount||' ₫ đang chờ xét duyệt.','/admin?tab=sellers',new.created_at);
  end if;
 elsif tg_table_name='seller_disputes' then
  if new.status in('open','agreed') then
   perform public.notify_active_admins('dispute:'||new.item_id,'Yêu cầu hoàn tiền sản phẩm',
    'Hai bên đang trao đổi. Admin có thể can thiệp sớm; cần kiểm tra nếu quá 48 giờ.','/admin?tab=sellers',new.created_at);
  end if;
 elsif tg_table_name='payment_events' then
  select * into e from public.payment_events where transaction_id=new.transaction_id;
  if e.outcome='needs_review' then
   perform public.notify_active_admins('payment-review:'||md5(e.transaction_id),'Thanh toán cần đối soát',
    e.amount||' ₫ chưa được tự động đối soát. Kiểm tra trước khi ghi có.','/admin?tab=payments',e.created_at);
  end if;
 end if;
 return null;
end $$;

-- Orders are inserted before their items. Defer until COMMIT so preorder/manual
-- snapshots and final wallet/bank payment status are available and rollback-safe.
create constraint trigger admin_order_notification after insert or update on public.orders
 deferrable initially deferred for each row execute function public.notify_admin_business_event();
create constraint trigger admin_order_item_notification after insert on public.order_items
 deferrable initially deferred for each row execute function public.notify_admin_business_event();
create constraint trigger admin_product_review_notification after insert or update on public.products
 deferrable initially deferred for each row execute function public.notify_admin_business_event();
create trigger admin_ticket_notification after insert on public.tickets
 for each row execute function public.notify_admin_business_event();
create trigger admin_ticket_message_notification after insert on public.ticket_messages
 for each row execute function public.notify_admin_business_event();
create trigger admin_withdrawal_notification after insert on public.seller_withdrawals
 for each row execute function public.notify_admin_business_event();
create trigger admin_dispute_notification after insert on public.seller_disputes
 for each row execute function public.notify_admin_business_event();
create constraint trigger admin_payment_review_notification after insert or update on public.payment_events
 deferrable initially deferred for each row execute function public.notify_admin_business_event();
revoke all on function public.notify_active_admins(text,text,text,text,timestamptz,uuid),
 public.notify_admin_order(uuid),public.notify_admin_business_event() from public,anon,authenticated,service_role;

-- Surface existing work that still needs attention when installing the migration.
do $$
declare t public.tickets; o public.orders; p public.products; w public.seller_withdrawals;
 d public.seller_disputes; e public.payment_events;
begin
 for t in select * from public.tickets where deleted_at is null and refund_item_id is null and status in('open','in_progress') loop
  perform public.notify_active_admins('ticket:'||t.id,
   case when t.kind='warranty' then 'Yêu cầu bảo hành mới' else 'Yêu cầu hỗ trợ mới' end||' · '||t.subject,
   'Có yêu cầu cần kiểm tra và phản hồi.','/admin?tab=tickets&ticket='||t.id,t.created_at);
 end loop;
 for o in select * from public.orders where status in('pending','processing') loop
  perform public.notify_admin_order(o.id);
 end loop;
 for p in select * from public.products where seller_id is not null and review_status='pending' loop
  perform public.notify_active_admins('product-review:'||p.id||':'||p.review_version,'Sản phẩm chờ duyệt · '||p.name,
   'Người bán đã gửi sản phẩm hoặc cập nhật nội dung cần kiểm tra lại.','/admin?tab=products');
 end loop;
 for w in select * from public.seller_withdrawals where status='pending' loop
  perform public.notify_active_admins('withdrawal:'||w.id,'Yêu cầu rút tiền của người bán',w.amount||' ₫ đang chờ xét duyệt.','/admin?tab=sellers',w.created_at);
 end loop;
 for d in select * from public.seller_disputes where status in('open','agreed') loop
  perform public.notify_active_admins('dispute:'||d.item_id,'Yêu cầu hoàn tiền sản phẩm',
   'Hai bên đang trao đổi. Admin có thể can thiệp sớm; cần kiểm tra nếu quá 48 giờ.','/admin?tab=sellers',d.created_at);
 end loop;
 for e in select * from public.payment_events where outcome='needs_review' loop
  perform public.notify_active_admins('payment-review:'||md5(e.transaction_id),'Thanh toán cần đối soát',
   e.amount||' ₫ chưa được tự động đối soát. Kiểm tra trước khi ghi có.','/admin?tab=payments',e.created_at);
 end loop;
end $$;
commit;
-- KEYNEST STEP 054_admin_event_notifications END

-- KEYNEST STEP 055_catalog_live_version BEGIN
begin;

-- Return a small fingerprint instead of streaming unchanged descriptions and
-- variants back to the VPS every few seconds. No writes or global lock row.
-- Hash only the tables/columns used by the public catalog, never inventory keys.
create function public.catalog_live_version() returns text
language sql stable security definer set search_path='' as $$
 with visible as materialized (select * from public.products where active),
 parts as (
  select 'p' as kind,p.id::text as id,md5(to_jsonb(p)::text) as hash from visible p
  union all
  select 'v',v.id::text,md5(to_jsonb(v)::text) from public.variants v
   join visible p on p.id=v.product_id where v.active
  union all
  select 'r',s.product_id::text,md5(to_jsonb(s)::text) from public.product_review_stats s
   join visible p on p.id=s.product_id
  union all
  select 's',s.id::text,md5(jsonb_build_array(s.id,s.name,s.seller_name)::text)
   from public.profiles s where exists(select 1 from visible p where p.seller_id=s.id)
 )
 select md5(coalesce(string_agg(kind||id||hash,'' order by kind,id),'')) from parts
$$;
revoke all on function public.catalog_live_version() from public,anon,authenticated;
grant execute on function public.catalog_live_version() to service_role;

commit;
-- KEYNEST STEP 055_catalog_live_version END

-- KEYNEST STEP 056_tingee_poll_budget BEGIN
begin;

alter table public.payment_routes add column poll_failures integer not null default 0 check(poll_failures>=0);

-- Keep the lease in database time and return only reconciliation inputs, never
-- the base64 QR image. A claim token prevents an old worker rescheduling a newer job.
create or replace function public.claim_tingee_polls() returns setof jsonb
language plpgsql security definer set search_path='' as $$
declare r public.payment_routes; p public.payments;
begin
 for r in select * from public.payment_routes where provider='tingee' and state='ready' and not remote_closed
  and next_poll_at<=now() and (lease_until is null or lease_until<=now())
  order by next_poll_at,payment_id for update skip locked limit 20 loop
  update public.payment_routes set next_poll_at=now()+interval '3 minutes',
   lease_until=now()+interval '3 minutes',claim_token=pg_catalog.gen_random_uuid()
   where payment_id=r.payment_id returning * into r;
  select * into p from public.payments where id=r.payment_id;
  return next jsonb_build_object(
   'payment_id',r.payment_id,'claim_token',r.claim_token,'polled_at',now(),
   'qr_kind',r.qr_kind,'bill_id',r.bill_id,'qr_account',r.qr_account,
   'bank_bin',r.bank_bin,'account',r.account,'va_account',r.va_account,
   'last_error',r.last_error,'poll_failures',r.poll_failures,
   'payment',jsonb_build_object('id',p.id,'code',p.code,'amount',p.amount,
    'status',p.status,'created_at',p.created_at,'expires_at',p.expires_at));
 end loop;
end $$;

-- One acknowledgement replaces status/error PATCH + a second schedule PATCH.
-- The VPS supplies no absolute timestamp. Successful pending dynamic bills keep
-- a 5s cadence; failed checks back off and never change the pinned provider.
create function public.finish_tingee_poll(p_id uuid,p_claim uuid,p_error text default null,
 p_closed boolean default false,p_failed boolean default false) returns boolean
language plpgsql security definer set search_path='' as $$
declare r public.payment_routes; p public.payments; failures integer; delay_seconds integer; active boolean;
begin
 if char_length(p_error)>120 then raise exception 'Invalid poll diagnostic'; end if;
 select * into p from public.payments where id=p_id;
 select * into r from public.payment_routes where payment_id=p_id and provider='tingee'
  and state='ready' and claim_token=p_claim for update;
 if not found or p.id is null then return false; end if;
 active:=p.status='pending' and p.expires_at>clock_timestamp();
 failures:=case when p_failed then least(r.poll_failures+1,10) else 0 end;
 delay_seconds:=case when r.qr_kind='static' and not active then 600
  when r.qr_kind='static' then 30 when not active then 30 else 5 end;
 if p_failed then
  delay_seconds:=greatest(delay_seconds,case when active then
   least(300,15*power(2,least(failures-1,5)))::integer
   else least(3600,60*power(2,least(failures-1,6)))::integer end);
 end if;
 update public.payment_routes set next_poll_at=clock_timestamp()+make_interval(secs=>delay_seconds),
  remote_closed=remote_closed or (coalesce(p_closed,false) and not coalesce(p_failed,false)),
  last_error=p_error,poll_failures=failures,claim_token=null,lease_until=null
  where payment_id=p_id;
 return true;
end $$;
revoke all on function public.claim_tingee_polls(),public.finish_tingee_poll(uuid,uuid,text,boolean,boolean) from public,anon,authenticated;
grant execute on function public.claim_tingee_polls(),public.finish_tingee_poll(uuid,uuid,text,boolean,boolean) to service_role;

commit;
-- KEYNEST STEP 056_tingee_poll_budget END

-- KEYNEST STEP 057_seller_name_approval BEGIN
begin;

create table public.seller_name_requests (
 id uuid primary key default gen_random_uuid(),
 user_id uuid not null references public.profiles(id) on delete cascade,
 current_name text not null,
 requested_name text not null check(char_length(requested_name) between 2 and 80 and requested_name=btrim(requested_name)),
 status text not null default 'pending' check(status in ('pending','approved','rejected')),
 reason text not null default '' check(char_length(reason)<=1000),
 created_at timestamptz not null default now(),
 resolved_at timestamptz,
 resolved_by uuid references public.profiles(id),
 check((status='pending' and resolved_at is null and resolved_by is null)
    or (status<>'pending' and resolved_at is not null and resolved_by is not null)),
 check(status<>'rejected' or char_length(btrim(reason))>=3)
);
create unique index seller_name_one_pending on public.seller_name_requests(user_id) where status='pending';
create index seller_name_history on public.seller_name_requests(user_id,created_at desc,id);
alter table public.seller_name_requests enable row level security;
revoke all on public.seller_name_requests from public,anon,authenticated;
grant all on public.seller_name_requests to service_role;

-- Name changes from onboarding, profile updates or older API versions must also
-- pass approval. Only the matching, resolved request authorizes this transition.
create function public.guard_seller_name_change() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if new.seller_name is not distinct from old.seller_name or coalesce(old.seller_name,'')='' then return new; end if;
 if not exists(select 1 from public.seller_name_requests r join public.profiles a on a.id=r.resolved_by
   where r.id::text=current_setting('keynest.seller_name_request',true) and r.user_id=old.id
   and r.status='approved' and r.current_name=old.seller_name and r.requested_name=new.seller_name and a.role='admin'
   and not exists(select 1 from public.account_controls c where c.user_id=a.id and c.suspended)) then
  raise exception 'Đổi tên gian hàng cần được admin duyệt';
 end if;
 return new;
end $$;
create trigger seller_name_approval_guard before update of seller_name on public.profiles
 for each row execute function public.guard_seller_name_change();

create function public.request_seller_name(p_actor uuid,p_name text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare u public.profiles; r public.seller_name_requests;
begin
 perform public.require_seller(p_actor);
 select * into u from public.profiles where id=p_actor for update;
 if exists(select 1 from public.account_controls c where c.user_id=p_actor and c.suspended) then raise exception 'Tài khoản đang bị khóa'; end if;
 if p_name is null or char_length(btrim(p_name)) not between 2 and 80 then raise exception 'Tên gian hàng cần từ 2 đến 80 ký tự'; end if;
 p_name:=btrim(p_name);
 select * into r from public.seller_name_requests where user_id=p_actor and status='pending';
 if found then
  if r.requested_name=p_name then return to_jsonb(r); end if;
  raise exception 'Bạn đã có yêu cầu đổi tên đang chờ duyệt';
 end if;
 if p_name=coalesce(nullif(u.seller_name,''),u.name) then raise exception 'Tên mới trùng với tên đang hiển thị'; end if;
 insert into public.seller_name_requests(user_id,current_name,requested_name)
 values(p_actor,coalesce(nullif(u.seller_name,''),u.name),p_name) returning * into r;
 perform public.notify_active_admins('seller-name:'||r.id,'Yêu cầu đổi tên gian hàng',
   r.current_name||' → '||r.requested_name,'/admin?tab=sellers',r.created_at);
 insert into public.audit_logs(user_id,action,target) values(p_actor,'seller_name_requested',r.id::text);
 return to_jsonb(r);
end $$;

create function public.review_seller_name(p_actor uuid,p_request uuid,p_status text,p_reason text default '') returns jsonb
language plpgsql security definer set search_path='' as $$
declare r public.seller_name_requests; u public.profiles; target uuid;
begin
 perform 1 from public.profiles where id=p_actor and role='admin' for update;
 if not found or exists(select 1 from public.account_controls c where c.user_id=p_actor and c.suspended) then raise exception 'Cần quyền quản trị'; end if;
 if p_status is null or p_status not in('approved','rejected') or p_reason is null or char_length(p_reason)>1000
   or (p_status='rejected' and char_length(btrim(p_reason))<3) then raise exception 'Kết quả hoặc lý do xét duyệt không hợp lệ'; end if;
 select user_id into target from public.seller_name_requests where id=p_request;
 -- Same lock order as submission: seller profile before request.
 select * into u from public.profiles where id=target for update;
 select * into r from public.seller_name_requests where id=p_request for update;
 if not found or r.status<>'pending' then raise exception 'Yêu cầu đã được xử lý hoặc không tồn tại'; end if;
 if p_status='approved' then
  perform public.require_seller(target);
  if exists(select 1 from public.account_controls c where c.user_id=target and c.suspended) then raise exception 'Tài khoản người bán đang bị khóa'; end if;
  if coalesce(nullif(u.seller_name,''),u.name)<>r.current_name then raise exception 'Tên hiện tại đã thay đổi. Không thể duyệt yêu cầu cũ'; end if;
 end if;
 update public.seller_name_requests set status=p_status,reason=btrim(p_reason),resolved_at=now(),resolved_by=p_actor where id=p_request returning * into r;
 if p_status='approved' then
  perform set_config('keynest.seller_name_request',r.id::text,true);
  update public.profiles set seller_name=r.requested_name where id=target;
  perform set_config('keynest.seller_name_request','',true);
 end if;
 insert into public.notifications(id,user_id,title,body,href) values('seller-name:'||r.id,target,
   case when p_status='approved' then 'Tên gian hàng đã được duyệt' else 'Yêu cầu đổi tên chưa được duyệt' end,
   case when p_status='approved' then 'Tên mới: '||r.requested_name else r.reason end,'/seller?tab=profile');
 insert into public.audit_logs(user_id,action,target) values(p_actor,'seller_name_'||p_status,r.id::text);
 return to_jsonb(r);
end $$;
revoke all on function public.guard_seller_name_change(),public.request_seller_name(uuid,text),public.review_seller_name(uuid,uuid,text,text) from public,anon,authenticated;
grant execute on function public.request_seller_name(uuid,text),public.review_seller_name(uuid,uuid,text,text) to service_role;
notify pgrst,'reload schema';
commit;
-- KEYNEST STEP 057_seller_name_approval END

-- KEYNEST STEP 058_login_protection BEGIN
begin;
create table public.login_attempts (
 email_hash text primary key check(email_hash ~ '^[a-f0-9]{64}$'),
 failures integer not null default 0 check(failures between 0 and 5),
 window_started_at timestamptz not null default now(),
 otp_required boolean not null default false,
 otp_blocked_until timestamptz,
 otp_strikes integer not null default 0,
 otp_last_abuse timestamptz,
 otp_window timestamptz,
 otp_sends integer not null default 0,
 otp_checks integer not null default 0,
 attempt_id uuid,
 lease_until timestamptz
);
create index login_attempts_expiry on public.login_attempts(window_started_at);
alter table public.login_attempts enable row level security;
revoke all on public.login_attempts from public,anon,authenticated;
grant all on public.login_attempts to service_role;

-- Reserve before contacting Auth: concurrent requests cannot race past the limit.
create function public.begin_login_attempt(p_email_hash text,p_attempt uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare r public.login_attempts;
begin
 if p_email_hash is null or p_email_hash !~ '^[a-f0-9]{64}$' or p_attempt is null then raise exception 'Invalid login attempt'; end if;
 delete from public.login_attempts where not otp_required and window_started_at < now()-interval '1 day' and coalesce(lease_until,now())<=now();
 insert into public.login_attempts(email_hash) values(p_email_hash) on conflict do nothing;
 select * into r from public.login_attempts where email_hash=p_email_hash for update;
 if r.otp_required then return jsonb_build_object('otp_required',true); end if;
 if r.lease_until>now() then return jsonb_build_object('busy',true,'retry_after',2); end if;
 if r.window_started_at<=now()-interval '15 minutes' then
  update public.login_attempts set failures=0,window_started_at=now() where email_hash=p_email_hash;
 end if;
 update public.login_attempts set attempt_id=p_attempt,lease_until=now()+interval '30 seconds' where email_hash=p_email_hash;
 return jsonb_build_object('attempt_id',p_attempt);
end $$;

create function public.finish_login_attempt(p_email_hash text,p_attempt uuid,p_outcome text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare r public.login_attempts;
begin
 if p_outcome is null or p_outcome not in ('success','failure','error') then raise exception 'Invalid login outcome'; end if;
 select * into r from public.login_attempts where email_hash=p_email_hash for update;
 if not found or r.attempt_id is distinct from p_attempt or r.lease_until<=now() then return null; end if;
 if p_outcome='success' then delete from public.login_attempts where email_hash=p_email_hash; return '{}'::jsonb; end if;
 update public.login_attempts set failures=least(5,failures+case when p_outcome='failure' then 1 else 0 end),
  otp_required=otp_required or (p_outcome='failure' and failures>=4),
  attempt_id=null,lease_until=null where email_hash=p_email_hash returning * into r;
 return jsonb_build_object('otp_required',r.otp_required);
end $$;

create function public.login_protection_state(p_email_hash text) returns jsonb
language sql security definer set search_path='' as $$
 select coalesce((select jsonb_build_object('otp_required',otp_required) from public.login_attempts where email_hash=p_email_hash),'{}'::jsonb);
$$;

-- Count across challenges, browsers and IPs. Requests during a ban do not extend
-- it. Each later abuse incident doubles 30 minutes, capped at 365 days.
create function public.login_otp_budget(p_email_hash text,p_action text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare r public.login_attempts; seconds integer; incident boolean:=false;
begin
 if p_action is null or p_action not in ('send','verify','failure') then raise exception 'Invalid OTP action'; end if;
 select * into r from public.login_attempts where email_hash=p_email_hash for update;
 if not found or not r.otp_required then return jsonb_build_object('not_required',true); end if;
 if r.otp_blocked_until>now() then return jsonb_build_object('locked',true,'retry_after',ceil(extract(epoch from r.otp_blocked_until-now()))::int); end if;
 if r.otp_blocked_until is not null or r.otp_window is null or r.otp_window<=now()-interval '15 minutes' then
  r.otp_window:=now(); r.otp_sends:=0; r.otp_checks:=0; r.otp_blocked_until:=null;
 end if;
 if p_action='send' then r.otp_sends:=r.otp_sends+1; incident:=r.otp_sends>=5;
 elsif p_action='verify' then r.otp_checks:=r.otp_checks+1; incident:=r.otp_checks>5;
 else incident:=r.otp_checks>=5; end if;
 if incident then
  r.otp_strikes:=least(16,r.otp_strikes+1);
  seconds:=least(31536000,1800*power(2,r.otp_strikes-1))::integer;
  r.otp_blocked_until:=now()+make_interval(secs=>seconds); r.otp_last_abuse:=now();
 end if;
 update public.login_attempts set otp_sends=r.otp_sends,otp_checks=r.otp_checks,otp_window=r.otp_window,
  otp_blocked_until=r.otp_blocked_until,otp_strikes=r.otp_strikes,otp_last_abuse=r.otp_last_abuse where email_hash=p_email_hash;
 return jsonb_build_object('locked',incident,'retry_after',coalesce(seconds,0));
end $$;

create function public.unlock_login_protection(p_actor uuid,p_user uuid,p_email_hash text) returns void
language plpgsql security definer set search_path='' as $$
begin
 perform 1 from public.profiles where id=p_actor and role='admin' for update;
 if not found or exists(select 1 from public.account_controls where user_id=p_actor and suspended) then raise exception 'Cần quyền quản trị'; end if;
 perform 1 from public.profiles where id=p_user for update;
 if not found or p_email_hash is null or p_email_hash !~ '^[a-f0-9]{64}$' then raise exception 'Invalid account'; end if;
 delete from public.login_attempts where email_hash=p_email_hash;
 insert into public.audit_logs(user_id,action,target) values(p_actor,'login_protection_unlocked',p_user::text);
end $$;

alter table public.password_recovery_links add column otp_attempts integer not null default 0 check(otp_attempts between 0 and 5),
 add column otp_generation uuid;
create function public.claim_recovery_otp_attempt(p_email_hash text,p_recovery_id uuid) returns boolean
language plpgsql security definer set search_path='' as $$
begin
 update public.password_recovery_links set otp_attempts=case when otp_generation=p_recovery_id then otp_attempts+1 else 1 end,
  otp_generation=p_recovery_id where email_hash=p_email_hash and recovery_id=p_recovery_id
  and consumed_at is null and expires_at>now() and (otp_generation is distinct from p_recovery_id or otp_attempts<5);
 return found;
end $$;

-- Only an actual password update clears the gate, not requesting/verifying OTP.
create function public.clear_login_attempts_after_password() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if new.encrypted_password is distinct from old.encrypted_password then
  delete from public.login_attempts a using public.password_recovery_tickets t where t.user_id=new.id and t.email_hash=a.email_hash;
 end if;
 return new;
end $$;
create trigger password_login_protection_reset after update of encrypted_password on auth.users
 for each row execute function public.clear_login_attempts_after_password();
revoke all on function public.begin_login_attempt(text,uuid),public.finish_login_attempt(text,uuid,text),
 public.claim_recovery_otp_attempt(text,uuid),public.clear_login_attempts_after_password(),
 public.login_otp_budget(text,text),public.login_protection_state(text),public.unlock_login_protection(uuid,uuid,text) from public,anon,authenticated;
grant execute on function public.begin_login_attempt(text,uuid),public.finish_login_attempt(text,uuid,text),
 public.claim_recovery_otp_attempt(text,uuid),public.login_otp_budget(text,text),public.login_protection_state(text),public.unlock_login_protection(uuid,uuid,text) to service_role;
notify pgrst,'reload schema';
commit;
-- KEYNEST STEP 058_login_protection END

-- KEYNEST STEP 059_signup_email_policy BEGIN
begin;

create table public.signup_email_domains (
 domain text primary key check(char_length(domain) between 3 and 253 and domain=lower(domain)
   and domain ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$'),
 blocked boolean not null default true,
 source text not null default 'manual'
);
alter table public.signup_email_domains enable row level security;
revoke all on public.signup_email_domains from public,anon,authenticated;
grant all on public.signup_email_domains to service_role;

-- Public CC0 snapshot; source/revision also recorded in shared/disposable-email-domains.json.
-- Trim Windows CRLF remnants and surrounding whitespace when pasted into SQL editors.
insert into public.signup_email_domains(domain,source)
select btrim(domain,E' \t\r'),'disposable-email-domains:41ba78282d3e9a0b4f27d5d5f2c1d1d59ea82518'
from unnest(string_to_array($keynest_domains$0-mail.com
0-mailer.dynv6.net
000-webmail.myhome-server.de
000000000000000.theworkpc.com
000000000000000000.dynv6.net
000webmail.ddnss.de
000webmail.ddnss.org
000webmail.dyn-ip24.de
000webmail.dyn.ddnss.de
000webmail.dyn.home-webserver.de
000webmail.dyndns.ddnss.de
000webmail.dyndns1.de
000webmail.home-webserver.de
00jac.com
01022.hk
010530.xyz
01130.hk
020307.xyz
027168.com
045692.xyz
062e.com
0815.ru
0815.su
0845.ru
092088.xyz
0box.eu
0cd.cn
0clickemail.com
0cpub2.tech
0n0ff.net
0nelce.com
0rg.fr
0v.ro
0w.ro
0wnd.net
0wnd.org
0x207.info
1-8.biz
1-mintue-mail.ddnsgeek.com
1-second-mail.site
1-tm.com
10-minute-mail.com
1000acres.co.uk
1000rebates.stream
100likers.com
102.io.vn
103.ink
105kg.ru
10dk.email
10inbox.online
10mail.com
10mail.org
10mail.tk
10mail.xyz
10min.email
10minemail.com
10minmail.de
10minmail.org
10minut.com.pl
10minut.xyz
10minute.email
10minutemail.be
10minutemail.cf
10minutemail.co.uk
10minutemail.co.za
10minutemail.com
10minutemail.de
10minutemail.ga
10minutemail.gq
10minutemail.ml
10minutemail.net
10minutemail.nl
10minutemail.pro
10minutemail.us
10minutemailbox.com
10minutemails.in
10minutenemail.de
10minutenmail.xyz
10minutesmail.com
10minutesmail.fr
10minutmail.pl
10timer.com
10x9.com
1111111111111.dynv6.net
11163.com
11166666.xyz
114514279.xyz
115yu.cc.cd
123-m.com
12312312312.cfd
123312.cc.cd
1234211.xyz
123456789.life
123clone.com
123mails.org
12bclass.us
12friday.space
12hosting.net
12houremail.com
12minutemail.com
12minutemail.net
12storage.com
130723.xyz
13282298.xyz
1337.care
13512863687.store
140unichars.com
142code.me
147.cl
14club.org.uk
14n.co.uk
151668.xyz
15553.eu.cc
15555.eu.cc
15557.eu.cc
15963.fr.nf
15qm.com
164109038.xyz
16816889.xyz
179297.xyz
17tb.io.vn
1820mail.vip
189.email
18lover.com
18t5b.shop
191117636.cfd
191mariobet.com
199411.store
1bin.sbs
1blackmoon.com
1ce.us
1chuan.com
1clck2.com
1fsdfdsfsdf.tk
1mail.lt
1mail.ml
1nom.org
1pad.de
1pice.io.vn
1s.fr
1sec.site
1secmail.com
1secmail.net
1secmail.org
1secmail.space
1secmail.website
1st-forms.com
1sworld.com
1t-mail.com
1to1mail.org
1trick.net
1usemail.com
1webmail.info
1win.life
1xp.fr
1zhuan.com
2-b.icu
200192.indevs.in
20030310.com
2003066.xyz
2012-2016.ru
20253025.xyz
20260501.ccwu.cc
20260503.ccwu.cc
202608221.xyz
2048unblocked.com
20email.eu
20email.it
20mail.eu
20mail.in
20mail.it
20minutemail.com
20minutemail.it
20minutesmail.com
20mm.eu
2120001.net
216222.xyz
21mail.top
2200freefonts.com
22345377.xyz
2333.live
247airconrepair.xyz
247chats.com
247coolcare.xyz
247fixit.xyz
247hvacservice.xyz
247web.net
24faw.com
24hinbox.com
24hourmail.com
24hourmail.net
24mail.top
24x7fixit.xyz
24x7hvac.xyz
25kcreditveo3.io.vn
25kg2gveo3.io.vn
25kmans.io.vn
25kmembers.io.vn
25kseller.io.vn
25kselll.io.vn
25kveo.io.vn
25kveo3.io.vn
25kvideo.io.vn
25u.com
264341.xyz
269966.xyz
2932919455.dynv6.net
2anom.com
2chmail.net
2ether.net
2fdgdfgdfgdf.tk
2likemobile.site
2likemobile.tech
2likemobile.top
2likemobile.xyz
2mail.eu.cc
2odem.com
2prong.com
2wc.info
300book.info
30mail.ir
30minutemail.com
30wave.com
3202.com
32132.ccwu.cc
326645.indevs.in
326646.indevs.in
326646302.indevs.in
3333366.xyz
3435637.xyz
365boxmail.com
36duongtau.live
36ru.com
37xiao.com
38yz.help
39393.eu.cc
39393.me
3a88.dev
3bbb.cc.cd
3d-painting.com
3dkai.com
3fdn.com
3jf.cn
3l6.com
3littlemiracles.com
3mail.ga
3trtretgfrfe.tk
3xu.studio
4-n.us
401010.xyz
4057.com
415dacjder.qzz.io
418.dk
42o.org
42web.io
45kg2gveo3.io.vn
45kselller.io.vn
45kveo.io.vn
45kveo3.io.vn
48dz.com
48hr.email
497000.xyz
499713376.xyz
4bbb.cc.cd
4bus.io.vn
4gfdsgfdgfd.tk
4jcescis.icu
4k5.net
4mail.cf
4mail.ga
4nextmail.com
4nmv.ru
4pu.com
4save.net
4tb.host
4warding.com
4warding.net
4warding.org
50set.ru
51baidu.tech
51mail.shop
51www.us
521883.xyz
522885.xyz
52mails.com
55hosting.net
5ghgfhfghfgh.tk
5gramos.com
5ixmonth.xyz
5july.org
5mail.cf
5mail.ga
5minutemail.net
5oz.ru
5rrs7gyd.icu
5semail.com
5tb.in
5x25.com
5xu.vn
5y.loseyourip.com
5yaochu.top
5ymail.com
60minutemail.com
628868.xyz
636364.xyz
66-77.cc
662602718.xyz
668fmail.com
66b1it.eu.org
672643.net
675hosting.com
675hosting.net
675hosting.org
6789.io.vn
67899vip.com
681mail.com
689345.xyz
6974.click
69flix.site
6gdfg.zone.id
6hjgjhgkilkj.tk
6ip.us
6mail.cf
6mail.ga
6mail.ml
6n9.net
6paq.com
6somok.ru
6th.pp.ua
6url.com
6ys.tech
709183.freeddns.org
719182.accesscam.org
729406.xyz
7362354.xyz
75hosting.com
75hosting.net
75hosting.org
778891.icu
78.edu.kg
78.school
78511939.xyz
792792.xyz
794613.accesscam.org
7days-printing.com
7mail.ga
7mail.ml
7novels.com
7tags.com
7xusq8vbim5d47.icu
80665.com
80fight.cn
8127ep.com
816qs.com
83.io.vn
84kif0sx.icu
862808.xyz
875888.xyz
88cloud.cc
8d7kh.com
8mail.cf
8mail.ga
8mail.ml
911666.xyz
912684.abrdns.com
91tanhua.top
920325.xyz
931123.xyz
94587293.xyz
94an.com
950410.xyz
957jp.cc
971007.xyz
981027.xyz
98104.cn
9911000.xyz
992551.xyz
99cows.com
99experts.com
99mail.us
9mail.cf
9me.site
9mot.ru
9ox.net
9pyxis.my.id
9q.ro
a--i.top
a-bc.net
a-germandu.de
a45.in
a7996.com
aa5zy64.com
aaago.cyou
aabkmail.com
aachendate.de
aaconservation.org
aahzz.com
aakingcompany.shop
aakk.link
aakkmail.com
aaoo.me
aaqwe.ru
aaqwe.store
aard.org.uk
aasdarq.eu.cc
aasdasd.eu.cc
abacuswe.us
abaib.bond
abajb.bond
abakiss.com
abalb.bond
abamb.bond
abanb.bond
abapb.bond
abasb.bond
abatido.com
abaub.bond
abaxb.bond
abayb.bond
abazb.bond
abbellerfani.co.uk
abc179312.shop
abcmail.email
aberllefenni.co.uk
abevw.com
abilityaccesslegal.org
abilitywe.us
abo-free.fr.nf
aboodbab.com
abouse.space
abovewe.us
abowned.com
absolutewe.us
abundantwe.us
abusemail.de
abuser.eu
abusultann.com
abusultansmarty.co.uk
abusultanvip.com
abusultanvipo2.co.uk
abyis.com
abyssmail.com
ac-malin.fr.nf
ac20mail.in
academiccommunity.com
academywe.us
acaic.bond
acalbarsha.xyz
acanok.com
acc1s.com
acc1s.net
accare.xyz
accclone.com
acceleratewe.us
accentwe.us
acceptwe.us
accheckup.xyz
accis.net
acclaimwe.us
accora.io.vn
accordwe.us
accountscenter.support
accreditedwe.us
acdag.indevs.in
acdesk.xyz
acdoctors.xyz
acedby.com
acexpertsdxb.xyz
acg-news.com
acgdb.eu.org
acgn.click
acgnnews.com
acheroesdubai.xyz
acherouae.xyz
achievementwe.us
achievewe.us
acidservices.xyz
acmudon.xyz
acornwe.us
acprosdxb.xyz
acqq.dev
acreadingroom.co.uk
acrepairuae.xyz
acrossgracealley.com
acrylicwe.us
acservicesdxb.xyz
acservicesuae.xyz
acserviceuae.xyz
actarus.infos.st
activatewe.us
activitywe.us
actuneupuae.xyz
acucre.com
acuitywe.us
acumenwe.us
aczabeel.xyz
aczonedubai.xyz
aczonedxb.xyz
aczoneuae.xyz
ad-managment.run.place
adaid.bond
adaptivewe.us
adaptwe.us
adarsa.me
adawd.bond
add3000.pp.ua
addadsasd.icu
addictingtrailers.com
addmails.com
addrin.uk
addyourcustomdoaminhere.store
addyourdoaminhere.online
addyourdoaminhere.sbs
addyourdoaminhere.site
addyourdoaminhere.store
adeptwe.us
adfskj.com
adios.email
adiq.eu
aditus.info
admiralwe.us
adn3t.com
ado888.biz
adobeccepdm.com
adoniswe.us
ados.cc.cd
adpugh.org
adresse.infos.st
adroh.com
ads24h.top
adsd.org
adsensekorea.com
adsjii.xyz
adubiz.info
adult-work.info
adv-dep-eng.jo3.org
advantagewe.us
advantageyoungpeople.com
advantimo.com
adventurewe.us
adventwe.us
advertisehereon.tech
advisorwe.us
advitise.com
advocatewe.us
adwaterandstir.com
aeace.bond
aeale.bond
aeame.bond
aeape.bond
aeare.bond
aeaue.bond
aeaxe.bond
aebz.makeup
aecmedya.com
aeerso.space
aegde.com
aegia.net
aegiscorp.net
aegiswe.us
aelo.es
aeonpsi.com
aerionx25k.io.vn
aeronyx.cfd
aesel.me
aetheron.cfd
afalf.bond
afarek.com
afarf.bond
afeeyah.store
affecting.org
affiliate-nebenjob.info
affiliatedwe.us
affilikingz.de
affinitywe.us
affluentwe.us
affordablewe.us
afgpuk.co.uk
afia.pro
afrobacon.com
afronewz.com
afse-gh.top
aftercorporation.com
afterhourswe.us
afternea.sbs
afuyo.com
afw.fr.nf
ag77brc.ddnsfree.com
agabg.bond
agaexpress.com
agallagher.id
agedmail.com
agencysq.store
agendawe.us
agenpremium.store
agent.qq.com
agentloop.sbs
agger.ro
agilewe.us
agiuse.com
agmbowie.com
agorawe.us
agri4life.io.vn
agtx.net
agylzuv.top
ahavaexperience.com
aheadwe.us
ahem.email
ahk.jp
ahmadfamily.net
ahmadizhar.net
ahmedkhlef.com
ahvin.com
ai100999.com
ai666666.me
aiaccount.click
aiapes.publicvm.com
aibase.bond
aiclit.asia
aidesign.work.gd
aidesigner.2bd.net
aifmusic.top
aifreeuk.com
aifreeuk.info
aifreeuk.net
aifreeuk.store
aigcdog.com
aihubtools.space
aihuohua.online
aikunkun.com
ailicke.com
aineapi.com
aiphotoeditor.io
aiphotoenhancer.me
aiqseo.com
air2token.com
airconakoya.xyz
airconalquoz.xyz
airconcare.xyz
airconcitywalk.xyz
airconcleaningdubai.xyz
airconcompanyuae.xyz
airconcontractingdxb.xyz
airconcontractinguae.xyz
airconcontractors.xyz
airconcrew.xyz
airconcrewdubai.xyz
aircondcare.xyz
aircondcleaning.xyz
aircondeskdubai.xyz
aircondeskuae.xyz
aircondmedic.xyz
aircondtuneup.xyz
aircondworks.xyz
airconemaar.xyz
airconexpert.xyz
airconfestivalcity.xyz
airconfixdxb.xyz
airconinstallersuae.xyz
airconlabuae.xyz
airconmaintenancedubai.xyz
airconmaintenanceuae.xyz
airconmiddleeast.xyz
airconmudon.xyz
airconnadalsheba.xyz
airconprodubai.xyz
airconpros.xyz
airconprosuae.xyz
airconservicedxb.xyz
airconservicesuae.xyz
airconserviceuae.xyz
aircontechdxb.xyz
aircontechuae.xyz
airconzone.xyz
airconzonedxb.xyz
aircoolmedic.xyz
aircourriel.com
airhemp.com
airmailbox.website
airsworld.net
airychen.com
aisub.store
aisubpro.click
aisubstore.click
aisupply.click
aiuu.tech
aiworldx.com
aixel.site
aixnv.com
aizhongzhuan.cc
ajaxapp.net
ajinimoto.me
ak02fca.loseyourip.com
ak6lay.shop
akapost.com
akashv1.cfd
akbip.com
akerd.com
akfoin.us.ci
akgq701.com
akhl.autos
akirapowered.com
akjaey.space
akmail.in
akolay.tech
akugu.com
akunlama.com
akunlemah.biz.id
al-qaeda.us
al1ya.app
alarafoundation.com
albarshamaintenance.com
albill.com
albionwe.us
alchemywe.us
aleh.de
alfaceti.com
alfurjanmaintenance.com
alhsalumni.org
aliaswe.us
aliban.org
alienware13.com
aligamel.com
alightmotion.cloud
alightmotion.id
alightmotion.top
alightmotion.website
aligroup.uk
alilot.com
alin.cc.cd
alin.eu.cc
alina-schiesser.ch
alisaol.com
alisongamel.com
alisree.com
alivance.com
alivewe.us
alkhawaneejmaintenance.com
all-cats.ru
allaccesswe.us
allamericanwe.us
allaroundwe.us
alldayaccare.xyz
alldirectbuy.com
allegiancewe.us
allegrowe.us
allemojikeyboard.com
allez.io.vn
allfreemail.net
allgoodwe.us
alliancewe.us
allinaircond.xyz
allinamcmaintenance.xyz
allinhvactech.xyz
allinonewe.us
allofthem.net
alloutwe.us
allowed.org
alloywe.us
allprowe.us
allreview4u.com
allseasonswe.us
allstarwe.us
allthegoodnamesaretaken.org
allumhall.co.uk
allurewe.us
allwebemails.com
almatips.com
almiswelfare.org
almondwe.us
alosp.com
alph.wtf
alpha-web.net
alphaairconfix.xyz
alphaamcmaintenance.xyz
alphacooltech.xyz
alphafancoil.xyz
alphaomegawe.us
alphatronic25k.io.vn
alphax.fr.nf
alpinewe.us
alreval.com
altairwe.us
altitudewe.us
altmails.com
altrans.fr.nf
altuswe.us
aluimport.com
alvaxio.com
alves.fr.nf
alwayss.uno
ama-trade.de
ama-trans.de
amadeuswe.us
amail.club
amail.com
amail1.com
amail4.me
amazinggift.life
amazingly.online
amazon-aws.org
amberheadline.buzz
amberwe.us
ambiancewe.us
ambitiouswe.us
amccare.xyz
amccompanydubai.xyz
amccompanyuae.xyz
amccontractingdxb.xyz
amccrewdxb.xyz
amcexpertsuae.xyz
amcfixitdubai.xyz
amcfixuae.xyz
amcguysdxb.xyz
amchandymanuae.xyz
amchubdubai.xyz
amchubdxb.xyz
amcjlt.xyz
amclabuae.xyz
amcmaintdubai.xyz
amcmaintenancedxb.xyz
amcmaintenancemarina.xyz
amcmandxb.xyz
amcpointtower.xyz
amcservice.xyz
amcshielddubai.xyz
amcteam.xyz
amctilal.xyz
amcvictory.xyz
amcworkstower.xyz
amcworksvilla.xyz
ameady.com
ameeppoossaa.dedyn.io
amelabs.com
americanawe.us
americancivichub.com
americasbestwe.us
americaswe.us
amex409.monster
amicuswe.us
amilegit.com
aminating.com
aminavin.com
amiri.net
amiriindustries.com
amiyah.cloud
amiyiy.xyz
amplewe.us
amplifiedwe.us
amplifywe.us
ampsylike.com
anajak.app
anajak.sbs
anajakstore.site
analogwe.us
analysiswe.us
analyticalwe.us
analyticswe.us
analyticwe.us
anappfor.com
anappthat.com
anarac.com
anbinh.io.vn
andalanglobal.app
andreihusanu.ro
andrewclaude.eu
andrewclaude.fr
andrewclaude.org
andrewclaude.store
andrewcluh.top
andrewslife.tattoo
androl.cfd
andthen.us
angiiidayyy.click
anhiqojkaq1.abrdns.com
anhvip9999.com
anie.io.vn
animesos.com
aniross.com
anit.ro
ankiclub.space
ann.qzz.io
annd.us
annnekkk.com
ano-mail.net
ano2.co.uk
anogz.com
anon-mail.de
anonbox.net
anonmail.top
anonmails.de
anonmart.com
anonymail.dk
anonymbox.com
anonymized.org
anonymousness.com
anotherdomaincyka.tk
anquandx.com
ansibleemail.com
anthony-junkmail.com
anti.io.vn
antireg.com
antireg.ru
antispam.de
antispam.fr.nf
antispam24.de
antispammail.de
antttool.us
anversa.com.co
anvjobvnu.top
any.pink
anyalias.com
anypng.com
anytimecoolrepair.xyz
anytimerepairs.xyz
anywebmail.com
aobl.hair
aoeuhtns.com
aohl.io.vn
aokkad.com
aokkap.my.id
aokkas.com
aoyh.hair
ap535fu.ddnsfree.com
ape-tech.run.place
apedesigns.jo3.org
apedesigns.linkpc.net
apes-ai.linkpc.net
apex.io.vn
apexnovaser.com
apexone.top
apexrepair24x7.xyz
apexrepairs.xyz
apexthermo.xyz
apfelkorps.de
aphlog.com
apimi.icu
apkmd.com
apocaw.com
appbott.com
appc.se
appinventor.nl
appixie.com
apple.edu.pl
appmail.uk
appremiums.pro
apps.dj
appsdjheru.site
appzily.com
aprinastore.web.id
aprte.com
aqilakomputer.com
aqim.skin
aquaguide.ru
ar26710.cc.cd
arabianranchesmaintenance.com
arapgege.app
arapps.me
arcadein.com
arcadium.lat
arcentra.cfd
arcticairconrepair.xyz
arcticcoolair.xyz
arcticcoolcare.xyz
arcticfreon.xyz
ardsp.shop
arduino.hk
arenahiveai.com
ares.edu.pl
ares.io.vn
ariaz.jetzt
arkoo.site
armyspy.com
aron.us
arrabyte.com
arrb.autos
arroisijewellery.com
art-en-ligne.pro
art2mart.com
artegin.com
arthiq.life
artleoncommunications.com
artman-conception.com
artsdigi.store
artsdigital.store
arur01.tk
arurgitu.gq
arvato-community.de
arxxwalls.com
asajv2ray.site
asaption.com
asav.site
aschenbrandt.net
asciibinder.net
asd903102.online
asdascas.dpdns.org
asdasd.nl
asdasd.ru
asdasdasd.cfd
asdcxijkj.eu.cc
asedeeqaweds.dedyn.io
asgzs.top
ashgroveventures.net
ashleyandrew.com
ashnkarsh.life
ashtrack.lol
asia-hq.jo3.org
asiafootball.org.uk
asimarif.com
asistx.net
ask-mail.com
ask15da.party
asleepity.com
asorent.com
aspireviastudios.org
ass.pp.ua
assetactech.xyz
assetaircon.xyz
assetairconcare.xyz
assetaircond.xyz
assetaircool.xyz
assethvacrepair.xyz
assetmaintenance.xyz
assetscaredubai.xyz
assetsdesk.xyz
assurmail.net
astonut.tk
astroempires.info
asu.mx
asu.su
asurad.com
at.hm
at0mik.org
atelierdelune.shop
atkshop.shop
atkshopp.space
atlas4381.me
atlasimple.com
atlasstitch.cfd
atmemail.top
atnet.top
atnetcloud.space
atnextmail.com
atomauto.vn
atombomb.online
attnetwork.com
atxc.space
au1688x.us
aubady.com
augmentationtechnology.com
aumails.us
auralith.cfd
aureliandata.space
ausgefallen.info
auth2fa.com
auti.st
autofixmax.com
automisly.org
automizelymail.info
automizly.net
autommo.net
autorobotica.com
autosouvenir39.ru
autotwollow.com
autowb.com
autoxugiare.com
autre.fr.nf
autu11n.lol
available-home.com
avalentra.cfd
averdov.com
avia-tonic.fr
avifcove.me
avls.pt
avq69cb.loseyourip.com
avtolev.com
awa.pics
awatum.de
awdrt.org
awesome47.com
awesomesaucemail.org
awgarstone.com
awiki.org
awoiiwowma11001.indevs.in
aws-mail-2.dynv6.net
aws-mail-free-1017.dynv6.net
aws-mail-free-102.dynv6.net
aws-mail-free-1056.dynv6.net
aws-mail-free-1304.dynv6.net
aws-mail-free-1705.dynv6.net
aws-mail-free-1842.dynv6.net
aws-mail-free-1884.dynv6.net
aws-mail-free-2156.dynv6.net
aws-mail-free-2236.dynv6.net
aws-mail-free-2290.dynv6.net
aws-mail-free-2383.dynv6.net
aws-mail-free-2409.dynv6.net
aws-mail-free-2454.dynv6.net
aws-mail-free-2524.dynv6.net
aws-mail-free-2704.dynv6.net
aws-mail-free-2737.dynv6.net
aws-mail-free-2775.dynv6.net
aws-mail-free-2795.dynv6.net
aws-mail-free-2845.dynv6.net
aws-mail-free-2892.dynv6.net
aws-mail-free-2906.dynv6.net
aws-mail-free-2923.dynv6.net
aws-mail-free-3038.dynv6.net
aws-mail-free-3335.dynv6.net
aws-mail-free-3381.dynv6.net
aws-mail-free-3620.dynv6.net
aws-mail-free-3711.dynv6.net
aws-mail-free-3796.dynv6.net
aws-mail-free-385.dynv6.net
aws-mail-free-4014.dynv6.net
aws-mail-free-4017.dynv6.net
aws-mail-free-4131.dynv6.net
aws-mail-free-4206.dynv6.net
aws-mail-free-4257.dynv6.net
aws-mail-free-4289.dynv6.net
aws-mail-free-4531.dynv6.net
aws-mail-free-4550.dynv6.net
aws-mail-free-4573.dynv6.net
aws-mail-free-4711.dynv6.net
aws-mail-free-4726.dynv6.net
aws-mail-free-4761.dynv6.net
aws-mail-free-4816.dynv6.net
aws-mail-free-4885.dynv6.net
aws-mail-free-4920.dynv6.net
aws-mail-free-493.dynv6.net
aws-mail-free-4937.dynv6.net
aws-mail-free-5119.dynv6.net
aws-mail-free-518.dynv6.net
aws-mail-free-5241.dynv6.net
aws-mail-free-5380.dynv6.net
aws-mail-free-5392.dynv6.net
aws-mail-free-5537.dynv6.net
aws-mail-free-5670.dynv6.net
aws-mail-free-5781.dynv6.net
aws-mail-free-5786.dynv6.net
aws-mail-free-5969.dynv6.net
aws-mail-free-6032.dynv6.net
aws-mail-free-6033.dynv6.net
aws-mail-free-6080.dynv6.net
aws-mail-free-6120.dynv6.net
aws-mail-free-6253.dynv6.net
aws-mail-free-6255.dynv6.net
aws-mail-free-6306.dynv6.net
aws-mail-free-6398.dynv6.net
aws-mail-free-6552.dynv6.net
aws-mail-free-659.dynv6.net
aws-mail-free-6604.dynv6.net
aws-mail-free-6690.dynv6.net
aws-mail-free-6691.dynv6.net
aws-mail-free-6762.dynv6.net
aws-mail-free-6826.dynv6.net
aws-mail-free-7145.dynv6.net
aws-mail-free-7149.dynv6.net
aws-mail-free-7153.dynv6.net
aws-mail-free-7194.dynv6.net
aws-mail-free-7358.dynv6.net
aws-mail-free-7477.dynv6.net
aws-mail-free-764.dynv6.net
aws-mail-free-7654.dynv6.net
aws-mail-free-7838.dynv6.net
aws-mail-free-7849.dynv6.net
aws-mail-free-788.dynv6.net
aws-mail-free-7897.dynv6.net
aws-mail-free-8085.dynv6.net
aws-mail-free-8091.dynv6.net
aws-mail-free-8205.dynv6.net
aws-mail-free-8225.dynv6.net
aws-mail-free-8467.dynv6.net
aws-mail-free-8475.dynv6.net
aws-mail-free-8741.dynv6.net
aws-mail-free-9015.dynv6.net
aws-mail-free-916.dynv6.net
aws-mail-free-9161.dynv6.net
aws-mail-free-9283.dynv6.net
aws-mail-free-9409.dynv6.net
aws-mail-free-9533.dynv6.net
aws-mail-free-9596.dynv6.net
aws-mail-free-9697.dynv6.net
aws-mail-free-9703.dynv6.net
aws-mail-free-9789.dynv6.net
aws-mail.accesscam.org
aws-mailer.dynv6.net
awsoo.com
ax05.cn
axax.asia
axgrad.io
axin05.icu
axionintellex.shop
axiz.org
axon7zte.com
axrx.hair
axsup.net
ayag.cloud
ayakamail.cf
ayumas.store
az18nep.camdvr.org
azame.pw
azazazatashkent.tk
azcomputerworks.com
azeqsd.fr.nf
azly.autos
azmeil.tk
azulejoslowcost.es
azuretechtalk.net
azurien.cfd
azzancoffee.com
b0h748o.kozow.com
b1of96u.com
b1tvjn3.loseyourip.com
b20nn6.cn
b2bx.net
b2cmail.de
b3j72kr.theworkpc.com
b7s.ru
babyeat.food
babyfun.fun
back67283.eu.cc
back7654.eu.cc
backilnge.com
backyardorbit.me
backyr.com
bacteroidmail.com
badgerland.eu
badoop.com
badopsec.lol
badpotato.tk
baechecker.com
bahitarahero.store
bahitarastarha.store
bahlill.cfd
baicai1145.online
baicai1145.shop
baidoxe.com
baileybridge.org
baipiaodashen.cloud-ip.cc
baiyucraft.sbs
baizoto.shop
bakalos.dpdns.org
bakultelo.com
balaket.com
balawo.com
banana.linkpc.net
bananacomet.lol
bananaspace.shop
banancaocap.com
banclone.pro
bandtoo.com
bangban.uk
bangdieukhien.net
banhang14.com
banit.club
banit.me
bank-opros1.ru
bankinnepal.com
bankwen.com
banri.xyz
baolaowang.com
baqx.autos
bar-ton.store
bareed.ws
barnrestaurant.pro
barooko.com
barry.dpdns.org
barryogorman.com
bartdevos.be
baselogicroute.com
basepathgrid.com
baserda.net
bashyrcn.yachts
basketgrove.lol
basketrise.com
basscode.org
batdongsanhatinh.org
bathdf.co.uk
batiinsaat.net
bauwerke-online.com
baybabes.com
baybumutan.shop
bazaaboom.com
bb28.dev
bbbbyyzz.info
bbfz.makeup
bbhost.us
bbitf.com
bbitj.com
bbitq.com
bbmail.store
bbmailku.com
bboys.fr.nf
bbroot.com
bbwg.one
bbxb.fashion
bbyb.fashion
bcaoo.com
bcast.ws
bcb.ro
bccto.me
bcm.edu.pl
bcmail.pro
bcnet.store
bcnetlite.xyz
bcooq.com
bcough.com
bda.io.vn
bdbdw.cyou
bdgstr.com
bdm.ovh
bdmuzic.pw
bdo.io.vn
bdq8.pw
bdshar.com
beaconmessenger.com
bearsarefuzzy.com
beastmail.space
beatbok.online
beautifulblessingsbeyondborders.org
bebed.cyou
bebel.cyou
beben.cyou
bebez.cyou
beddly.com
beefmilk.com
beelsil.com
beganment.com
begemail.com
begfax1.loseyourip.com
behatifoundation.org
bekasi.me
belamail.org
belfieldcorp.net
belgianairways.com
belicapcut.app
belljonestax.com
beluckygame.com
benipaula.org
benphim.com
benphim.net
benshelf.com
bepureme.com
beribase.ru
beribaza.ru
berirabotay.ru
berkahfb.com
berkahjayashope.com
berwie.com
bespokehaircare.co.uk
best-hosting.biz
best-john-boats.com
best-temp-mail.com
best-vpn.xyz
bestacmaintenance.xyz
bestchoiceusedcar.com
besthvacpro.xyz
bestlistbase.com
bestoption25.club
bestparadize.com
bestsoundeffects.com
besttempmail.com
bestwashae.xyz
beta.edu.pl
betacinder.com
betatensor.com
betr.co
betshubs.com
betteryoutime.com
bevelswaygimbal.lol
beyondreasonabledoubt.co.uk
bflcafe.com
bgtmail.com
bgx.ro
bgyiacczy.top
bhana.xyz
bhap.me
bheps.com
bhuxp.org
bidourlnks.com
big1.us
bigmail.lol
bigprofessor.so
bigstring.com
bigwhoop.co.za
bij.pl
bilingva-ca.info
bilingva-ca.store
bin-ich.com
binafex.com
binancepools.cloud
binbx.net
binech.com
binich.com
binka.me
binkmail.com
binnary.com
binsh.kro.kr
bio-muesli.info
bio-muesli.net
biojuris.com
bione.co
bipochub.com
birdharbor.me
birh.hair
birminghamlife.org.uk
bishwanathuk.cc
bitmah.com
bitmens.com
bitproy.com
bitrealm.in
bittnex.com
bitwhites.top
bitymails.us
biubiuwholeworld.cn
biweia615.icu
biyug.com
biz.st
bizimalem-support.de
bizisstance.com
bj41.help
bjorwi.rest
bjvc.top
blackgoldagency.ru
blackmarket.to
bladesmail.net
blakeagency.buzz
blenched.com
blendlog.com
blenro.com
bletilla.cc
bletsoetownclosecharity.bio
blinklaunch.click
blip.ch
blip.ovh
blnkt.net
blobapps.com
block-this-for-gambling.cloud-ip.cc
block521.com
blockare.site
blog3.cc.cd
blogger.nyc.mn
blogmyway.org
blogos.net
blogspam.ro
blogtricks.de
blondemorkin.com
blondmail.com
blpz.hair
bltiwd.com
blueacmaintenance.xyz
blueaircond.xyz
bluecooling.xyz
bluedumpling.info
bluefizzclub.me
bluegrassluck.com
bluehourclub.cyou
bluewaters1.com
bluewaters2.com
bluewerks.com
blushthicket.beauty
bmoar.com
bncinema.com
bnote.com
bnrlner.shop
bnyhr.us
boatmail.us
bobgf.ru
bobgf.store
bobmail.info
bobmurchison.com
bocas.tech
boerakemail.com
bofthew.com
bogchi.com
bokgumail.kr
bokkor1.cyou
bomnet.net
bondmeadow.bond
bonobo.email
bonuscable.com
boofx.com
bookgame.org
bookthemmore.com
boom.publicvm.com
boom114.ccwu.cc
boommail.online
boostme.es
bootssl.com
bootybay.de
boranora.com
bored.lol
borged.com
borged.net
borged.org
bosakun.com
bosakun.info
bosakun.online
boscharena.dev
boshi-gdh.club
bot.cd
bot.nu
botasky.eu.cc
botgetlink.com
botgetlink.net
botnet.my.id
boukshilf.com
boulkfout.lol
boun.cr
bouncr.com
bowlfuel.com
box-mail.ru
box-mail.store
boxem.ru
boxem.store
boxfi.uk
boxformail.in
boximail.com
boxlet.ru
boxlet.store
boxmach.com
boxmail.lol
boxmail1.com
boxomail.live
boxtemp.com.br
boyaga.com
bpotogo.com
bptfp.net
bradingtowntrust.co.uk
brand-app.biz
brandallday.net
brashbeat.online
brassblink.lol
brassdovetail.lol
brassrill.lol
brasx.org
brazbuzii.online
breaite.com
breakthru.com
breezeamcfix.xyz
breezehvacmaintenance.xyz
breezybundle.shop
brefmail.com
brennendesreich.de
brevionix.cfd
brevitron.cfd
brewlyric.me
bridgetonmainstreet.org
briefalpha.org
briggsmarcus.com
brightaircontech.xyz
brightaircool.xyz
brightamctech.xyz
brightbasketry.shop
brightcoupon.bond
brightfuturescharity.org.uk
brightpeaklet.top
bristolstatehousefoundation.org
brivian.link
broadbandninja.com
brodipek.xyz
brokenion.com
brothershaircut.com
brownjasen.ccwu.cc
browzensew.ca
browzensew.com
browzensew.icu
browzensew.info
browzensw.com
browzensw.info
browzensw.net
browzensw.store
bsfh.beer
bskyx.fun
bsnow.net
bspamfree.org
bspooky.com
bst-72.com
btb-notes.com
btc.email
btcmail.pw
btcmod.com
btizet.pl
btsblock.com
btthyto.org
buccalmassage.ru
budaya-tionghoa.com
budayationghoa.com
buddyfly.top
budgetac.xyz
budgetcoolcare.xyz
budgetfreon.xyz
buffemail.com
bugfoo.com
bugmenever.com
bugmenot.com
buhf95r.ddnsfree.com
buildingamcdubai.xyz
buildingmaintdubai.xyz
buildingrepair.xyz
buildingsmaint.xyz
buildingstechdubai.xyz
bukanimers.com
bukatv8.com
bukhariansiddur.com
bulapolo.site
bullbaby.com
bulrushpress.com
bultoc.com
bum.net
bumail.site
bumpymail.com
bunchofidiots.com
bund.us
bundes-li.ga
bunmail.one
bunnyhub.space
bunsenhoneydew.com
burangir.com
burnermail.bond
burnermail.cyou
burnthespam.info
burry.eu.org
burstmail.info
busd-mmjd3.wiki
business-degree.live
businessbackend.com
businesssuccessislifesuccess.com
buspad.org
bussaco.com
bussinesa.app
bussitussi.com
busyaz.tech
butteiumien.io.vn
buy-blog.com
buyaitools.site
buyapp.foo
buymoreplays.com
buyordie.info
buyreview.us
buyusdomain.com
buyusedlibrarybooks.org
buzzcluby.com
buzzcut.ws
bwingmedia.com
bwm.de5.net
bwmyga.com
bx52ff4a.shop
byagu.com
byconf.com
byebyemail.com
byespm.com
byiepsxqu.top
byjkprh.top
byom.de
bytedigi.com
bytonf.com
bznrehk.giize.com
bzpc.makeup
bzvrxf8.ooguy.com
c-eric.fr.nf
c-newstv.ru
c-pkk.icu
c-tta.top
c14.mobi
c1ph3r.xyz
c28.mobi
c4.fr
c4pro.uk
c51vsgq.com
caainpt.com
cabiste.fr.nf
cachedot.net
cade.org.uk
cafesui.com
caftee.com
caigq.qzz.io
calderstone.net
caldrexa.cfd
calendro.fr.nf
california.edu.pl
californiafitnessdeals.com
calima.asso.st
calirona.com
calmdoorway.homes
calmriver.info
calvarystreetisa.org
cam4you.cc
cameltok.com
camera47.net
cameraity.com
camping-grill.info
cancer-treatment.xyz
candassociates.com
candymail.de
cane.pw
canfga.org
cangcud.com
cangcutku.pro
cankaohe.com
cantozil.com
canvaspace.shop
canvect.com
canyontitan.fun
caowo.online
capct.id
capcud.shop
capcut.digital
capcut.sbs
capcut.space
capcut02.shop
capcutku.app
capcutku.io
capcutmeflo.shop
capcutmm.shop
capcutpro.click
capcutpro.dev
capcvt.es
capitalistdilemma.com
caprasolver.xyz
caps7.com
captainacmaintenance.xyz
captus.cyou
capy.gay
caqcut.top
car101.pro
carbtc.net
care-breath.com
caregradeguard.com
careporto.xyz
caresportshub.xyz
carpin.org
cars2.club
carsencyclopedia.com
cartelera.org
caseedu.tk
cashflow35.co
cashflow35.com
casterview.xyz
casualdx.com
catchmail.io
catfie.app
catgroup.uk
catsredeem.com
catterickgarrisonfootballcentre.uk
cauterize.top
cavi.mx
caychayyy.shop
caye.org.uk
cazlg.com
cbair.com
cbasosbr.top
cbdol.mx
cbes.net
cboc.hair
cbsbada.com
cbty.ru
cbty.store
cbvl.co.uk
cc17.name.ng
cc18.name.ng
cc3.name.ng
cc6.name.ng
cc8c1bd6.abrdns.com
ccategoryk.com
ccimran.buzz
cckuy.com
ccm8klz.camdvr.org
ccmail.uk
ccqu.top
ccsuncare.com
cctc.fashion
cctoolz.com
ccwc.fashion
ccxiao.cn
cczc.fashion
cdfaq.com
cdlpvt3.mywire.org
cdnmia.com
cdnripple.com
cdpa.cc
cdxugmy.top
cecizie.web.id
cedarledger.bond
cedarwhisper.homes
ceed.se
cek.pm
cellurl.com
cengrop.com
centermail.com
centermail.net
ceramicdrift.me
certexx.fr.nf
certificenter.com
certve.com
cetpass.com
cfo2go.ro
cg0gcab.mywire.org
cggup.com
ch.ma
chacuo.net
chahcyrans.com
chaichuang.com
chaineor.com
chalupaurybnicku.cz
chamconnho.com
chammy.info
chanceforfuture.org
chansd.com
chantellegribbon.com
chaocosen.com
chapsmail.com
charityrcao.org.uk
charl.us
chasefreedomactivate.com
chatclaude.top
chatgptmail.shop
chatgptuk.pp.ua
chatgtporg.eu.cc
chatich.com
chatworkstation.com
chaublog.com
chauhuy.click
chauhuy.io.vn
chauhuy.online
chauhuy.site
chautuyen.click
chautuyen.io.vn
chautuyen.online
cheaphub.net
cheapmori.store
cheatmail.de
chefalicious.com
chelsworth.net
cheminsdevie.ink
chenbot.email
chenbufan.top
chessgameland.com
chessgamingworld.com
chessmeadow.me
chestcloudx.com
chewydonut.com
chibakenma.ml
chickenkiller.com
chiefacfix.xyz
chiefactech.xyz
chiefaircon.xyz
chiefaircontech.xyz
chiefamc.xyz
chiefcoolair.xyz
chieffacility.xyz
chiefhvacfix.xyz
chielo.com
chieninsta.shop
childrenth.com
childsavetrust.org
chilkat.com
chillart.org
chillerdesk.xyz
chillerhelp.xyz
chilloliandfii.space
chimefork.lol
chinamkm.com
chingchongme.site
chithinh.com
chitthi.in
choco.la
chogmail.com
choicemail1.com
choichay.com
choigi.com
chomolokko.shop
choner.cn
choner.shop
chong-mail.com
chong-mail.net
chong-mail.org
chongqilai.cc
chophim.com
chosenx.com
chotgo.com
chromentis.cfd
chsi.christmas
chuan.info
chucklequartz.lol
chumpstakingdumps.com
chundage.help
chupanhcuoidep.com
churchestate.org.uk
churchhousemanaton.co.uk
churchinsouthampton.org.uk
chuwel.com
cigar-auctions.com
cihai.eu.cc
cihaifhqo.eu.cc
cihuy.net
cimario.com
cipcup.site
citmo.net
citruscarton.shop
cityacmaintenance.xyz
citychiller.xyz
cityfixit.xyz
cityfreon.xyz
cityhumdaily.buzz
cityonfoot.me
civicseedling.sbs
civikli.com
civx.org
cj4fj2a.camdvr.org
cjdeyuiw.eu.cc
cjgq.skin
ckaazaza.tk
cketrust.org
ckiso.com
ckvn.edu.vn
cl-cl.org
cl0ne.net
claimab.com
clandest.in
clashybomby.xyz
classesmail.com
classio.click
claudd.com
claverfield.org
clayhallventures.net
cleanacrepair.xyz
cleanersdubaiuae.xyz
cleanersemirates.xyz
cleanerspalmjumeirah.xyz
cleaninbox.dynv6.net
cleaningdubaicreek.xyz
cleaningfestivalcity.xyz
cleaningpalm.xyz
clearaircontech.xyz
clearbeam.pro
clearchiller.xyz
clearclimate.xyz
clearcoolchiller.xyz
clearcoolhvactech.xyz
clearhabitpath.com
clearwatermail.info
cleveracservice.xyz
cleverhvacservice.xyz
cleverrepairs.xyz
clfapqg.theworkpc.com
click-email.com
clickcore99.click
clickdeal.co
clickpetal.click
climateexpert.xyz
clipmail.eu
clipnovella.me
clixser.com
clockemail.com
clone21.io.vn
cloneemail.com
clonehv.com
clonekhoe.com
clonemailsieure.com
clonemoi.tk
clonenpa.com
clonere.net
cloneshop24h.com
clonetrust.com
cloud-mail.top
cloud-temp.com
cloudflare.gay
cloudgen.world
cloudgue.site
cloudsign.in
cloudtempmail.net
cloudwhitespace.cc.cd
cloudwhitezone.cc.cd
cloudyhandshake.cyou
cloudyourfast.net
clousy.site
clout.wiki
cloverradiance.beauty
clowmail.com
clrmail.com
club106.org.uk
clx0vq5.kozow.com
clyvantis.cfd
cmail.blog
cmail.club
cmail.com
cmail.net
cmail.org
cmbl.top
cmcc.indevs.in
cmdkl.com
cmhvzylmfc.com
cnamed.com
cndps.com
cnebw.eu.cc
cneemail.com
cnew.ir
cnieux.com
cnmsg.net
cnoilpress.com
cnsds.de
co.cc
coasah.com
cobal.infos.st
cobarekyo1.ml
cocoro.uk
cocovpn.com
code-gmail.com
codeandscotch.com
codeguard.net
codei.site
coderdir.com
codestar.site
codesuc.top
codexrip.vip
coding.ccwu.cc
codinggo.cn
codivide.com
codywon.top
codyxue.com
codzy.net
coffeeazzan.com
coffeejadore.com
coffeetimer24.com
cogsapb.ddnsfree.com
coieo.com
coin-host.net
coinlink.club
cok.org.uk
colabeta.com
colaname.com
coldemail.info
collegewh.edu.pl
colorcastmail.com
colurmish.com
cometchatter.buzz
cometclear.com
cometlumen.com
comfythings.com
commoncove.sbs
companionlog.info
compareshippingrates.org
completegolfswing.com
compressjpg.io
comproa.org
comwest.de
comyze.org
comzx.com
concu.net
conf.work
confmin.com
congacone312.shop
congnguyen.io.vn
connected.linkpc.net
connectifyhub.sbs
connho.com
connho.net
consumerriot.com
contaco.org
contact.infos.st
contactbox.work
contactpage.online
contbay.com
contractingcherrywood.xyz
contractingdifc.xyz
contractingzabeel.xyz
contractorsmajan.xyz
convergenceindia.co.in
coocuuu.food
cood.food
cooh-2.site
cookie007.fr.nf
coolairguys.xyz
coolairmedic.xyz
coolairservice.xyz
coolairsquad.xyz
coolandwacky.us
coolcareuae.xyz
coolclinicuae.xyz
coolcontractsameday.xyz
coolcrewuae.xyz
coolexpertsdxb.xyz
coolexpertuae.xyz
coolimpool.org
coolingamcuae.xyz
coolingdesk.xyz
coolingtechs.xyz
coolingworks.xyz
coolinstalldubai.xyz
cooljump.org
coolmaintenancedxb.xyz
coolprodubai.xyz
coolprosdubai.xyz
coolrepairdxb.xyz
coolrepairuae.xyz
cooltechdxb.xyz
cooltechuae.xyz
cooltilal.xyz
cooltownsquare.xyz
coolzabeel.xyz
copyhome.win
copytosh.com
coralhost.my
corbyrise.com
coreclip.com
corhash.net
cornwallaerospaceeducationtrust.org
corridor.bond
cosdas.com
cosmorph.com
cosoinan.com
cosycritters.co.uk
cotasen.com
cotigz.com
couponbeacon.bond
couponrook.me
courriel.fr.nf
courrieltemporaire.com
cousinment.com
covisuki.icu
coza.ro
cozilla.pw
cpc.cx
cqwbn.com
craftmirth.me
crankhole.com
crapmail.org
crastination.de
craventry.cfd
crazespaces.pw
crazymailing.com
crczrsxls.top
cream.pink
creative.publicvm.com
credit-loans.xyz
crepeau12.com
crestlantern.top
cresvyn.cfd
creteanu.com
crgjw3a.giize.com
cringemonster.com
crogra.org
cross-law.ga
cross-law.gq
cross.edu.pl
crossmailjet.com
crossroadsmail.com
croxleypartners.net
crunchcompass.com
cruncoau.asia
crusthost.com
crybio.com
crypto-universe.org
cryptoavalonsolhub.cloud
cryptogmail.com
cryqiqi.web.id
crystalcoolservice.xyz
cs.email
csapi.dpdns.org
csh.ro
cslua.com
cspaus.com
cssorbit.me
csvbeacon.me
csvlark.me
cszbl.com
ctmailing.us
ctos.ch
cttnoot.us
cu.cc
cuahangvppn.shop
cuaks.fun
cubene.com
cubiclink.com
cucadas.com
cuendita.com
cuirushi.org
cumnnm.us.ci
cunan.store
cuoly.com
cuongaquarium.com
cupbest.com
curlhph.tk
currentmail.com
curryworld.de
cursor13402.xyz
cursorcove.click
cuscuscuspen.life
cust.in
cutefrogs.xyz
cutevi.us
cutout.club
cutradition.com
cutsup.com
cutuvye.org
cuvox.de
cuvrs.info
cwetg.co.uk
cwsgear.com
cxbl.top
cxcffirx.icu
cxioms.help
cxwet.com
cyber-innovation.club
cyber-phone.eu
cyberionexus.shop
cybertemp.cfd
cybertemp.xyz
cycinst.com
cyclelove.cc
cyjd.top
cykr.beer
cylab.org
cyln.beer
cypi.fr
czx.one
d1yun.com
d3p.dk
d4ngerssquy.info
d8tiya6.camdvr.org
daabox.com
dab.ro
dacoolest.com
dadaolibai.eu.cc
daemonixgames.com
daemsteam.com
daerdy.com
dahewushi.eu.cc
daibb.us
daibond.info
daily-email.com
dailycoolcare.xyz
dailynove.com
dailynutria.com
daimuedu.com
daintly.com
dakaka.org
dalanshu.org
damachillsmaintenance.com
damaclagoonsmaintenance.com
damai.webcam
dammexe.net
damnthespam.com
damowang.eu.cc
damphen.org
dandikmail.com
dann.mywire.org
dantriviet.shop
dao.pp.ua
daouse.com
dapdigital.site
dapurx.me
dardr.com
darkemail.school
darkharvestfilms.com
darkserver.ru
daryxfox.net
dasdasdascyka.tk
dasf.bid
dash-pads.com
dataarca.com
datadudi.com
datapinacle.com
datarca.com
datatransfer.site
datazo.ca
datchuban.top
datdonshopee.site
datenschutz.ru
datgemini.io.vn
datprovn.io.vn
datprovnn.io.vn
datum2.com
daugr.com
dautubds.io.vn
davidkoh.net
davidlcreative.com
davidtrix.biz
dawin.com
dawnwick.org
dawsoncountygunclub.org
dawushihe.eu.cc
dawushihehe.eu.cc
dayizhan.top
daymail.life
daymailonline.com
dayrep.com
dbea.autos
dbmail.one
dboso.com
dboxmail.com
dbunker.com
dcctb.com
dcemail.com
dcodesign.com
dcpa.net
dcyo.skin
dd2car.com
ddat0511.click
ddcrew.com
ddfd.fashion
ddsdg34.abrdns.com
de-a.org
dea-21olympic.com
deadaddress.com
deadchildren.org
deadfake.cf
deadfake.ga
deadfake.ml
deadfake.tk
deadspam.com
deagot.com
deajeng.store
dealja.com
deallabs.org
dealrek.com
deapad.com
debitur.cam
decep.com
decodewp.com
decornido.com
decosprig.me
dede.infos.st
deekayen.us
deenur.com
deepconverts.com
deepmails.org
deepmaster.fun
deepneko.xyz
deepyinc.com
deertees.com
defomail.com
degap.fr.nf
degar.xyz
degradedfun.net
dehaopay.com
deinbox.com
deisgn-ai.work.gd
delaeb.com
delayload.com
delayload.net
delikkt.de
delivrmail.com
delorex.com
deltajohnsons.com
deluxmail.com
delvionis.cfd
demen.ml
dengekibunko.ga
dengekibunko.gq
dengekibunko.ml
denipl.com
denipl.net
dentaguardmouthguard.com
deornaumail.com
depdocla.net
der-kombi.de
derkombi.de
derluxuswagen.de
desertsundesigns.com
desfrenes.fr.nf
deshnetarchadacalculator.one
designhta.work.gd
deskblossom.me
deskz.bar
desmond.eu.cc
desoz.com
despam.it
despammed.com
dev-null.cf
dev-null.ga
dev-null.gq
dev-null.ml
dev17.tech
devbike.com
developermail.com
developtool.app
devh24.online
devmant.com
devnullmail.com
devpoet.com
devsonline.studio
devthien.io.vn
dewlilac.beauty
deyom.com
dfghjertyh.dynv6.net
dfyuih.eu.cc
dgdf.cc
dghdfjfd.eu.cc
dh372.top
dharmatel.net
dheiwuy.eu.cc
dhkt.skin
dhm.ro
dhnow.com
dhoahn.eu.cc
dhy.cc
dialogus.com
diamondacmaintenance.xyz
diamondmaint.xyz
diapaulpainting.com
diceparlor.me
dichvuxe24h.com
dicopto.com
diddyricky.com
diddyricky.fr
diddyricky.info
diddyricky.store
diemhenvn.com
digdig.org
digeros.com
digi-value.fr
digial.jo3.org
digibeast.my
digibeast.store
digimaster.bond
digimaster.eu.cc
diginey.com
digital-message.com
digitaldesign.run.place
digitalesbusiness.info
digitalmail.info
digitalmariachis.com
digitalsanctuary.com
digitecy.live
dildoe.cfd
dildosfromspace.com
dim-coin.com
dimalk.com
dingbone.com
dinlaan.site
dinnerdrape.me
dino.icu
diolang.com
dioramafern.me
diplom-voronesh.ru
directcoolfix.xyz
directcoolservice.xyz
directhvacfix.xyz
directmail24.net
dis.hopto.org
disaq.com
disbox.net
disbox.org
discard.cf
discard.email
discard.ga
discard.gq
discard.ml
discard.tk
discardmail.com
discardmail.de
discos4.com
dishcatfish.com
disign-concept.eu
disign-revelation.com
displayme.store
dispo.in
dispomail.eu
disposable-e.ml
disposable-email.ml
disposable.cf
disposable.ga
disposable.ml
disposable.site
disposableaddress.com
disposableemailaddresses.com
disposableinbox.com
disposablemails.com
dispose.it
disposeamail.com
disposely.xyz
disposemail.com
disposemymail.com
disposly.com
dispostable.com
districtonemaintenance.com
divad.ga
divermail.com
divismail.ru
diwaq.com
dixz.net
diyongjin.net
dizigg.com
djiv.xyz
djwekih.eu.cc
dkgnds.cloud
dkz.opik.net
dldweb.info
dlemail.ru
dlwv.makeup
dmail.one
dmarc.ro
dmcelements.org
dmts.fr.nf
dmxs8.com
dnbp.hair
dndent.com
dnkah.eu.cc
dnsclick.com
dnses.ro
dnslog.tech
dnsprism.me
dnsraven.me
doanart.com
doantotnghiep.com
dob.jp
docash.app
docbao7.com
docse.site
dodgeit.com
dodgemail.de
dodgit.com
dodgit.org
dodsi.com
dogai.qzz.io
dogclothing.org
dogking.dpdns.org
dogmrp.com
dohoanganh.site
doiea.com
doj.one
dolofan.com
dolphinnet.net
domforfb1.tk
domforfb18.tk
domforfb19.tk
domforfb2.tk
domforfb23.tk
domforfb27.tk
domforfb29.tk
domforfb3.tk
domforfb4.tk
domforfb5.tk
domforfb6.tk
domforfb7.tk
domforfb8.tk
domforfb9.tk
domozmail.com
don.edu.pl
dona.one
dona.pw
dona.rip
donebyngle.com
donemail.my.id
donemail.ru
dongqing365.com
donkicode.top
dontreg.com
dontsendmespam.de
dontsleep404.com
donusumekatil.com
doobb.com
doojazz.com
doquier.tk
doreact.com
dorothyfoundation.org
doszo.qzz.io
dotapodemail.com
dotman.de
dotmsg.com
dotool8.top
dotos.dev
dotslashrage.com
dotvaultinventory.lol
dotvu.net
dotzi.net
doublemail.de
douchelounge.com
doudizhu.top
doulas.org
dowelquiverpaydown.lol
downloadigpost.com
downloadvideoig.app
dozvon-spb.ru
dp76.com
dpfrufiwo.top
dpmstore.id.vn
dpmurt.my
dpptd.com
dprasu.sbs
dr69.site
dragonbookcase.me
dramamixio.icu
draughtier.com
draycottholdings.net
drdrb.com
drdrb.net
dreamadventure.org
dreamclarify.org
dreameg.com
dreamgreen.fr.nf
dred.ru
drevo.si
drewzen.com
driftz.net
drimex.cfd
dripzgaming.com
drivetagdev.com
drivz.net
drmail.in
droggo.engineer
droolingfanboy.de
dropcake.de
dropinboxes.com
dropjar.com
droplar.com
dropmail.me
dropoffs.org
dropons.com
dropsin.net
drovantis.cfd
drovenix.cfd
drowblock.com
drtall.com
drugsellers.com
druzik.pp.ua
dsbe.makeup
dsfsfdsfds.shop
dsgvo.party
dsgvo.ru
dshfjdafd.cloud
dshznonline.cc
dsiay.com
dsitip.com
dspwebservices.com
dswe-56f.xyz
dtvpn.dpdns.org
du3aquli.icu
duam.net
duanju888.site
dubaiacplumbing.com
dubaiapartmentcare.com
dubaiapartmentfix.com
dubaicarecrew.com
dubaifixcrew.com
dubaifixitnow.com
dubaifixlab.com
dubaifixmasters.com
dubaifixnow.com
dubaifixpoint.com
dubaifixservices.com
dubaifixteam.com
dubaiflatfix.com
dubaiflatservices.com
dubaihandyhelp.com
dubaihandyman247.com
dubaihandymanco.com
dubaihandymanhub.com
dubaihandymanpro.com
dubaihillsmaintenance.com
dubaihomeassist.com
dubaihomecareservices.com
dubaihomemasters.com
dubaihomerepairco.com
dubaihomerepairexperts.com
dubaihomerescue.com
dubaihomeserviceco.com
dubaihomesupport.com
dubaihometechnicians.com
dubaihomeworks.com
dubaihousecare.com
dubaihousedoctors.com
dubaihousefix.com
dubailandmaintenance.com
dubaimaintenance247.com
dubaimaintenanceassist.com
dubaimaintenanceco.com
dubaimaintenancecrew.com
dubaimaintenancemasters.com
dubaimaintenancepro.com
dubaimaintenancepros.com
dubaipropertyfix.com
dubairepair247.com
dubairepairassist.com
dubairepairco.com
dubairepaircrew.com
dubairepairguys.com
dubairepairmasters.com
dubairepairworks.com
dubaiservicecrew.com
dubaiserviceworks.com
dubaisiliconoasismaintenance.com
dubaisouthmaintenance.com
dubaivillacare.com
dubaivillamaintenance.com
dubokutv.com
duck2.club
duckmail.sbs
duckyoursick.com
ducpham.id.vn
ductfixit.xyz
ductingco.xyz
ductingrepair.xyz
dudmail.com
dugmail.com
duidir.com
duk33.com
dukedish.com
dukunmodern.id
dulich360.com
dulich84.com
dulichdatlanh.com
dulichdatlanh.vn
dulieu.io.vn
dumalu.com
dumbass.nl
dump-email.info
dumpandjunk.com
dumpmail.de
dumpyemail.com
dunamispfm.org
dunefreon.xyz
duneledger.lol
dunesplit.xyz
dunkos.xyz
dunsfoldgroup.net
durandinterstellar.com
duskmail.com
dusrui.com
dustinry.com
dustmail.net
duvips.com
duya25446.top
duyquyen.site
dv2.host
dvaren.online
dvdee.com
dvdpit.com
dwarfmining.com
dwiworka.pro
dwse.edu.pl
dwseal.com
dxbcontractquick.xyz
dxbmaintenanceuae.xyz
dxbrepairquick.xyz
dyceroprojects.com
dyclsr.xyz
dyebkj.eu.cc
dyera.studio
dyfgiavcrw.eu.cc
dygovil.com
dymarent.cfd
dynarix.cfd
dynlexspirit.fun
dyregvip.website
dz17.net
dz62.help
dzntn.io.vn
dztyhd.cn
e-mail.com
e-mail.org
e-marketstore.ru
e-pool.co.uk
e-pool.uk
e-postkasten.de
e-record.com
e-tomarigi.com
e3z.de
e4ward.com
e6hoohs.camdvr.org
eacademia.uk
ealea.fr.nf
eanok.com
eartin.net
ease.es
eastcombe.org
easy-trash-mail.com
easyamcservice.xyz
easycooltech.xyz
easygbd.com
easyhomefit.com
easyhvaccare.xyz
easyhvacfix.xyz
easymailer.live
easymails.cc
easynetwork.info
easytrashmail.com
eatmea2z.club
eay.jp
ebar.site
ebbob.com
ebbpistonmossrows.xyz
ebeschlussbuch.de
eby9h2m.giize.com
ecallheandi.com
eckpcin.giize.com
ecolo-online.fr
ecoverseworld.com
ecstor.com
edankeunwe.site
edfc.skin
edgepodlab.com
edgetopgrid.com
edgex.ru
edinburgh-airporthotels.com
edmondventures.com
edny.net
edshol.net
edu-qin.ccwu.cc
education.nyc.mn
edudingy.cfd
eduemail.me
eduip.eu.org
edumail.edu.pl
edumail.edu.rs
edumaili.com
edumaili.edu.pl
edumaill.edu.pl
edupolska.edu.pl
edv.to
ee1.pl
ee2.pl
eedl.skin
eeedv.de
eelmail.com
eelraodo.com
eemail.eu.cc
een4dnt.ooguy.com
eewmaop.com
efdsdsdw.cloud-ip.cc
effobe.com
efxs.ca
egg5233.com
egg5233.one
eggbanjos.org
eggso.click
eggsuwz.ooguy.com
eggur.com
egirl.help
egni.beer
egvoo.com
egzones.com
ehrjkc.asia
einmalmail.de
einrot.com
einrot.de
eintagsmail.de
einzieg.site
eiveg.com
ekot.xyz
elafans.com
eldobhato-level.hu
elearningjournal.org
electro.mn
electrochillplanet.com
electrolabx.com
elerso.com
eligou.store
elitemaint.xyz
elitepixels.store
elitevipatlantamodels.com
elixora.cfd
eljawir.com
elji.autos
elki-mkzn.ru
ellertongroup.net
elliotalderson.online
elobits.com
elondonteam.work.gd
elpisproject.org
elumetra.cfd
elygifts.com
em1z7v3c.icu
emaii.io.vn
email-68.com
email-fake.cf
email-fake.com
email-fake.ga
email-fake.gq
email-fake.ml
email-fake.tk
email-free.online
email-jetable.fr
email-lab.com
email-temp.com
email.edu.pl
email.net
email1.pro
email10p.org
email60.com
email84.com
emailabox.pro
emailage.cf
emailage.ga
emailage.gq
emailage.ml
emailage.tk
emailaoa.pro
emailasia1.com
emailate.com
emailawb.pro
emailax.pro
emailbbox.pro
emailbin.net
emailboxer.one
emailcbox.pro
emailcoffeehouse.com
emailcu.icu
emaildark.fr.nf
emaildbox.pro
emaildienst.de
emaildrop.io
emailfake.com
emailfake.ml
emailforyou.info
emailfoxi.pro
emailfreedom.ml
emailfutureme.com
emailgen.uk
emailgenerator.de
emailgo.de
emailgratisan.fun
emailhook.site
emailias.com
emailigo.de
emailinbo.live
emailinfive.com
emailisvalid.com
emailjps.com
emailkeep.com
emailkp.com
emaillime.com
emailluu.asia
emailmiser.com
emailmuaqat.shop
emailna.co
emailnator.com
emailnax.com
emailnow.net
emailnow.one
emailo.pro
emailondeck.com
emailplay.org
emailportal.info
emailproxsy.com
emailracc.com
emailresort.com
emailrod.com
emails.ga
emailsecurer.com
emailsensei.com
emailsingularity.net
emailspam.cf
emailspam.ga
emailspam.gq
emailspam.ml
emailspam.tk
emailsy.info
emailtech.info
emailtemporanea.com
emailtemporanea.net
emailtemporar.ro
emailtemporario.com.br
emailthe.net
emailtik.com
emailtmp.com
emailto.de
emailuae.com
emailure.net
emailvb.pro
emailviet.com
emailwarden.com
emailwww.pro
emailxfer.com
emaily.pro
emailz.cf
emailz.ga
emailz.gq
emailz.ml
emalupe.com
emaxasp.com
embege.xyz
embekhoe.com
emeil.in
emeil.ir
emeraldwebmail.com
emergencymail.site
emergentvillage.org
emiratesannualuae.xyz
emiratiacpro.xyz
emiratirepairs.xyz
emkei.cf
emkei.ga
emkei.gq
emkei.ml
emkei.tk
eml.pp.ua
emlhot.com
emlhub.com
emlpro.com
emltmp.com
emman.my.id
emocan.name.tr
empireanime.ga
empva.io.vn
empva1.com
empva1.io.vn
empva11.com
empva11.io.vn
emstjzh.com
emz.net
emziegz.com
en2ch.com
enayu.com
end.tw
endingimpunity.com
endob.com
endtest-mail.io
enfq.autos
engineersdubaimarina.xyz
engineerspalmjumeirah.xyz
englishcriketclub.org.uk
enitempmail.xyz
enotj.com
enowgntg.site
enspinner.com
ensproxy.com
enterto.com
envy17.com
eoffice.top
eoopy.com
eosada.com
eoslux.com
eoutrbl.com
ep77.com
epaco9t.loseyourip.com
epaiy.com
epb.ro
epbox.ru
epbox.store
epetsoft.com
ephemail.net
ephemeral.email
eposta.buzz
eposta.work
epostal.ru
epostal.store
epsteinisland.click
epurcf.org
eqgq.hair
eqiluxspam.ga
equivara.cfd
erahods.com
ereplyzy.com
ericjohnson.ml
eripo.net
ernestturcotte.us
ero-tube.org
erth.nl
esadverse.com
esbano-ru.ru
esc.la
escapehatchapp.com
esemay.com
esgeneri.com
eshimod.com
esiix.com
esprity.com
estate-invest.fr
estatecoolrepair.xyz
estatecoolservice.xyz
estatemaintenancedubai.xyz
esterace.com
estrowebservices.com
etempmail.net
etenx.com
eth2btc.info
ether123.net
ethereum1.top
ethersports.org
ethersportz.info
etickethelpdesk.net
etics.us
etotvibor.ru
etquakemultimedia.com
etramay.com
etranquil.com
etranquil.net
etranquil.org
etubemail.com
etymoasis.me
etzg.de5.net
euaqa.com
euleina.com
eulercraft.com
euploading.com
euroallsports.org.uk
eurokool.com
euucn.com
evairo.fun
evairo.web.id
evanfox.info
eve.dpdns.org
eveav.com
evilcomputer.com
evilgodshop.uk
evjy.skin
evnft.com
evomiserver.com
evontra.cfd
evopo.com
evusd.com
evvgo.com
evyush.com
ewebrus.com
ewma.hair
ewma.skin
exactaccare.xyz
exactacrepair.xyz
exactchiller.xyz
exacthvacrepair.xyz
exahut.com
examcentral.co.uk
examstudy.xyz
exbts.com
exclussi.com
exdonuts.com
exelica.com
exespay.com
exhaycle.com
exile.my.id
existiert.net
exitbit.com
exitstageleft.net
exkucn.ccwu.cc
exmab.com
expertacmaintenance.xyz
expertairconservice.xyz
expertamcmaintenance.xyz
expertcitywalk.xyz
expertcoolservice.xyz
expertinstallationsdxb.xyz
expertqusais.xyz
expertsarabianranches.xyz
expertskarama.xyz
experttechgulf.xyz
expertwarsan.xyz
expiredtoaster.org
explodemail.com
expltain.com
express.net.ua
extracurricularsociety.com
extraku.com
extraku.net
extraku.shop
extremail.ru
extrset.com
exweme.com
exzork.sbs
ey-hungry.top
eycfhb.com
eyee.eu.cc
eyepaste.com
eynlong.com
ez.lv
ezai.chat
ezamirawedding.me
ezehe.com
ezfill.com
ezimb.com
ezonemail.com
ezsj.hair
ezstest.com
ezua.com
ezztt.com
f1b.email
f1b.vn
f2b.click
f2b.email
f2b.info
f2b.site
f2b.tech
f2b.tokyo
f2b.vn
f2c.email
f2c.host
f2c.me
f2c.mobi
f2c.press
f2d.click
f2d.info
f2d.life
f2d.pro
f2e.click
f2e.email
f2e.pro
f2e.pw
f2e.world
f2f.email
f2f.pw
f3p.io.vn
f4k.es
f4wxmpu.kozow.com
f5p0y90.ooguy.com
f5v7u9a.ddnsfree.com
f6z6ica.camdvr.org
fabaos.com
fabm4msw.icu
fabricmarsh.cfd
facebook-email.cf
facebook-email.ga
facebook-email.ml
facebookmail.gq
facebookmail.ml
facemac.website
facilitiesacrepair.xyz
facilitiesrepair.xyz
fackme.gq
factoryai.tech
factoryuk.org.uk
fadingemail.com
fadsfdsfaa.indevs.in
faecesmail.me
fafa.beer
fag.wf
fahjnlgfa1fa2.com
failbone.com
fairairconcare.xyz
fairairconfix.xyz
fairamc.xyz
fairhavenventures.net
faithkills.com
faizasoft.com
fake-box.com
fake-email.pp.ua
fake-mail.cf
fake-mail.ga
fake-mail.ml
fakedemail.com
fakeinbox.cf
fakeinbox.com
fakeinbox.ga
fakeinbox.info
fakeinbox.ml
fakeinbox.tk
fakeinformation.com
fakemail.fr
fakemail.io
fakemail.net
fakemailgenerator.com
fakemailz.com
falconcitymaintenance.com
falconcoolmaintenance.xyz
falconryadventurecentreofeducation.com
fallinhay.com
famamail.com
fammix.com
fanclub.pm
fancoilsquad.xyz
fandoe.com
fanfanhenkuai.xyz
fangoh.com
fangxiaobai.us.ci
fangxiaobai1.us.ci
fanicle.com
fansworldwide.de
fantastu.com
fantasy139.icu
fantasymail.de
fantatua.com
fanymail.com
fanzher.com
farah.rip
farouter.tech
farrowgate.net
farrse.co.uk
fasl4kas3.site
fasssd.ru
fasssd.store
fast-email.info
fast-mail.fr
fastaccare.xyz
fastacura.com
fastchevy.com
fastchrysler.com
fasternet.biz
fastestflex.com
fastfacility.xyz
fastinbox.one
fastkawasaki.com
fastmail.edu.pl
fastmazda.com
fastmitsubishi.com
fastnissan.com
fastnodo.click
fastsearcher.com
fastsubaru.com
fastsuzuki.com
fasttoyota.com
fastyamaha.com
fatebd.com
fatflap.com
faviconpouch.me
faxico.com
faxzu.com
faybetsy.com
fazka.ovh
fazs.skin
fbb.cool
fbb.id.vn
fbb.io.vn
fbb.kim
fbb.linkpc.net
fbb.lu
fbb.vn
fbfbs.lol
fbhotro.com
fbi.one
fbins001mail.com
fbins607.com
fbkjlnry.top
fblgsl.cam
fbma.tk
fboxmail.com
fbviamail.com
fcetpkqwm.top
fddns.ml
fdfdsfds.com
fdfggh-df5.cc
fdger88.cc
fdhsui.eu.cc
fdmail.top
fdpbnzx.cn
fdsgsd.org
fdsregre.shop
fdvctte.info
featcore.com
featherpathtasks.lol
feathoraroutine.lol
fedayroi.online
feelmyheartwithsong.com
feiyujingxuan.top
femailtor.com
fenfax.com
fengzheng.qzz.io
fenzhuai.top
fer-gabon.org
feralrex.com
ferd.live
ferdomnermail.com
feriwor.com
fermaxxi.ru
ferngrove.org
feroxid.com
ferrulestashdrawers.lol
fettometern.com
fewzc.makeup
fexbox.org
fexbox.ru
fexpost.com
fextemp.com
feynorasu.dev
ffpp.store
ffps.fun
fft.edu.do
ffyf.fashion
fgmail.cyou
fgtygcop.store
fhoau.eu.cc
fhpfhp.fr.nf
fhwui.eu.cc
fhwyuoia.eu.cc
fiallaspares.com
fibmail.com
ficken.de
fictionsite.com
fidhost.com
fifafotball.org.uk
fightallspam.com
fighthunger.co.uk
fightingzebras.org
figjs.com
figshot.com
figurescoin.com
fiifke.de
filbert4u.com
filberts4u.com
file2drive.com
filetodrive.com
film-blog.biz
filmla.org
filzmail.com
finacenter.com
findemail.info
findids.net
findize.com
findmeghana.org
findu.pl
finews.biz
fingso.com
finsburyholdings.net
finsmine.info
fir.hk
fira.my
firemail.com.br
firemailbox.club
firerocket.site
firstaidtrainingschool.co.uk
firstamcmaintenance.xyz
firstamcpro.xyz
firstducting.xyz
firstlawyer.org
fisdom.vip
fitbloomlab.com
fitnesrezink.ru
fivemail.de
fivermail.com
fixarabianranches.xyz
fixbarsha.xyz
fixclean24x7.xyz
fixcontractexpress.xyz
fixitdip.xyz
fixitsprings.xyz
fixmail.tk
fixmirdif.xyz
fixmydubaihome.com
fixtech24x7.xyz
fizmail.com
fj7v67f.camdvr.org
fjic.hair
fjic.skin
fkainc.com
fknm8.mobi
flaimenet.ir
flakeian.com
flameoflovedegree.com
flashemail.site
flatimostore.cloud
flavourity.com
flayeraaron.eu.cc
flayerhu.eu.cc
fldubai.com
fleckens.hu
flemail.ru
flews.app
flexvio.com
flickerbutton.click
fliegender.fish
flipmuse.lol
flobo.fr.nf
flock84.uk
florevia.cfd
flosek.com
flowconnect.beer
flowu.com
flu.cc
fluidsoft.us
flurred.com
fluttershademood.lol
fly-ts.de
flyhubs.top
flyinggeek.net
flymail.tk
flyovertrees.com
flyspam.com
flywaverun.com
flyzy.net
fmuss.com
fncp.ru
fncp.store
fngd.hair
fog.one
fommie.com
fommie.online
fommie.store
foobarbot.net
footard.com
footballgamesbd.site
foothilltoy.site
for4u.net
forapps.space
forbmmend.com
foreastate.com
forecastertests.com
foreskin.cf
foreskin.ga
foreskin.gq
foreskin.ml
foreskin.tk
forexnews.bg
forexru.com
forexzig.com
forge45k.io.vn
forgetmail.com
forgetmenotstudio.org.uk
forliion.com
formanchor.lol
formatbento.me
formodapk.com
fornow.eu
forregmail.asia
forregmail.xyz
forspam.net
forum.nyc.mn
forward.cat
fosil.pro
fossilwharf.me
foxglovegoods.shop
foxja.com
foxnew.info
foxtrotter.info
fpgrabber.com
fpt-student-support.store
fqys.hair
fr.cr
fr33mail.info
fragolina2.tk
france.edu.pl
frankhealeyfoundation.org
frapmail.com
frappina.tk
frederictonlawyer.com
free-email.cf
free-email.ga
free-temp-mail.eu.org
free-temp.net
freebabysittercam.com
freeblackbootytube.com
freecat.net
freecustom.email
freedom4you.info
freedomcentremereside.org
freedompop.us
freedrops.org
freefattymovies.com
freegrok.cc.cd
freehotmail.net
freeimagehosts.org
freeimghost.org
freeinbox.email
freelance-france.eu
freeletter.me
freemail.ms
freemails.cf
freemails.ga
freemails.ml
freemails.pp.ua
freemeil.ga
freemeil.gq
freemeil.ml
freeml.net
freeplumpervideos.com
freerubli.ru
freeschoolgirlvids.com
freesistercam.com
freesourcecodes.com
freeteenbums.com
freetimer.online
freonexpert.xyz
freshairconpro.xyz
freshcooling.xyz
freshfable.buzz
freundin.ru
friday12.store
friendfete.me
friendlyhollow.sbs
friendlymail.co.uk
friendlyorbit.cyou
friendsofbram.com
frive.site
frm.ovh
front14.org
frostaircon.xyz
frostamcdubai.xyz
frostfixit.xyz
frostmail.fr.nf
frostsplit.xyz
frostycoolservice.xyz
frostyfixit.xyz
frostyhvacpro.xyz
frostypeak.info
frostythermo.xyz
fruitservice.xyz
frwdmail.com
frza.me
fsercure.online
fsitip.com
fsotl.icu
fthcapital.com
ftlz.hair
ftp.sh
ftpinc.ca
ftrh.skin
fuckedupload.com
fuckingduh.com
fucklinuxdo.com
fuckme69.club
fuckneo.org
fucknloveme.top
fuckxxme.top
fudgerub.com
fudier.com
fuirio.com
fuk996.icu
fukaru.com
fukurou.ch
fullac.xyz
fullaircond.xyz
fullangle.org
fullcoolmaintenance.xyz
fulldiets.com
fullfreon.xyz
fulvie.com
fumemail.com
fun4k.com
fun64.com
fundapk.com
fundproceed.com
funnycodesnippets.com
funnyfail.app
funnylolcap.com
funnylolcap.fr
funnylolcap.org
funnylolcap.store
funnymail.abrdns.com
funnymail.de
funteka.com
furzauflunge.de
fusioninbox.com
futcost.online
futcost.ru
futuramind.com
fuvk.ru
fuvk.store
fuwa.be
fuwa.li
fuwamofu.com
fuwari.be
fux0ringduh.com
fuzmwa.asia
fviadropinbox.com
fviainboxes.com
fviamail.com
fviamail.work
fvz7wvh.ddnsfree.com
fwya.asia
fwyi.asia
fwze.asia
fxavaj.com
fxnxs.com
fxos.hair
fxt.ink
fxtubes.com
fxxf.beer
fxzig.com
fyawmtu.camdvr.org
fycloud.online
fyeiwh.eu.cc
fyii.de
fynix.sbs
fyronex.cfd
fznb.hair
g-mail.biz.id
g-mail.kr
g0pg02x.theworkpc.com
g14l71lb.com
g1xmail.top
g2xmail.top
g3xmail.top
g4hdrop.us
g947lzu.kozow.com
gacharevenue.cc
gafy.net
gagagaga1.icu
gagagaga10.icu
gagagaga3.icu
gagagaga8.icu
gagagaga9.icu
gagcalculator.me
gage.ga
gailiuzi.icu
gakhum.com
galaxim.fr.nf
galaxy.tv
galebird.cc.cd
gally.jp
gamadaiz.shop
gamail.top
gamapa.asia
gamebcs.com
gamegregious.com
gamen.me
gamepec.com
gamerai.shop
gamerai.space
gamerai.website
gamgling.com
gamidydadisity.xyz
gamprias.store
gandobaba.bond
ganlin.shop
garasikita.pw
garbagecollector.org
garbagemail.org
gardenscape.ca
gardu.codes
garizo.com
garliclife.com
garod1.xyz
garrymccooey.com
gashoainam.io.vn
gassmail.com
gasuda.com
gav0.com
gavrom.com
gawab.com
gaxetovemail.com
gbcmail.win
gblw.site
gbmail.top
gbui.autos
gcfv.skin
gclwiv9p.icu
gcmail.top
gcpfas.shop
gcphanter.skin
gcpmakerds.cyou
gcpowner.online
gcpripon.space
gcpriponteam.xyz
gcptoday.xyz
gdasg.bid
gdcrm.store
gddghh.space
gddp2018.edu.vn
gdfgergrer.online
gdmail.top
gdmo.autos
gdqoe.net
gdxs.cc.cd
gear3.pro
gebrauchtwarencenter.com
gedmail.win
geekforex.com
geeksun.us.ci
geew.ru
gehensiemirnichtaufdensack.de
geldwaschmaschine.de
gelitik.in
gemapan.com
gemipro1.store
gemmarosefoundation.co.uk
gemniultra.me
gendeng.indevs.in
genderfuck.net
generator.email
generator1email.com
gentleinfopath.com
genzmaile.com
genzotp.com
genztrang.com
geometrics.icu
georgefletcher.org.uk
georgeheddon.co.uk
geronra.com
gerv.app
geschent.biz
get-mail.cf
get-mail.ga
get-mail.ml
get-mail.tk
get.pp.ua
get1mail.com
get2mail.fr
getai-hub.com
getairmail.cf
getairmail.com
getairmail.ga
getairmail.gq
getairmail.ml
getairmail.tk
getamccare.xyz
getasail.com
getbloomdata.com
getbox89.xyz
geteit.com
getemail.space
getfun.men
getgptcode.com
getmail.my.id
getmail1.com
getmailfree.cc
getmails.eu
getmails.top
getmule.com
getnada.cc
getnada.com
getnowtoday.cf
getol.pro
getonemail.com
getonemail.net
getotp.fun
getover.de
getsimpleemail.com
gett.icu
getthermo.xyz
gewalusitest1.cloud-ip.cc
gexik.com
ggezme.shop
gghjnvgfyjhk.top
ggmal.ml
ggoop69.kozow.com
ggrainn.com
ggu6ctm.ooguy.com
ggvendas.store
ggvk.ru
ggvk.store
ggxg.fashion
ggxhunter.com
ghfnhcf.xyz
ghis.beer
ghiyugh.uk
ghk55.us
gholar.com
ghosttexter.de
ghvv.click
gi-mel.web.id
giacmosuaviet.info
giaiphapmuasam.com
giantmail.de
giare.fun
gifto12.com
gigglefern.lol
gimbmail.com
gimme-cooki.es
gimpmail.com
gimuemoa.fr.nf
ginzi.be
ginzi.co.uk
ginzi.es
ginzi.net
ginzy.co.uk
ginzy.eu
giodaingan.com
gioidev.news
giratex.com
girlfriend.ru
girlmail.win
girlsindetention.com
girlsundertheinfluence.com
girrlowballrush.lol
gishpuppy.com
gislinghamsilverband.com
github-com-disposable-email-domains.loseyourip.com
giue.hair
giveh2o.info
givememail.club
givemetoken.xin
givmail.com
gixenmixen.com
gkd2323c.in
gkyd3vu.loseyourip.com
gladogmi.fr.nf
glassbrink.lol
glasswhitehub.com
glastonventures.net
glaventra.cfd
glaviu.icu
glcspp.top
glenmoorcorp.net
gli.dpdns.org
glitch.sx
globalbizflow.com
globaltouron.com
glorylandconnections.com
gls-info.help
glubex.com
glucosegrin.com
gmaail.icu
gmaiil.top
gmail-xsniper.com
gmail-xsniper.site
gmail-xsniper.space
gmail.or.at
gmail2.gq
gmailbox.kr
gmailedu.us
gmailinsta.com
gmaill.click
gmaill.vn
gmaillive.cloud
gmaillk.com
gmailold.com
gmailot.com
gmailxsn.com
gmailxsn.site
gmailxsn.space
gmailxyz.bond
gmali.online
gmatch.org
gmayll.com
gmeenramy.com
gmel.biz.id
gmel.my.id
gmells.com
gmial.com
gmneel.eu.cc
gmx1mail.top
gmxmail.top
gmxmail.win
gnctr-calgary.com
gng.edu.pl
gni8.com
gnwzqaz.shop
go2farm.io.vn
go2usa.info
go2vpn.net
goaa.me
goacpro.xyz
goaircool.xyz
goalmillion.online
goatmail.uk
gob.re
godfare.com
godulygmail.com
goemailgo.com
goeschman.com
gogilemial.top
gohivezone.com
gokublue.me
golano2.co.uk
gold.edu.pl
goldairconrepair.xyz
goldamc.xyz
goldamccare.xyz
goldcoolmaintenance.xyz
goldcoolservice.xyz
goldenmagpies.com
goldenmaint.xyz
goldenreel.lol
goldinbox.net
goldivis.work.gd
goldlicai.com
goldvester.com
golemico.com
goleudy.org.uk
goliszek.net
gomail.in
gomomy.sbs
gongjua.com
gonida.co.uk
gonida.com
gonida.uk
gonrr.net
gonw3bb.camdvr.org
goodjzy.art
goodpetday.me
googl.win
goomail.club
goonby.com
gooner.cat
goplaygame.ru
gorillaswithdirtyarmpits.com
goround.info
gosarlar.com
gossipglove.uk
gosuslugi-spravka.ru
gothere.biz
gotmail.com
gotmail.net
gotmail.org
gotrak.org
gotypes.com
gowcp.com
gowikibooks.com
gowikicampus.com
gowikicars.com
gowikifilms.com
gowikigames.com
gowikimusic.com
gowikinetwork.com
gowikitravel.com
gowikitv.com
gpt-mail-free-1200.dynv6.net
gpt-mail-free-140.dynv6.net
gpt-mail-free-1427.dynv6.net
gpt-mail-free-1550.dynv6.net
gpt-mail-free-161.dynv6.net
gpt-mail-free-1694.dynv6.net
gpt-mail-free-1721.dynv6.net
gpt-mail-free-1980.dynv6.net
gpt-mail-free-1998.dynv6.net
gpt-mail-free-2019.dynv6.net
gpt-mail-free-2049.dynv6.net
gpt-mail-free-2109.dynv6.net
gpt-mail-free-2141.dynv6.net
gpt-mail-free-2307.dynv6.net
gpt-mail-free-2310.dynv6.net
gpt-mail-free-2375.dynv6.net
gpt-mail-free-248.dynv6.net
gpt-mail-free-2491.dynv6.net
gpt-mail-free-3.dynv6.net
gpt-mail-free-3074.dynv6.net
gpt-mail-free-3093.dynv6.net
gpt-mail-free-3127.dynv6.net
gpt-mail-free-3291.dynv6.net
gpt-mail-free-3330.dynv6.net
gpt-mail-free-3348.dynv6.net
gpt-mail-free-3476.dynv6.net
gpt-mail-free-3527.dynv6.net
gpt-mail-free-366.dynv6.net
gpt-mail-free-3792.dynv6.net
gpt-mail-free-3927.dynv6.net
gpt-mail-free-4111.dynv6.net
gpt-mail-free-4547.dynv6.net
gpt-mail-free-4771.dynv6.net
gpt-mail-free-4775.dynv6.net
gpt-mail-free-4788.dynv6.net
gpt-mail-free-4821.dynv6.net
gpt-mail-free-4900.dynv6.net
gpt-mail-free-5018.dynv6.net
gpt-mail-free-5182.dynv6.net
gpt-mail-free-5211.dynv6.net
gpt-mail-free-5226.dynv6.net
gpt-mail-free-5241.dynv6.net
gpt-mail-free-5261.dynv6.net
gpt-mail-free-5386.dynv6.net
gpt-mail-free-5406.dynv6.net
gpt-mail-free-551.dynv6.net
gpt-mail-free-5539.dynv6.net
gpt-mail-free-561.dynv6.net
gpt-mail-free-5659.dynv6.net
gpt-mail-free-574.dynv6.net
gpt-mail-free-5902.dynv6.net
gpt-mail-free-6067.dynv6.net
gpt-mail-free-610.dynv6.net
gpt-mail-free-6221.dynv6.net
gpt-mail-free-6289.dynv6.net
gpt-mail-free-6320.dynv6.net
gpt-mail-free-6342.dynv6.net
gpt-mail-free-6397.dynv6.net
gpt-mail-free-6419.dynv6.net
gpt-mail-free-6603.dynv6.net
gpt-mail-free-6664.dynv6.net
gpt-mail-free-6691.dynv6.net
gpt-mail-free-6779.dynv6.net
gpt-mail-free-6812.dynv6.net
gpt-mail-free-6925.dynv6.net
gpt-mail-free-6962.dynv6.net
gpt-mail-free-7208.dynv6.net
gpt-mail-free-7298.dynv6.net
gpt-mail-free-7493.dynv6.net
gpt-mail-free-7548.dynv6.net
gpt-mail-free-7572.dynv6.net
gpt-mail-free-7582.dynv6.net
gpt-mail-free-7689.dynv6.net
gpt-mail-free-7939.dynv6.net
gpt-mail-free-8015.dynv6.net
gpt-mail-free-8049.dynv6.net
gpt-mail-free-8591.dynv6.net
gpt-mail-free-86.dynv6.net
gpt-mail-free-861.dynv6.net
gpt-mail-free-8611.dynv6.net
gpt-mail-free-8671.dynv6.net
gpt-mail-free-8773.dynv6.net
gpt-mail-free-8786.dynv6.net
gpt-mail-free-8791.dynv6.net
gpt-mail-free-882.dynv6.net
gpt-mail-free-8886.dynv6.net
gpt-mail-free-8933.dynv6.net
gpt-mail-free-8944.dynv6.net
gpt-mail-free-902.dynv6.net
gpt-mail-free-9243.dynv6.net
gpt-mail-free-9307.dynv6.net
gpt-mail-free-9446.dynv6.net
gpt-mail-free-9502.dynv6.net
gpt-mail-free-9515.dynv6.net
gpt-mail-free-9584.dynv6.net
gpt-mail-free-9609.dynv6.net
gpt-mail-free-9620.dynv6.net
gpt-mail-free-9695.dynv6.net
gpt-mail-free-9825.dynv6.net
gpt-mail-free-9935.dynv6.net
gpt-mail.myftp.org
gpt20260701.top
gptmail.cc.cd
gptmail.us.ci
gptmail.webredirect.org
gptworkone.dev
gpxmail.win
gqov.top
grabafilafoundation.org
gracetvglobal.com
grandmamail.com
grandmasmail.com
graphicanal.site
graphicbulk.site
graphicdany.site
graphicedge.click
graphicedge.io.vn
graphicedge.site
graphicedge.tokyo
graphicenda.site
graphiclean.click
graphiclean.io.vn
graphiclean.site
graphiclean.tokyo
graphiclens.site
graphiclever.site
graphicmen.site
grassdev.com
gravexia.cfd
gravityengine.cc
great-host.in
greencafe24.com
greendike.com
greenhousemail.com
greensloth.com
greenvin.io.vn
greggamel.com
greggamel.net
gregorsky.zone
gregorygamel.com
gregorygamel.net
grendel.qzz.io
grewq.makeup
grimshawholdings.net
grimstroke.me
grish.de
gristod.my
griuc.schule
grn.cc
groklan.com
groupbuff.com
growfollowpanel.store
grqccqbwg.top
grr.la
grtd.beer
gruene-no-thanks.xyz
grugrug.ru
gruz-m.ru
gs-arc.org
gsoleyfoyle.org.uk
gsredcross.org
gsrv.co.uk
gsttony.shop
gsxstring.ga
gthyjuytr.dynv6.net
gts.cc.cd
guanshuyun.com
gudanglowongan.com
gudri.com
guerillamail.biz
guerillamail.com
guerillamail.de
guerillamail.info
guerillamail.net
guerillamail.org
guerillamailblock.com
guerrillamail.biz
guerrillamail.com
guerrillamail.de
guerrillamail.info
guerrillamail.net
guerrillamail.org
guerrillamailblock.com
guetshb.store
gufacoding.com
gufum.com
guima2.asia
gukox.org
gulfacmaintenance.xyz
gulfclimate.xyz
gulfhvacrepair.xyz
guozivpn.cc.cd
gurmerly.online
gustr.com
guysmail.com
guzukll.camdvr.org
gvqnpt.asia
gxemail.men
gxmail.top
gxybkq6.theworkpc.com
gyan-netra.com
gykf.hair
gyknife.com
gynzi.co.uk
gynzi.es
gzb.ro
gzeos.com
h0tmaii.com
h2beta.com
h8s.org
ha92.store
haadishah.co.uk
haben-wir.com
habenwir.com
habitnestguide.com
habitue.net
hacccc.com
hackersquad.tk
hackthatbit.ch
hadjoy.com
hahawrong.com
haibabon.com
haibaipei.ccwu.cc
haida-edu.cn
hailu.publicvm.com
haininhthi.tokyo
hairs24.ru
halamaridfcfs.site
halashao1.dpdns.org
halashao3.us.ci
halcroft.org
haleloya.site
halionex.cfd
haltospam.com
hamdipyxis.ai.id
hamham.uk
handrik.com
handsofhelpinc.org
handymandubaimarina.xyz
handymanfestivalcity.xyz
hanghai232.shop
hangxomcuatoilatotoro.ml
hanha.kozow.com
hanoinet.io.vn
haotunel.com
happiseektest.com
happy-new-year.top
happy2023year.com
happy9toy.com
happydomik.ru
happyheadshed.org
happyhome.eu.cc
happyhorsespace.shop
haqimi.cc.cd
har.loc.cc
harakirimail.com
hardwork.icu
haren.uk
haribu.com
harpix.org.uk
hartbot.de
harthwaite.net
hasanmail.ml
hasold.store
hastana.com
hat-geld.de
hatespam.org
hathitrannhien.edu.vn
havefundarling.xyz
havertz.tk
hawrong.com
haydoo.com
hayys.app
hazelnut4u.com
hazelnuts4u.com
hazmat.help
hazmatshipping.org
hcap.ai
hccmail.win
hcypku.cloud
hdcroom.us
hdiscord.xyz
headerprism.me
headstrong.de
healingheartmission.org
healthforwomen.info
healxo.org
heathenhammer.com
heathenhero.com
hebase.com
hecat.es
heheee.com
heirfoundation.com
heisei.be
hellodns.site
hellodream.mobi
helloricky.com
hellosravan.in
helpinghandtaxcenter.org
helpjobs.ru
helpthechildren.uk
heocondeisng.cc
herclan.com
herilev.top
herlan.co.uk
heros3.com
herp.in
herpderp.nl
hertz.ltd
hesoyam.shop
hethongtudong.store
hetzez.com
heycmm.cn
heyzalo.vn
hezll.com
hfogzua.top
hh7f.com
hhan.top
hhe.org.uk
hhhhbfshb.date
hhyru.us
hi2.in
hi5.si
hiddentragedy.com
hideam.com
hidebox.org
hidebusiness.xyz
hidemail.de
hidemail.pro
hidemail.us
hidesmail.net
hidevak.com
hidingmail.net
hidmail.org
hidzz.com
hiemail.net
hieu.in
hieuclone.net
highapes.run.place
highbros.org
higher-tech.linkpc.net
highnestle.top
highstar.shop
hightech.jo3.org
higogoya.com
higuruma.site
hihi.lol
hikuhu.com
hillaxiant.xyz
hillcabin.live
hilltopcove.top
hilmipremindo.com
hilostar.com
hiltonvr.com
him6.com
himacreative.id
himail.infos.st
himail.online
hiredify.com
hiringview.com
histartool.com
hitbase.net
hitbtcpool.cloud
hiverun.io
hjdkker-kdet.click
hkuv.skin
hkvtop.us
hkxrde.asia
hldrive.com
hlkes.com
hmail.us
hmamail.com
hmh.ro
hnamkqdl.icu
hnfw-ngd.top
hnfw-ngd.wiki
hoanggiaanh.com
hoanglong.tech
hoboevortexkinship.lol
hochsitze.com
hohohim.com
hoichvu.ddnsfree.com
hokyflix.site
holio.day
holl.ga
holmes.de5.net
holodog.tech
homeacpro.xyz
homeairconfix.xyz
homecoolair.xyz
homecoolservice.xyz
homecut.pro
homehappy.eu.cc
homesrepair.xyz
homesservicesdubai.xyz
homestartbromley.org.uk
homewiseleaf.com
homewrt.xx.kg
homvela.com
honesthirianinda.net
honesthvaccare.xyz
honesthvacpro.xyz
honestinterest.bond
honeydaybook.cyou
honeyparcels.shop
honeys.be
hongsemeixi.us.ci
honor-8.com
hook2ad.com
hookmono.click
hooooooo.store
hopefunder.com
hopemail.biz
hopesx.com
horizonspost.com
hormails.com
hornhorizon.com
hornyalwary.top
horsgit.com
host1s.com
hostcalls.com
hostguru.top
hosthalting.lol
hosthalting.site
hosthalting.store
hostingmail.me
hostlaba.com
hostpapa.dynv6.net
hot-mail.cf
hot-mail.ga
hot-mail.gq
hot-mail.ml
hot-mail.tk
hotboyckdh.shop
hotboyckdh1122.shop
hotboyckdhn55.shop
hotelpiesi.pro
hotelplazer.com
hotelplazer.fr
hotelplazer.org
hotelplazer.store
hotlinkimg.com
hotmai.com
hotmail-us.top
hotmailproduct.com
hotmailtrusted.com
hotmeil.net
hotmial.com
hotpop.com
hotprice.co
hotrokh.com
hotsmial.click
hotsoup.be
hottchurch.org.uk
hottmat.com
housat.com
houseaircon.xyz
houseclimate.xyz
housereformas.es
howardgiving.org
hpari.com
hpc.tw
hpj4l28.loseyourip.com
hqfi.hair
hqid.homes
hqpdf.com
hripleh.us.ci
hs.vc
hsmw.net
ht.cx
hta.2bd.net
hta.publicvm.com
htgb.help
hthlm.com
htmail.store
http.nyc.mn
httpsgreenwichmeantime.in
huage.me
hualabtech.com
huangao.xyz
huangniu8.com
hubaiclass.org
hubglee.com
hubhost.store
hudisk.com
hudska.dpdns.org
hudzer.com
huggsfeld.store
huizk.com
hukkmu.tk
hulapla.de
hulisang.edu.kg
hulkteam.cyou
huluwaaaron.eu.cc
humaility.com
hungpackage.com
hungtpt.site
hunnur.com
huolala.de5.net
huongdanfb.com
huongvemientrung.store
huoyumars.cc.cd
hushmail.cf
huskion.net
husng-kang.top
hutathuww.org
hutudns.com
huychau.click
huychau.online
huynhlx.shop
huynhtran.io.vn
huytuyen.click
huytuyen.online
huytuyen.site
huyvillafb.online
hvaccaredubai.xyz
hvaccaredxb.xyz
hvaccheckupuae.xyz
hvaccitywalk.xyz
hvaccompanydxb.xyz
hvaccontractorsdxb.xyz
hvaccrewuae.xyz
hvacdeskdubai.xyz
hvacdubaicreek.xyz
hvacexpertdubai.xyz
hvacexpertsuae.xyz
hvachubdxb.xyz
hvacinstallations247.xyz
hvacinstalldubai.xyz
hvacmotorcity.xyz
hvacpointdxb.xyz
hvacprosdxb.xyz
hvacrepairuae.xyz
hvacsatwa.xyz
hvacservicedubai.xyz
hvacservicesdubai.xyz
hvacservicingdubai.xyz
hvacsolutionsdubai.xyz
hvacspecialistuae.xyz
hvacsportshub.xyz
hvactechdxb.xyz
hvacunitdxb.xyz
hvacworksuae.xyz
hvaczonedubai.xyz
hvastudiesucces.nl
hvhg.skin
hviy.skin
hvva.hair
hwax4h4.giize.com
hwqmh2g.ddnsfree.com
hwsye.net
hxopi.ru
hxopi.store
hygle.net
hyhotmail.ccwu.cc
hymenjj.cfd
hypenated-domain.com
hyproxy.lol
i-dork.com
i-love-you-3000.net
i0mn8cx.mywire.org
i2b.asia
i2b.cam
i2b.com.vn
i2b.email
i2b.fun
i2b.id.vn
i2b.info
i2b.io.vn
i2b.lol
i2b.lu
i2b.mov
i2b.pw
i2b.space
i2b.vn
i2bgmail.com
i2c.email
i2c.pw
i2c.vn
i2i.vn
i2m.email
i2m.vn
i2n.vn
i2p.vn
i2pmail.org
i2u.vn
i2x.vn
i6.cloudns.cc
iafu.hair
iafu.skin
iandsec.cc.cd
iaoss.com
ibande.xyz
ibmdoors.com
ibmdoors.com.cn
ibnuh.bz
ibolinva.com
ibymail.com
icantbelieveineedtoexplainthisshit.com
icbr.us
iceans.cc.cd
icelandgcp.org.uk
icemail.club
ich-essen-fleisch.bio
ichecker.tech
ichigo.me
icidroit.info
ickletonrelief.co.uk
ickletonrelief.shop
icloudmail.kr
icloulb.com
icmans.com
iconcubic.com
iconmal.com
icotz.com
icousd.com
icubik.com
icwr.beer
icx.in
icx.ro
icznn.com
ideuse.com
idf.ovh
idfd.live
idg.io.vn
idns7v8.ooguy.com
idont.date
idu4aa4.info
idx4.com
idxue.com
ieatspam.eu
ieatspam.info
ieh-mail.de
iencm.com
ifeq.hair
iffymedia.com
ifoxdd.com
ige.es
igg.biz
ignoremail.com
igty.autos
ihateyoualot.info
ihazspam.ca
ihc3znb.theworkpc.com
iheartspam.org
ihnpo.food
ihra.hair
ijwqvo.asia
ikbenspamvrij.nl
ikewe.com
ikomail.com
ikuromi.com
ilck.hair
ilcvn.cn
illistnoise.com
illnessth.com
illubd.com
iloveion.com
ilovespam.com
ilyx7j5.theworkpc.com
im5z.com
imaanpharmacy.com
imagenbox.xyz
imagic.wiki
imail.edu.vn
imail1.net
imails.asso.st
imails.info
imailt.com
imap.fr.nf
imashr.com
imbo.hair
imc.io.vn
imfaya.com
img-free.com
imgof.com
imgv.de
imlimikom.store
immo-gerance.info
imnart.com
imperialcnk.com
importemail.com
imranbt.store
imranccnn.buzz
imrancm.buzz
imrancumi.buzz
imranking.buzz
imranmax.buzz
imranspc.buzz
imstations.com
imul.info
in-ulm.de
in2reach.com
inactivemachine.com
inbax.tk
inbound.plus
inbox.si
inbox2.info
inboxalias.com
inboxbear.com
inboxclean.com
inboxclean.org
inboxdesign.me
inboxed.im
inboxed.pw
inboxfast.space
inboxfly.space
inboxkitten.com
inboxly.website
inboxnow.ru
inboxnow.store
inboxopen.space
inboxorigin.com
inboxproxy.com
inboxstore.me
inclick.net
inclusiveprogress.com
incognitomail.com
incognitomail.net
incognitomail.org
incq.com
inctart.com
ind.st
inderpalsandhu.com
indevgo.com
index-mail.com
indianahorsecouncil.org
indieclad.com
indigobook.com
indirect.ws
indomaed.pw
indomina.cf
indoserver.stream
indosukses.press
indoxs.bond
indsec.online
ineec.net
inetopenwrt.dpdns.org
infix1.io.vn
inflyratech.site
infobuzzsite.com
infocom.zp.ua
infoisp.me
infolinewest.com
ingam.online
inggo.org
inilogic.com
init.ink
inkiny.com
inkomail.com
inlook.cloud
inly.vn
inmune.ddns.net
inmynetwork.tk
innovationvirtuelle.asia
inoutmail.de
inoutmail.eu
inoutmail.info
inoutmail.net
inpwa.com
inreur.com
insanony.art
insanony.one
insanony.store
insanumingeniumhomebrew.com
insgrmail.site
inshuan.com
insorg-mail.info
instaddr.ch
instaddr.uk
instaddr.win
instagr.vn
instagra.vn
instagram.io.vn
installalquoz.xyz
installdubai.xyz
installkarama.xyz
installmiddleeast.xyz
installmydubai.xyz
installwarsan.xyz
instance-email.com
instant-mail.de
instantaircon.xyz
instantblingmail.info
instantemailaddress.com
instantfreon.xyz
instantletter.net
instantmail.fr
instantrepairs.xyz
instmail.uk
instrete.com
intady.com
interestgrove.bond
internet-v-stavropole.ru
internetkeno.com
internetoftags.com
interstats.org
intersteller.com
intlgalleryheritageculture.org
intobx.com
intopwa.com
intopwa.net
intopwa.org
introex.com
inversiq.cfd
investore.co
inwagit.com
inxout.dpdns.org
ioioioio.sbs
iojn.hair
iolq.top
ionolenonos.com
ionolenonos.fr
ionolenonos.info
ionolenonos.store
ionq.pl
iotf.net
iozak.com
ip4.pp.ua
ip6.pp.ua
ipaddressforme.com
ipinf.eu.org
ipoo.org
ippandansei.tk
ipsur.org
ipusgo.cfd
ipxwan.com
iqec.skin
iqfucsod.top
iqxu.hair
irabops.com
iralborz.bid
iraniandsa.org
iraqedu.online
irc.so
irealiy.cyou
iridales.com
irinakicka.site
irish2me.com
irishspringrealty.com
iroid.com
ironbrookco.com
ironiebehindert.de
irpine.com
irssi.tv
is.af
isdaq.com
isep.fr.nf
isfew.com
ishop2k.com
ismartsense.online
isosq.com
ispeedtest.digital
ist-hier.com
istii.ro
isukrainestillacountry.com
iswin.ccwu.cc
it7.ovh
italy-mail.com
itaolo.com
itcompu.com
itduniya.online
itfast.net
itit.tk
itmj3po.ddnsfree.com
itmo.edu.pl
itos.cloudns.org
itquoted.com
itsbds.com
itsedit.click
itsjiff.com
itspid.com
itunesgiftcodegenerator.com
iuanhoi.store
iubridge.com
iuemail.men
iuno.fun
iupo219.ddnsfree.com
ivpnxoo.cfd
ivythorn.net
iwatermail.com
iwx4k98.theworkpc.com
ixaks.com
ixhale.com
ixqr.hair
ixunbo.com
ixx.io
iya.fr.nf
iysqv.com
izhowto.com
izimybes.lt
izunasan.my.id
izunasuite.biz.id
izymybes.lt
j-p.us
j3r8qd.space
j5bie4.tech
jabmag.com
jackierobinsonparkoffame.org
jadenursery.top
jafps.com
jaga.email
jagomail.com
jailbreakeverything.com
jaipas.lu
jajxz.com
jakarta.io.vn
jakemsr.com
jakl.li
jamesat.biz.id
jamesat.my.id
jamesjfattorini.rocks
jamesthynnealmshouse.co.uk
jamyjmkqdsc.com
janestore.xyz
janproz.com
japanesegirls.cc
japnc.com
jaqis.com
jarszone.com
jasminesports.com
jasonbella.online
jasonswheels.org
jav8.de
javadmin.com
javaemail.com
javafs.com
javaka.live
javindra.cfd
jazzvip.site
jbsu.hair
jbsze.com
jbsze.ne
jbsze.net
jc58t04.kozow.com
jcaton.com
jcnorris.com
jdmadventures.com
jdz.ro
je-recycle.info
jejes.de
jejesfb.biz.id
jellow.ml
jellycat.eu.cc
jellyglimmer.me
jellyraccoon.lol
jellyrolls.com
jeoce.com
jeremytunnell.net
jessitrust.com
jessyx.bond
jestroutehome.lol
jet-renovation.fr
jetable.com
jetable.fr.nf
jetable.net
jetable.org
jetable.pp.ua
jewby.com
jgjitffy.store
jgkcr.com
jhfnre-kjf.sbs
jhkf.beer
jhphoto.top
ji-a.cc
ji5.de
ji6.de
ji7.de
jiangwy.one
jiaoo.pp.ua
jiaxi.work
jibbo01.com
jieluv.com
jika.gg
jilingling.eu.cc
jincer.com
jingood.dpdns.org
jinkeyun.com
jinva.fr.nf
jiongguo.top
jiooq.com
jioso.com
jisan.uk
jisankhan1.site
jiuji.asia
jjfcharitabletrust.co.uk
jjice.com
jjj.ee
jjk.app
jjlj.fashion
jjmj.fashion
jjuisyj.top
jjxj.fashion
jjxt6lv.mywire.org
jkotypc.com
jksndh-afd2.wiki
jlpevents.co.uk
jmail.fr.nf
jmail.ovh
jmail.ro
jmods.me
jmt2469.xyz
jnad.skin
jndp.hair
jnwexkd.giize.com
jnxjn.com
jobbikszimpatizans.hu
jobbrett.com
jobdatei.de
jobkeeping.com
jobposts.net
jobs-to-be-done.net
jobscai.com
jobsma.pp.ua
jobzyy.com
joelpet.com
joetestalot.com
jofuso.com
johorulcloud.space
joihonm.shop
jojolt.shop
jojomedia.store
jonira.sbs
jonsjav.cc
jopho.com
jora.dpdns.org
joseihorumon.info
josse.ltd
journeybearing.lol
jourrapide.com
jovirahabit.lol
joymail.cyou
joywavepoint.com
jp-ml.com
jpco.org
jrhmail.com
jsifh5i.kozow.com
jsnc.cloud
jsncos.com
jsonlark.me
jsonmender.me
jsrsolutions.com
jualakun.com
jualakunfb.co
jualfb.co
juicehour.com
jumeirahmaintenance.com
jumeirahparkmaintenance.com
jumonji.tk
jungkamushukum.com
junk.to
junk1e.com
junkmail.ga
junkmail.gq
just-email.com
justdefinition.com
justemail.ml
juvanta.cfd
juyouxi.com
jvcmaintenance.com
jvtmaintenance.com
jwork.ru
jxin.hair
jxpomup.com
jy36nnvi.icu
jysnk.com
jywa.social
jzlvoei.cn
jzlz.hair
jzzm.top
k-global.dev
k4money.com
kabamail.com
kabarr.com
kabinbilla.com
kademen.com
kadokawa.cf
kadokawa.ga
kadokawa.gq
kadokawa.ml
kadokawa.tk
kaengu.ru
kagi.be
kajaib.social
kaka0.kr
kakadua.net
kakao-mail.com
kakaomail.kr
kakator.com
kakaveo3.io.vn
kakslsie.store
kalapi.org
kallokarlabahi.online
kalquoris.cfd
kalwa.fun
kamen-market.ru
kamete.org
kampret.asia
kamsg.com
kanjoosbahi.site
kankoplm.eu.cc
kanlangld.shop
kanonmail.com
kantclass.com
kaoing.com
kaovo.com
kappala.info
kapten.site
kaptencpl.com
kara-turk.net
karatraman.ml
kardarankab.online
karenkey.com
kariplan.com
karkambahi.store
karta-kykyruza.ru
kartvelo.com
kashre.com
kasmail.com
kasmirfx.buzz
kaspop.com
katalyst.indevs.in
kathrynis.my.id
kathrynis.web.id
katputli.world
kattthu.us
katztube.com
kavio.my.id
kaw-sar.top
kawneha.site
kaybooks.top
kayfilms.top
kaygroup.top
kayilo.com
kaynlab.com
kazava.tech
kazelink.ml
kbishwanathuk.cc
kbox.li
kcoporation.com
kcql.hair
kcrw.de
kcxxvqyx.icu
kcya.skin
kd2.org
kdpsl.org
ke1le.cyou
kee40vq.ddnsfree.com
keecs.com
keepmail.dev
keepmymail.com
kein.date
keinhirn.de
keipino.de
kejinxi.xyz
kekita.com
kelenson.com
kelimo.sbs
kellychibale-researchgroup-uct.com
kelomo.site
kemail.uk
kempstoncharities.band
kempstoncharities.co.uk
kemptvillebaseball.com
kenari.online
kendev.id.vn
kenfern.com
kenhbanme.com
kenhphim.net
kenvanharen.com
kepkat.com
kepkat.site
kerotu.com
kervunio.store
ket-qua.org
ketimunfam.online
ketua.id
keyepin.com
kgfu.makeup
khaibn.com
khamu.me
khoke.nl
khtextile.com
kia-sdn.me
kiani.com
kidaroa.com
kiecchn.com
kierko.com
kiki287666.xyz
killlove.site
killmail.com
killmail.net
killyourtime.com
kilomail.my.id
kilomail.tech
kilosms.web.id
kilverstone.net
kimagure.ccwu.cc
kimagure1.cc.cd
kimbu.net
kimdyn.com
kimgmail.com
kimora.space
kimsdisk.com
kimzavin.shop
kinda.email
kindamail.com
kindnessjunction.sbs
kindnodenet.com
kindredpicnic.cyou
kinfolkcanvas.sbs
kingdais.com
kingproplan.site
kingsholme.net
kingsq.ga
kingss.de5.net
kino-100.ru
kintil.buzz
kiois.com
kismail.ru
kisoq.com
kissgy.com
kisstwink.com
kitap.az
kitnastar.com
kiwkiw.shop
kiwof.com
kjhg.hair
kjkpc.net
kjkszpjcompany.com
kjnbtv.dedyn.io
kk.io.vn
kkdty.dynv6.net
kkkoouy.cyou
kkmail.be
kkoup.com
kksm.be
klassmaster.com
klassmaster.net
kleinanzeigen-verification.de
klick-tipp.us
kliknesia.io
klingai.asia
klipschx12.com
kloap.com
klovenode.com
kludgemush.com
klut.io
klyverra.cfd
klzlk.com
kmail.li
kmail.live
kmail.qzz.io
kmail123.com
kmail123.site
kmhow.com
knaresboroughtownmuseum.org
knickerbockerban.de
knilok.com
knmcadibav.com
knol-power.nl
knowledgemd.com
kobrandly.com
kodeholik.site
kodpan.com
kokalo.store
kokklsd.dpdns.org
koletter.com
kommunity.biz
kon42.com
konican.com
konigyuan.us.ci
konterkulo.com
kontoko.org
konultant-jurist.ru
kook.ml
kopagas.com
kopaka.net
korimoddin.store
korona-nedvizhimosti.ru
korvanta.cfd
koshu.ru
kosmetik-obatkuat.com
kostenlosemailadresse.de
koszmail.pl
kpay.be
kpmn-design.org
kpooa.com
kpost.be
kppk.beer
kpxj.hair
kpxj.skin
kqbz.beer
kqhmln6.theworkpc.com
kranove.com
kravintis.cfd
krd.ag
kreabaka.site
krouter.net
krsw.tk
kruay.com
kryptech.xyz
kryptixbrowser.com
krypton.tk
krysentra.cfd
kskblzdjdwkzkbl.top
ksmtrck.tk
kswm.beer
ktisocial.asia
ktpingprox.id.vn
kuailesidiwen.top
kuhaku.indevs.in
kuhrap.com
kuku.lu
kulmeo.com
kulturbetrieb.info
kumli.racing
kuraishop.online
kurin.sbs
kuromee.com
kuromee.store
kurumibnb.dog
kurzepost.de
kutakbisajauhjauh.gq
kv2vpn.eu.org
kvbs.hair
kvhrr.com
kvhrs.com
kvhrw.com
kwifa.com
kwift.net
kwilco.net
kwtest.io
kxbj.beer
kyal.pl
kylixmere.lol
kynninc.com
kyntaris.cfd
kyois.com
kyriog.fr
kyuusei.fr.nf
kyx9sgz.loseyourip.com
kzccv.com
l-c-a.us
l2gyw37.mywire.org
l2rrz31.ddnsfree.com
l33r.eu
l6factors.com
laafd.com
labananmakmur.com
labetteraverouge.at
labforge.freeddns.org
laborderie.com
labworld.org
lacedmail.com
lackmail.net
lackmail.ru
lacraffe.fr.nf
lacto.info
lags.us
laicai8.sbs
lailmiki.store
lain.ch
lak.pp.ua
lakeground.shop
lakelivingstonrealestate.com
laketerrace.sbs
lakqs.com
laksamantunggalakma.me
lalayun.cyou
lalulahoot.me
lamasticots.com
lambsauce.de
lancelot.sbs
landmail.co
lanstudio.top
lanuiopl.bond
laoeq.com
laoia.com
lapakqu.com
lapluz.xyz
lappies.net
laptoplonghai.com
larisia.com
larland.com
lashyd.com
last-chance.pro
laste.ml
lastexile.site
lastmail.co
lastmail.com
laulund.info
launchpadx.shop
launders.money
laurelflow.lol
lawlita.com
laxex.ru
laxex.store
laxiw.org
layanmaintenance.com
laymro.com
lazago.com
lazerbade.com
lazerbade.fr
lazerbade.org
lazerbade.store
lazyinbox.com
lazyinbox.us
lbrmail666.site
lbvz.homes
lcvfdvynb.top
ldaho.biz
ldkll.cn
ldofy2e.ooguy.com
ldop.com
ldtp.com
le-tim.ru
leadwizzer.com
leafflip.com
lebetrust.org
lecn.beer
lee.mx
leechchannel.com
leeching.net
leetmail.co
lefruit-dev.work
legalrc.loan
legendaryseller.com
leie.me
lellno.gq
lellol.dev
lellol.tech
lemonkk.cn
lenovog4.com
leoguio.site
leopik.com
lerany.com
lerbhe.com
lerch.ovh
lero3.com
leruvo.icu
lesobprovermail.com
lessismore.eu.cc
letterhaven.net
letterprotect.net
lettersboxmail.com
letthemeatspam.com
levi.cc.cd
leviacerman.store
lexicontrail.lol
lexicontrail.xyz
lez.se
lfsz.beer
lftl.hair
lgxscreen.com
lhsdv.com
liadhene.com
liamcyrus.com
liang-tts.shop
liangganxiaopu.bond
libinit.com
licccons.icu
licenses.sbs
lifebitsnotes.com
lifebyfood.com
lifetimefriends.info
lifetotech.com
lifetreechurch.co.uk
lifewiseleaf.com
liggegi.com
lightnestmarket.shop
lightv.online
ligsb.com
likeageek.fr.nf
likemovie.net
likevip.net
lilbahlil.me
lillemap.net
lilo.me
lilspam.com
lilsuite.id
limcil.cyou
lindenbaumjapan.com
lindenmere.net
link2mail.net
linkbento.me
linkcoll.my.id
linkedindiscount.com
linkedintuts2016.pw
linkmail.info
linkspo.my.id
linlin.cloud
linlshe.com
linshiyou.com
linshiyouxiang.net
linux-do.me
linuxgo.us.ci
linuxmail.so
linxi.online
linyu.qzz.io
linzefor.asia
linzefor.shop
liocbrco.com
liondapt.com
liopsacac.shop
liovexphoenix.fun
lista.cc
litedl.com
litedrop.com
littlecourtyard.homes
littlejohns.info
littlemvh.org.uk
littlewildnote.cyou
littsocial.com
liun.cc.cd
liuyuyu.space
liveforms.org
liveradio.tk
livinglegendsmaintenance.com
livinitlarge.net
lixlord.xyz
liyao.edu.kg
lizery.com
lkgn.se
llciuoau.top
llogin.ru
lloudfsxly.top
lnovic.com
lnwtt.com
loadby.us
loan101.pro
loaoa.com
loapq.com
localairconservice.xyz
localamcrepair.xyz
localhvaccare.xyz
localmingle.sbs
locanto1.club
locantofuck.top
locantowsite.club
locawin.com
locomodev.net
loganister.com
logicfieldzen.com
logicstreak.com
login-email.cf
login-email.ga
login-email.ml
login-email.tk
logsmarter.net
logular.com
loh.pp.ua
lohinja.com
loin.in
lokenathassociation.co.uk
lolfreak.net
lolmail.biz
lonaxter.site
londonyouthsailing.org
lonegarden.top
longsbkt.xyz
lookugly.com
loommosaic.cfd
lordfortescue.news
lordfortescue.org.uk
lordofmysteries.org
lordsofts.com
lortemail.dk
losemymail.com
lostnow.org
love-your.mom
lovecalculatorname.org
lovecv.cn
lovegivingsadaqah.org
lovemeet.faith
lovemeleaveme.com
lovepet.vip
lovertboy.online
loveuu.xyz
lowprizo.com
lpfmgmtltd.com
lqkrxvc.loseyourip.com
lr7.us
lr78.com
lroid.com
lru.me
ls-server.ru
lsaar.com
lsbl6fq.mywire.org
lsd10086.ccwu.cc
lsd8866.ccwu.cc
lsereborn.com
lsfh.hair
lsirdomain.us.ci
lsyx24.com
lts35.help
lu1mtac.ooguy.com
luckfeed.com
lucktaro.com
luckymail.org
luffygadgets.com
lugiz.com
lujialu.edu.kg
lujian.de5.net
lukecarriere.com
lukemail.info
lukop.dk
lum25kcredit.io.vn
lumeika.com
lumg.uk
luminaglow.xyz
luminexis.cfd
luminix1.shop
lumm25k.io.vn
lumyrix.cfd
lunarmoon.online
lunetra.shop
lunor.cfd
lushiyi.eu.cc
lushosa.com
lutech.uk
luv2.us
luxentra.cfd
luxovira.cfd
luxudata.com
lxbeta.com
lxydawang.top
lydir.com
lyfestylecreditsolutions.com
lyft.live
lympstonevillagehall.co.uk
lynex.sbs
lyngo.tech
lynwise.shop
lyreglide.lol
lyricspad.net
lyxhzz.com.cn
lzoaq.com
lzum.homes
m21.cc
m4ilweb.info
ma1l.duckdns.org
mabal.fr.nf
maboard.com
mabox.eu
mac-24.com
machen-wir.com
macmail.info
macos.one
macr2.com
macromaid.com
macromice.info
macsnipe.com
magamail.com
magbit.food
maggotymeat.ga
magicbox.ro
magim.be
magspam.net
mahjonglore.me
mahreenlifestyle.shop
maidlow.info
maihienphucthanh.com
mail-burn.com
mail-card.net
mail-easy.fr
mail-filter.com
mail-help.net
mail-hosting.co
mail-hub.info
mail-mario.fr.nf
mail-now.top
mail-owl.com
mail-share.com
mail-temporaire.com
mail-temporaire.fr
mail-tester.com
mail.by
mail.gw
mail.tm
mail.wtf
mail0.ga
mail1.top
mail101.xyz
mail10m.com
mail11.xyz
mail114.net
mail123.beer
mail123.click
mail123.com.br
mail123.fr
mail123.online
mail123.pro
mail123.site
mail123.tech
mail123.website
mail123box.tech
mail12h.com
mail1a.de
mail1mail.com
mail1web.org
mail21.cc
mail22.club
mail2me.co
mail2rss.org
mail333.com
mail4.uk
mail456.fr
mail4qa.com
mail4trash.com
mail666.ru
mail7.io
mail707.com
mail72.com
mail789.dedyn.io
mail789.fr
mailaddress.de
mailadresi.tk
mailapp.top
mailapril.org
mailba.uk
mailback.com
mailbai.com
mailbali.com
mailbidon.com
mailbiscuit.com
mailbiz.biz
mailblocks.com
mailbox.in.ua
mailbox.zip
mailbox49.com
mailbox52.ga
mailbox80.biz
mailbox82.biz
mailbox87.de
mailbox92.biz
mailboxify.ru
mailboxify.store
mailboxly.ru
mailboxly.store
mailboxy.fun
mailboxy.ru
mailboxy.store
mailbucket.org
mailcat.biz
mailcatch.com
mailchannels.de
mailchatgpt.eu.cc
mailchop.com
mailcker.com
mailclone2023.top
maildax.me
mailde.de
mailde.info
maildrop.cc
maildrop.cf
maildrop.ga
maildrop.gq
maildrop.ml
maildu.de
maildx.com
maildy.site
maileater.com
mailed.in
mailed.ro
mailedu.edu.pl
maileduvn.us
maileimer.de
maileme101.com
mailer.edu.pl
mailer.io.vn
mailers.edu.pl
mailexpire.com
mailf5.com
mailfa.tk
mailfall.com
mailfast.pro
mailfirefly.com
mailfirst.icu
mailfor1month.shop
mailforgo.site
mailforspam.com
mailfortiktok.us
mailfree.ga
mailfree.gq
mailfree.ml
mailfreeonline.com
mailfs.com
mailgo.cyou
mailguard.me
mailgutter.com
mailhazard.com
mailhazard.us
mailhex.com
mailhz.me
mailimate.com
mailin8r.com
mailinatar.com
mailinater.com
mailinator.co.uk
mailinator.com
mailinator.gq
mailinator.info
mailinator.net
mailinator.org
mailinator.us
mailinator0.com
mailinator1.com
mailinator2.com
mailinator2.net
mailinator3.com
mailinator4.com
mailinator5.com
mailinator6.com
mailinator7.com
mailinator8.com
mailinator9.com
mailincubator.com
mailisia.com
mailismagic.com
mailistry.com
mailita.tk
mailjunk.cf
mailjunk.ga
mailjunk.gq
mailjunk.ml
mailjunk.tk
mailku.co
mailllshop.website
maillog.uk
mailmagnet.co
mailmate.com
mailmaxy.one
mailmay.org
mailme.gq
mailme.ir
mailme.lv
mailme24.com
mailmenot.io
mailmetrash.com
mailmoat.com
mailmoth.com
mailms.com
mailna.biz
mailna.co
mailna.in
mailna.me
mailnada.cc
mailnada.com
mailnator.com
mailnesia.com
mailnet.io.vn
mailnoop.store
mailnull.com
mailnuo.com
mailo.edu.pl
mailold.us
mailonaut.com
mailorc.com
mailorg.org
mailosaur.net
mailox.fun
mailp.org
mailphu.com
mailpick.biz
mailpluss.com
mailpooch.com
mailpoof.com
mailpress.gq
mailpro.lat
mailpro.live
mailproxsy.com
mailpts.com
mailpull.com
mailquack.com
mailrock.biz
mailrun.one
mailsa.biz.id
mailsa.my.id
mailsac.com
mailsafe.fr.nf
mailsbay.com
mailscrap.com
mailseal.de
mailserv.info
mailshan.com
mailshell.com
mailshiv.com
mailshou.com
mailshun.com
mailsiphon.com
mailslapping.com
mailslite.com
mailslurp.com
mailsucker.net
mailt.net
mailt.top
mailtao.me
mailtechx.com
mailtecom.com
mailtemp.info
mailtemple.xyz
mailtemporaire.com
mailtemporaire.fr
mailtest.ccwu.cc
mailtmp.me
mailto.plus
mailtome.de
mailtothis.com
mailtraps.com
mailtrash.net
mailtrix.net
mailtub.com
mailtv.net
mailtv.tv
mailuniverse.co.uk
mailvip.net
mailw.site
mailx.click
mailxyz.cyou
mailyan.my.id
mailzi.ru
mailzilla.com
mailzilla.org
mailzone38.click
mailzy.org
mainerfolg.info
mainkask.site
maintdxb.xyz
maintenancecitywalk.xyz
maintenancedamachills.xyz
maintenancedso.xyz
maintenancejaddaf.xyz
maintenancevictory.xyz
maintmudon.xyz
maintsportshub.xyz
make.cc.cd
makemenaughty.club
makemetheking.com
makeraura.online
makertrial.com
makesomestone.shop
makmursrondol.store
makoli.sbs
makoli.space
malahov.de
malayalamdtp.com
malioter.pro
mama3.org
mamabood.com
mamangbadrut.site
mameganteng.store
mamulenok.ru
managedisabled.online
mandraghen.cf
manhmmonew.online
manifestgenerator.com
mannawo.com
mansiondev.com
maohe.cloud
maplemarketry.shop
mapleveranda.homes
mapsguy.com
marchguidesassociation.org
marchguidesassociation.org.uk
marhumal.tech
marineso.com
mariyaa.pp.ua
mark-compressoren.ru
markableytrust.org.uk
markaihub.shop
markandvirginiarometty.org
marketlink.info
markmurfin.com
markstonehub.org
marrytodo.de
martenson-mail.mywire.org
martenson-mail.ooguy.com
martenson-mail.theworkpc.com
masbahlil.xyz
mask03.ru
maskmy.id
masonline.info
master24x7.xyz
masterannual24x7.xyz
masterannualquick.xyz
mastercareae.xyz
mastercareexpress.xyz
masterhandyman.xyz
masteryforn.shop
mastmember.com.tr
mastmember.site
maswae.world
matamuasu.ga
matchpol.net
matjoa.com
matmayer.com
matra.site
max-mail.org
maxresistance.com
maxseeding.com
maxtanie.com
maxturns.com
maxxspace.com
mayre.shop
mbox.re
mbrcityservices.com
mbx.cc
mbygjjo.mywire.org
mc-fly.be
mc088ue.loseyourip.com
mcache.net
mcdomaine.fr.nf
mchasd.eu.cc
mciek.com
mcpservers.one
mcs.cc.cd
mcunnm.ccwu.cc
mdahld.eu.cc
mdhc.tk
mdz.email
meadowsdubaimaintenance.com
mealdrift.lol
mealwhim.me
meantinc.com
mebeiuk.co.uk
mebelnu.info
mech2build.io.vn
mechanicalresumes.com
mechanicspedia.com
medevsa.com
mediaeast.uk
mediaholy.com
medicichoir.org
mediseat.com
medkabinet-uzi.ru
meef.uk
meepsheep.eu
meevpo.id
megasend.org
mehda.eu.cc
mehr-bitcoin.de
meidecn.com
meikeya.com
meinspamschutz.de
meinvr.com
meitu.io.vn
meituy.com
mekqh.eu.cc
melbourne.edu.pl
melbournecrest.net
mellowharbor.cyou
melorvian.com
meltcoo.com
meltedbrownies.com
meltmail.com
meltp.com
memeazon.com
memoniclife.online
memsg.site
mendpetal.me
meng2026.bond
meng2026.cyou
mengarden.com
mengma.eu.cc
mengundang.live
mentonit.net
meocon.org
meomo.store
meonvr.com
mepost.pw
merepost.com
merry.pink
meruado.uk
merumart.com
merxo.me
mesemails.fr.nf
mess-mails.fr.nf
messagebeamer.de
messibucu.click
messwiththebestdielikethe.rest
meta.aid.pl
meta.auto.pl
meta.corsica
meta.mail.pl
metadownload.org
metaintern.net
metajaya.biz.id
metalunits.com
metaorbitx.com
metas.io.vn
metroacpro.xyz
metroamcservice.xyz
metrofixit.xyz
mexvat.com
mezimages.net
mfapi.dpdns.org
mfsa.info
mfsa.ru
mfunza.com
mfxis.com
mgdns.shop
mgtop.cc
mgxianlu.gq
mhzayt.online
miaferrari.com
mianfeibuluo.com
miaowuai.buzz
miauj.com
michaeladmin.eu
michaeladmin.fr
michaeladmin.org
michaeladmin.store
mickaben.fr.nf
micropaste.com
midcoastcustoms.com
midcoastcustoms.net
midcoastsolutions.com
midcoastsolutions.net
middletoncheneyuc.uk
mideastlens.com
mideastview.com
midiharmonica.com
midlertidig.com
midlertidig.net
midlertidig.org
midwestpride.org
mierdamail.com
migmail.net
migmail.pl
migumail.com
mihep.com
miistermail.fr
mijnhva.nl
mikerossy.com
mikesomelike.shop
mikethe.guru
mikfarm.com
mikrotikvietnam.com
mikrotikvn.com
mikrotikx.com
mikumirai.top
milllogiciel.asia
miloras.fr.nf
minafter.com
minefieldmail.com
minhminpro.click
minhquang2000.com
minidmx.icu
minimail.gq
ministry-of-silly-walks.de
minitts.net
minsmail.com
mintemail.com
minuteafter.com
minuteinbox.com
mipg.autos
mirai.re
miramaintenance.com
mirasync.tokyo
mirdifmaintenance.com
miros.cloud
missionbulldogs.org
misterpinball.de
mitico.org
mitrabisa.com
mitraprem.online
mitraprem.site
miucce.com
mivqento.store
miwacle.com
mixmail.site
mixzu.net
mizuhara.my.id
mji.ro
mjj.edu.ge
mjukglass.nu
mkda9884.top
mkeya.com
mkpfilm.com
mkql.autos
mkseiuuda.top
mkvesta.io.vn
mkvo.hair
mkzaso.com
ml8.ca
mlanm.online
mlgmail.top
mliok.com
mlumzmh.cn
mm.my
mm2flip.pw
mm5.se
mmaily.com
mmayl.com
mmcat.icu
mmdesign.work.gd
mmmggg0123.ccwu.cc
mmmo.us.ci
mmo.us.ci
mmo365.store
mmyuu.cn
mnode.me
mnvr.site
moakt.cc
moakt.co
moakt.com
moakt.ws
mobileninja.co.uk
mobilevpn.top
moblha.com
moburl.com
mochuangcheng.com
mockata.net
mockmyid.com
modirosa.com
modolku.store
moeri.org
mofu.be
mohmal.com
mohmal.im
mohmal.in
mohmal.tech
mohneeam.online
moimoi.re
mokondo.today
mokondoo.cyou
mokook.com
molabo.bond
moldind.help
molms.com
moltenminute.lol
momentics.ru
momoi.uk
momopifa.cc.cd
momroad.org
mona.edu.kg
mona.edu.pl
mona.edu.rs
monachat.tk
monadi.ml
monchu.fr
moncourrier.fr.nf
mondial.asso.st
monemail.fr.nf
moneypipe.net
monglung.space
mongrec.top
monity.top
monmail.fr.nf
monomoho.site
monopacket.com
monotensor.com
monumentmail.com
monyal.shop
moolee.net
moonapps.org
moondyal.com
moonfee.com
moonhuddle.cyou
moonikent.us
moonlitwares.shop
moonstarsun.shop
moonwake.com
mooo.com
moorgatecorp.net
moot.es
mopess.help
mora45ktil.io.vn
moravita.com
moreawesomethanyou.com
moreorcs.com
morriesworld.ml
morsin.com
moruzza.com
mossatelier.cfd
mosslandings.homes
mosswoodmissionhall.bio
motion.jo3.org
motique.de
motorcitymaintenance.com
motoscopo.online
mototoke.click
mountainregionallibrary.net
moutianwuliu.top
mowline.com
mox.pp.ua
moy-elektrik.ru
moyang303.de5.net
moza.pl
mozej.com
mp-j.ga
mp3oxi.com
mpk.ovh
mr-email.fr.nf
mr24.co
mrcheannko45k.io.vn
mriscan.live
mriscanner.live
mrizkifreelace.dpdns.org
mrnz.skin
mrotzis.com
mrphoto.org
mrvpm.net
mrvpt.com
msarra.com
msgos.com
msn-mail-free-1.dynv6.net
msn-mail-free-1092.dynv6.net
msn-mail-free-1268.dynv6.net
msn-mail-free-1522.dynv6.net
msn-mail-free-1659.dynv6.net
msn-mail-free-1750.dynv6.net
msn-mail-free-189.dynv6.net
msn-mail-free-1974.dynv6.net
msn-mail-free-1980.dynv6.net
msn-mail-free-2112.dynv6.net
msn-mail-free-2193.dynv6.net
msn-mail-free-2205.dynv6.net
msn-mail-free-2634.dynv6.net
msn-mail-free-2681.dynv6.net
msn-mail-free-3011.dynv6.net
msn-mail-free-3229.dynv6.net
msn-mail-free-3232.dynv6.net
msn-mail-free-3270.dynv6.net
msn-mail-free-33.dynv6.net
msn-mail-free-3312.dynv6.net
msn-mail-free-3373.dynv6.net
msn-mail-free-3414.dynv6.net
msn-mail-free-3622.dynv6.net
msn-mail-free-3632.dynv6.net
msn-mail-free-3737.dynv6.net
msn-mail-free-3812.dynv6.net
msn-mail-free-4062.dynv6.net
msn-mail-free-4088.dynv6.net
msn-mail-free-4151.dynv6.net
msn-mail-free-4290.dynv6.net
msn-mail-free-4304.dynv6.net
msn-mail-free-4411.dynv6.net
msn-mail-free-4518.dynv6.net
msn-mail-free-4640.dynv6.net
msn-mail-free-4718.dynv6.net
msn-mail-free-4868.dynv6.net
msn-mail-free-5064.dynv6.net
msn-mail-free-5162.dynv6.net
msn-mail-free-5184.dynv6.net
msn-mail-free-5198.dynv6.net
msn-mail-free-5402.dynv6.net
msn-mail-free-5415.dynv6.net
msn-mail-free-554.dynv6.net
msn-mail-free-5696.dynv6.net
msn-mail-free-5718.dynv6.net
msn-mail-free-5872.dynv6.net
msn-mail-free-6047.dynv6.net
msn-mail-free-6113.dynv6.net
msn-mail-free-6326.dynv6.net
msn-mail-free-6581.dynv6.net
msn-mail-free-6589.dynv6.net
msn-mail-free-6760.dynv6.net
msn-mail-free-678.dynv6.net
msn-mail-free-6877.dynv6.net
msn-mail-free-6883.dynv6.net
msn-mail-free-6906.dynv6.net
msn-mail-free-6943.dynv6.net
msn-mail-free-6959.dynv6.net
msn-mail-free-6981.dynv6.net
msn-mail-free-708.dynv6.net
msn-mail-free-7155.dynv6.net
msn-mail-free-727.dynv6.net
msn-mail-free-733.dynv6.net
msn-mail-free-7424.dynv6.net
msn-mail-free-7429.dynv6.net
msn-mail-free-7434.dynv6.net
msn-mail-free-7509.dynv6.net
msn-mail-free-7570.dynv6.net
msn-mail-free-7742.dynv6.net
msn-mail-free-7760.dynv6.net
msn-mail-free-8047.dynv6.net
msn-mail-free-810.dynv6.net
msn-mail-free-8131.dynv6.net
msn-mail-free-8282.dynv6.net
msn-mail-free-8582.dynv6.net
msn-mail-free-86.dynv6.net
msn-mail-free-8632.dynv6.net
msn-mail-free-8704.dynv6.net
msn-mail-free-8776.dynv6.net
msn-mail-free-8841.dynv6.net
msn-mail-free-890.dynv6.net
msn-mail-free-8952.dynv6.net
msn-mail-free-8986.dynv6.net
msn-mail-free-9002.dynv6.net
msn-mail-free-9061.dynv6.net
msn-mail-free-9121.dynv6.net
msn-mail-free-9173.dynv6.net
msn-mail-free-9224.dynv6.net
msn-mail-free-9313.dynv6.net
msn-mail-free-9368.dynv6.net
msn-mail-free-9382.dynv6.net
msn-mail-free-9444.dynv6.net
msn-mail-free-9536.dynv6.net
msn-mail-free-9587.dynv6.net
msn-mail-free-9597.dynv6.net
msn-mail-free-9649.dynv6.net
msn-mail-free-9734.dynv6.net
msn-mail-free-9921.dynv6.net
msn-mail-free-9990.dynv6.net
msn-mail-free-9998.dynv6.net
mspeciosa.com
msqatl.com
msrc.ml
msssg.com
msvw.skin
mswork.ru
msxd.com
mt2009.com
mt2014.com
mt2015.com
mtdalmshouse.fitness
mtdalmshouse.uk
mtdog.xyz
mtmdev.com
mtnewtoy.us
mtshop18.io.vn
muadaingan.com
muareview.com
muataikhoan.info
muathegame.com
muchomail.com
mucincanon.com
mudahmaxwin.com
mudonmaintenance.com
muehlacker.tk
muell.icu
muell.io
muell.monster
muell.xyz
muellemail.com
muellmail.com
muetop.store
mugadget.com
mui.cc.cd
mui.de5.net
mukn.skin
multicorse.com
mumm.beer
mummerlux.lol
muncloud.com
munik.edu.pl
munoubengoshi.gq
muonwhila.com
muralin-aja.com
muratec.eu.org
muratreis.icu
musiccode.me
musicflow.buzz
musiku.studio
mutant.me
mutudev.com
mvnofijm.asia
mvpmedix.com
mvrht.com
mvrht.net
mwalshabs.dev
mwarner.org
mwlp.skin
mwqj.xyz
mxclip.com
mxfuel.com
mxhquxyi.top
mxmm.hair
mxvia.com
mxwm.hair
my-pomsies.ru
my-teddyy.ru
my10minutemail.com
myairconpro.xyz
myamya.tech
mybitti.de
mycleaninbox.net
mycorneroftheinter.net
mycreativeinbox.com
myde.ml
mydefipet.live
mydemo.equipment
myecho.es
myemailboxy.com
myerly.com
myfixit.xyz
myfxspot.com
mygeoweb.info
mygoo.vip
myhochzeitsfilm.de
myhosrn.servehalflife.com
myindohome.services
myinfoinc.com
myinterserver.ml
mykickassideas.com
mylegendarygame.lol
myletters.online
mymail-in.net
mymail.infos.st
mymail90.com
mymaildo.kro.kr
mymailoasis.com
mymaily.lol
mymrxuyrd.top
mynes.com
mynetstore.de
mynoop.store
myntora.cfd
myopang.com
mypacks.net
mypartyclip.de
mypdj08.mywire.org
myphantomemail.com
mypk.beer
mysadfjwefwf.us.ci
mysamp.de
myself.fr.nf
myspaceinc.com
myspaceinc.net
myspaceinc.org
myspacepimpedup.com
myspamless.com
mystvpn.com
mysugartime.ru
mytemp.email
mytempemail.com
mytempmail.com
mythmarsh.me
mytrashmail.com
mywarnernet.net
myweblaw.com
mywrld.site
mywrld.top
myxentra.cfd
myzx.com
mzico.com
n1nja.org
n24n8x9.giize.com
n8.gs
na-cat.com
na3qxuk.kozow.com
naacpadvancement.org
naah.ru
naah.store
nabaxox.edu.pl
nabilalo.bond
nabomail.com
nabuma.com
nada.email
nada.ltd
nadalshebaservices.com
nagi.be
nailooong.site
naka.edu.pl
nakedtruth.biz
namdev-mail-01.bond
namdev-mail-01.cyou
namdevmail2.qzz.io
namenan.me
namewok.com
nangspa.vn
naniniva.com
nanonym.ch
nanopools.info
nanoskin.vn
naobk.com
naocan.org
napthex4.com
narrowment.com
narsub.online
narsub.shop
nashapoultryshop.com
naslazhdai.ru
natachai.me
natange.org.uk
nategetvpn.store
nationalgardeningclub.com
natronmaw.lol
natuanal.com
nautonk.com
navalcadets.com
naverapp.com
naverly.com
navermail.kr
navura.in
nawmin.info
naxx.dev
naylonksosmed.com
naymedia.com
nazisat.com
nbasweeps.com
nbmbb.com
nbskyhope.shop
nbspace.us
nbvrluhsh.top
nbzmr.com
nbzy.hair
ncfx.beer
ncien.com
ncleap.com
ndade.eu.cc
ndnphim.io.vn
ndut.pro
neatdaynote.com
neatdrape.cfd
necub.com
nefrilopantry.lol
negated.com
neghtlefi.com
neighborhoodtide.sbs
neko2.net
nekochan.fr
nekosan.uk
nemesfurl.lol
neoamc.xyz
neomailbox.com
neonbuzzline.buzz
neondropbudget.lol
neonorbitx.com
neosstudy.work
neotlozhniy-zaim.ru
neowd.com
nepwk.com
neroki.shop
nervmich.net
nervtmich.net
nesopf.com
nespf.com
nespj.com
nespressopixie.com
nestivopantry.lol
nestlynotes.com
net1mail.com
netcnet.uk
netcom.ws
netfusionhub.surf
netfxd.com
netgcp.online
nethercottventures.net
netherfieldvillagehall.co.uk
nethubmail.net
netmails.com
netmails.net
netn.top
netoiu.com
netricity.nl
netris.net
netviewer-france.com
networksolutionshk.asia
netzidiot.de
nevanata.com
nevermail.de
neverover.life
new-api.cc.cd
newaddr.com
newairconpro.xyz
newbpotato.tk
newbreedapps.com
newconnect.uk
newcoolfix.xyz
newdelhi.io.vn
newfilm24.ru
newgreenpath.org
newideasfornewpeople.info
newmail.top
newmano.store
newsteadabbeypartnership.org
newyork.io.vn
nexarisystems.online
nexarsh.store
nexarshop.store
nexentia.cfd
nexio.sbs
nexorabio.pro.vn
nexosphere.lifestyle
nexqoria.store
next.ovh
nextamcrepair.xyz
nextcoolrepair.xyz
nexthandyman.xyz
nextmail.info
nextpomi.dynv6.net
nextstopvalhalla.com
nextsuns.com
nexus-streams.online
nexushost.site
nexverseal.shop
nezdiro.org
nezid.com
nezuka.net
nezumi.be
nezzart.com
nfast.net
nfengwu.bond
nfkah.eu.cc
nfuo.makeup
nghienplus.io.vn
nghienplus.store
nguyendanhkietisocial.com
nguyenlieu24h.com
nguyentinhblog.com
nguyenusedcars.com
nh3.ro
nhienpv1.io.vn
nhmi1.com
nhmvn.com
nhoopmail.store
nhotv.com
nhungdang.xyz
niang-sfx.biz
nianshen09.help
nianshens.help
nice-4u.com
nice.qzz.io
nicebad.com
niceground.shop
nicemail.cc
niceminute.com
nichaoxing.cc
nick-ao.com
nickmxh.com
nicknassar.com
nicusaurelus.online
nigeriansincoventry.org
nightfood.studio
nightorb.com
nik.edu.pl
nikora.fr.nf
nimbacharity.com
nincsmail.com
nincsmail.hu
ninepacman.com
niprack.com
niseko.be
niulaibulai.me
niwave.shop
niwave.top
niwl.net
njwzzvmtin.my
nlpdy8m.ooguy.com
nm123.com
nm7.cc
nmail.cf
nnh.com
nnnetworks.com
nnot.net
nnoway.ru
no-spam.ws
no-trash.ru
no-ux.com
no2bullyingatwork.org.uk
nobleaccare.xyz
noblefacility.xyz
noblepioneer.com
nobugmail.com
nobulk.com
nobuma.com
noc5yva.theworkpc.com
noclickemail.com
nocp.ru
nocp.store
nodejs.uk
nodezine.com
noexpire.top
nogmailspam.info
noicd.com
noinspect.top
noizonicfoundation.com
nokdot.com
nokiamail.com
nolemail.ga
nolettersbox.com
nomail.cf
nomail.ga
nomail.pw
nomail2me.com
nomes.fr.nf
nomomail.com
nomorespamemails.com
nomorix.cfd
nonchalantresmita.biz
nondon.site
nondon.store
nongnue.com
nonspam.eu
nonspammer.de
nonze.ro
noodleparade.lol
nooploop.store
noopmail.com
noproposal.com
noref.in
noreply.fr
nori24.tv
norovpn.site
norseforce.com
northboveymeadow.business
northpinnacle.top
northsixty.com
northwindfinds.shop
norvanta.cfd
norwegischlernen.info
noship.shop
noshiper.pro
nospam.fr.nf
nospam.today
nospam4.us
nospamfor.us
nospamthanks.info
nosubcriber.shop
notboxletters.com
nothingtoseehere.ca
notif.me
notipr.com
notlettersmail.com
notmailinator.com
notrnailinator.com
notsharingmy.info
novacontigencia.xyz
novaemail.com
novahvaccare.xyz
novaprime.vip
novaspherelabs.store
novastrid.xyz
novasub.click
novyrix.cfd
now.im
nowhere.org
nowmymail.com
nowmymail.net
nowrouter.store
nowtopzen.com
nowyoudme1.cc.cd
noyavip.com
noyp.fr.nf
npobox.us
nproxi.com
nqmo.com
nrbs.me
nrehi.com
nriza.com
nrlord.com
ns01.biz
nsvpn.com
nsyncxy.com
nthrl.com
ntlhelp.net
ntto.us
nttoadmin2.us
nu9233b.theworkpc.com
nubbinferry.lol
nubescontrol.com
nucleant.org
nuknjkv.ooguy.com
nulla.de5.net
nullbox.asia
nullbox.info
nuoifb.com
nuox.eu.org
nurfuerspam.de
nut.cc
nutpa.net
nuts2trade.com
nv6ei2v.kozow.com
nvhrw.com
nvqt304.xyz
nwfa.hair
nwldx.com
nwrlr.org
nwytg.com
nwytg.net
nxdbxd.top
nxirad.online
ny7.me
ny7u9qr.kozow.com
nyasan.com
nyfhk.com
nygren-realty.com
nygrenrealty.com
nypato.com
nyrmusic.com
nyxmail.pro
nyxpanel.xyz
nyxstores.id
o2stk.org
o2y50o5.loseyourip.com
o326lav.kozow.com
o7i.net
oakon.com
oalsp.com
oasisclimate.xyz
obelion.cfd
obfusko.com
objectmail.com
obobbo.com
oborudovanieizturcii.ru
obxpestcontrol.com
ocbxpz3.camdvr.org
oceva.site
ochrecoursecapstone.lol
ochrepair.lol
octovie.com
oczt15m.kozow.com
odaymail.com
oddsparklist.lol
odeask.com
odem.com
odnorazovoe.ru
oebd.hair
oepia.com
oerpub.org
ofags.com
ofanda.com
officecombine.com
offshore-proxies.net
ofisher.net
ogcover.com
ogoplace.pro
ogprism.me
ogrencikredisi.org
ogzmail.com
ohaaa.de
ohgitu.me
ohi.tw
ohm.edu.pl
oida.icu
oiioii.email
oiioii.vip
oing.cf
okauq.store
okcdeals.com
okclprojects.com
okcx.edu.rs
okcxhssgk.top
okhko.com
okiae.com
okinawa.li
okrent.us
oku.ovh
oky.ovh
okzk.com
oldao.com
oldcrestgroup.net
oldhamgroup.net
oliespace.id
oliespace.site
olimp-case.ru
olipii.com
olisup.cyou
oliviadiffuser.store
oloh.ru
oloh.store
olypmall.ru
olzx.skin
omail.de
omail.pro
omanarts.com
omarnasrrr.com
omfg.run
omgheels.com
omkiujk.ddnsgeek.com
omnievents.org
omnilog.space
omnisent.cfd
omnivex.cfd
omonomon.shop
omtecha.com
onbap.com
one-mail.top
one-ml.com
one-sec-mail.site
one-time.email
one2mail.info
oneaircon.xyz
oneairconrepair.xyz
oneamcservice.xyz
oneclicksprout.click
onecoolrepair.xyz
onekisspresave.com
onelettersmail.com
onemail.host
onemuou.com
oneoffemail.com
oneoffmail.com
onestopacfix.xyz
onestopamcmaintenance.xyz
onestopduct.xyz
onetm-ml.com
onetm.jp
onetopclick.online
oneummahorg.uk
onewaymail.com
onheb.com
onionred.com
oniventa.cfd
onlatedotcom.info
onldm.net
online.ms
onlinecmail.com
onlineidea.info
onlyapp.net
onmailflare.com
onqin.com
ontasa.com
ontyne.biz
onwp6ved.icu
oohioo.com
ooioo.tech
oolus.com
oonies-shoprus.ru
oooooooo.store
oopi.org
oosln.com
oovk.ru
oovk.store
ooxxoo.asia
ooynib.com
ooyv.homes
opalinehouse.lol
opayq.com
opelkun.net
opemails.com
openagent.cfd
openavz.com
openclawskill.shop
opendns.ro
openedclaw.top
openmail.pro
openstudy.edu.pl
opentrash.com
openwrt.qzz.io
opihhushdjn.cyou
opmmedia.ga
opog.hair
opog.skin
oposite.org
opp24.com
opportunity-africa.com
optimaweb.me
optivex.cfd
opwebw.com
opxwbt.asia
oqgd.skin
oqmy.hair
oranek.com
oravantis.cfd
oravell.cfd
orbit25k.io.vn
orbitwhisper.buzz
orbitxhive.com
orbixacoa.com
orceqjqw.top
ordinaryamerican.net
ordite.com
oreidresume.com
orgmail.pro
orgmbx.cc
orimassage.com
oroki.de
oronny.com
orsbap.com
ortogenmail.com
orvellasleep.lol
orwpaztm.cfd
oryxhvacmaintenance.xyz
oryxmaint.xyz
oryxmaintenance.xyz
osaxadinhos.com.br
oshietechan.link
oshjr-24.xyz
osifixtech.com.mx
oskarstalbergcitygenerator.com
ospirun.com
ostahie.com
ostinmail.com
osxofulk.com
otherinbox.com
otmail.jp
otpku.com
ottsathi.store
ouchcloud.com
ouk.me
oupul8b1k.bond
oupul8b1k.cyou
ourklips.com
ourl.me
ourpreviewdomain.com
outdaremusicdevon.org
outlawspam.com
outlook.edu.pl
outlookapp.tech
outlooks.bond
outmail.win
ovbest.com
ovomail.co
ovpn.to
owdrcro.giize.com
owleyes.ch
owlpic.com
ownsyou.de
owo-mailteam.bond
owo-mailteam.cyou
owovo.site
owube.com
oxbridgeholdings.net
oxfo.edu.pl
oxmail.homes
oxopoha.com
oxvq.hair
oyisam.my
oynsuxe.ooguy.com
oyoa.hair
oyoa.skin
ozatvn.com
ozjp.skin
ozm.fr
ozsaip.com
ozvmail.com
ozyl.de
p-aac.top
p-banlis.ru
p-cctv.top
p-kk2.icu
p-ttz.top
p-y.cc
p0dl9ik.giize.com
p2bvz.cyou
p33.org
p3t8dyv.mywire.org
p6vvvok.mywire.org
p71ce1m.com
p94y7ff.camdvr.org
pa9e.com
pachilly.com
packiu.com
packwhistle.me
padue.app
pagamenti.tk
paharpurmim.ga
pakadebu.ga
palaze.cc
paldonanamansilolo.online
paliospiti.com
palmjebelaliservices.com
palmjumeirahservices.com
pamaweb.com
pamil.fr.nf
pancakemail.com
pandorasboxproductions.org
panlix.cloud
paperlanternly.cyou
papierkorb.me
paplease.com
papyrivajournal.lol
para2019.ru
paratrabajar.xyz
paris.edu.pl
parisdaily.fr
parlimentpetitioner.tk
parsitv.com
parthekio.live
parthxxtoasts.site
passeone.com
passeone.xyz
past-line.com
pastcrumbs.me
pastebitch.com
pastipremium.store
pastryofistanbul.com
patientlecadet.online
patity.com
patonce.com
patternplume.cfd
pavilionx2.com
pavoraplants.lol
pawobby.cfd
paxeluni.com
paxlys.com
paylaar.com
payofftrail.lol
payperex2.com
payspun.com
pazard.com
pazuric.com
pbhak.dev
pbis.beer
pbrg4fb.ooguy.com
pcaa.lol
pcbb.lol
pcdo.hair
pckage.com
pdf-cutter.com
pdftinker.me
pdmy.skin
pdood.com
pe.hu
peachlumin.beauty
peakac.xyz
peakairconfix.xyz
peakengineeringdubai.xyz
peakinbox.net
peakinstallations24x7.xyz
peaksystemsdubai.xyz
pearlairconrepair.xyz
pearlamcrepair.xyz
pearlrepairs.xyz
pebblepouch.shop
pecinan.com
pecinan.net
pecinan.org
pegoranest.lol
pelviro.sbs
pembrookgroup.net
pemoteme.online
pemoteusonourweb.online
pemoteusonourweb.sbs
pemoteusonourweb.site
pemoteusonourweb.store
penisgoes.in
penoto.tk
pepamail.com
pepbot.com
percyfx.com
pertera.com
peruss.biz.id
pesagilt.top
petalglimmer.beauty
petalhem.cfd
peterdethier.com
peterhe-ai.bond
petloca.com
petrzilka.net
pewpewpewpew.pw
pflege-schoene-haut.de
pfui.ru
pgxh.skin
phamay.com
phanmembanhang24h.com
phctool.com
philipdowney.com
phimib.com
phimteen.net
phmail.site
phmail.us
phone-elkey.ru
photo-impact.eu
photobrex.com
photomark.net
phpto.us
phucmmo.com
phuongnhicare.com
phuotngay.com
phuturemail.com
phyones.com
physcroenmail.com
physicaladithama.io
pi.vu
piaa.me
picdirect.net
pickuplanet.com
picturehostel.com
picturehostel.fr
picturehostel.org
picturehostel.store
pig.pp.ua
pigeonprotocol.com
pii.at
piki.si
pimpedupmyspace.com
pinehill-seattle.org
pingddns.net
pingir.com
pinkgreengenerator.me
pinnaclemeadow.top
pinpool.ai
pipemail.space
pipmmotube.store
pippoc.com
piscesbody.xyz
pisls.com
pitaniezdorovie.ru
pithu.org
pitiful.pp.ua
pivo-bar.ru
pivotylabs.pro
pixdd.com
pixelcroft.org
pixelgagnant.net
pixelrumble.buzz
pixiil.com
pixoledge.net
pizu.ru
pizu.store
pizuhdev.work
pizzajunk.com
pjjkp.com
pkday.eu.cc
pkdigitalmart.site
pkrj.hair
placebomail10.com
plainhomehub.com
plantporch.me
planworker.pro
platinumactech.xyz
platinumchiller.xyz
playasiafootball.xyz
playfine.com
pleasenoham.org
plenoryx.cfd
plexfirm.com
plexflux.app
plexolan.de
plhk.ru
pliz.fr.nf
ploae.com
ploki.fr
ploncy.com
plowcreek.org
pluffy.site
plugintonature.org.uk
plw.me
pmail.site
pnaz.skin
pngmender.me
pngrise.com
pntvipveo45k.io.vn
pnvipveo25k.io.vn
pobbofqd.top
poc4756bb.camdvr.org
pochtac.ru
poehali-otdihat.ru
pofmagic.com
pojok.ml
pokemail.net
pokemons1.fr.nf
pokiemobile.com
polaramccare.xyz
polarkingxx.ml
polarmaint.xyz
polccat.site
politikerclub.de
polkaroad.net
polvexar.space
polyfaust.net
polysolextcoin.cloud
pondmosaic.me
pongpong.org
ponp.be
pooae.com
poofy.org
pookmail.com
poolemethodists.org.uk
pooo.ooguy.com
poopiebutt.club
popcornfarm7.com
popcornfly.com
popesodomy.com
popgx.com
poplk.com
popol.fr.nf
porchpetal.homes
porjoton.com
porsh.net
porsilapongo.cl
portaltrendsarena.com
posdz.com
positivevoiceteesvalley.co.uk
posta.store
postacin.com
postbx.ru
postbx.store
postonline.me
poubelle-du.net
poubelle.fr.nf
poutineyourface.com
powerdea.me
powered.name
powerencry.com
powerscrews.com
powlearn.com
pox2.com
pozima.rest
pp-n6.top
pp-tw.cc
pp7rvv.com
pp9vdr0.ddnsfree.com
ppdf.cc
ppedu.pp.ua
ppetw.com
ppoo.ccwu.cc
pptrvv.com
pqoia.com
pratikmail.com
pratikmail.net
pratikmail.org
prazdnik-37.ru
prc.cx
predatorrat.cf
predatorrat.ga
predatorrat.gq
predatorrat.ml
predatorrat.tk
premiapp.com
premieragents.net
premieramcpro.xyz
premierhvacservice.xyz
premierr.site
premigu.co
premirum.shop
premium-mail.fr
premiumapk.store
premiumcrome.site
premiuminternet.site
premiuminternetvpn.xyz
premiumonebd.store
premiumsigma.shop
premsy.net
prestige-leadership.org
prestore.space
pretreer.com
pricegh.com
pricegh.fun
pride-worldwi.de
primabananen.net
primalhigh.click
primeacmaintenance.xyz
primeamcpro.xyz
primebulidv1.uk
primehvacpro.xyz
primejetnet.com
primemaint.xyz
primeorchard.top
primered.shop
primtech.cn
prin.be
printz.site
prismballlabyrinth.lol
prisonity.com
privacy-mail.top
privacy.net
privacyshield.cc
privatdemail.net
privmail.edu.pl
privo.edu.pl
privy-mail.com
privy-mail.de
privymail.de
priyo-mail.com
priyo.edu.pl
priyo.ovh
priyo.site
priyoemail.site
priyomail.in
priyomail.net
priyomail.top
priyomail.uk
priyomail.us
priyor.com
priyp.com
prkmail.xyz
pro-tag.org
pro5g.com
procontract365.xyz
procrackers.com
productmm.shop
profast.top
progarhoud.xyz
proguidex.com
prohade.com
prohisi.store
projectcl.com
promailt.com
promptpebble.click
promudon.xyz
promx.cc
promyvia.cfd
proprietativalcea.ro
propscore.com
prorises.com
prosbarsha.xyz
prosdeira.xyz
prosdubaiuae.xyz
prosemaar.xyz
prosmirdif.xyz
prosocial.io.vn
prossportshub.xyz
protectsmail.net
protempmail.com
protonza.com
prout.be
proveity.com
prowashquick.xyz
prowashsameday.xyz
proxy-gateway.net
proxymail.eu
proxyparking.com
prp-ppdt.app
prtnx.com
prtshr.com
prtz.eu
psai.run.place
psh.me
psles.com
psnator.com
psoxs.com
ptct.net
ptncereio.com
ptnstudio.vn
ptsculure.com
puabook.com
puffiqo.store
puglieisi.com
puji.pro
pulse25k.io.vn
pulsix.pw
pumpoly.com
punchbagartgallery.org.uk
punkass.com
punkproof.com
puppetmail.de
purcell.email
pureamcrepair.xyz
pureheart.org.uk
purelogistics.org
purerepairs.xyz
purifyzed.org
purmuttad.com
pursip.com
pushcom.store
pusmail.com
pussport.com
put2.net
puttanamaiala.tk
putthisinyourspamdatabase.com
puxa.top
puzzlebirch.me
puzzledotter.lol
pvnmax.space
pwpwa.com
pwrby.com
pwx129.love
pxlys.com
pyrathornchambers.lol
pyrosenex.cfd
pyskillsgame.com
pyxis.web.id
pyxisaja.my.id
pyxisdev.my.id
pyxislearn.web.id
pyxium.my.id
q06htej.ddnsfree.com
q0y5ffo.kozow.com
q1zx2zj.camdvr.org
q7qipaa.kozow.com
qabq.com
qacmjeq.com
qagk.hair
qaondqs.loseyourip.com
qasti.com
qavexo.site
qazaxmj.theworkpc.com
qbfree.us
qc.to
qcai.skin
qcgmtzhzh.top
qd.je
qd28max.eu.cc
qdoit.com
qejjyl.com
qentic.shop
qeurtor.com
qevnaro.store
qexvhz.com
qfnt.skin
qg9flboa.icu
qhgs.com
qi3hav9.mywire.org
qiang66.ccwu.cc
qibl.at
qiott.com
qipmail.net
qiq.us
qisdo.com
qisoa.com
qiuvision.com
qjwlaaa.giize.com
qkwv.skin
qkxm.skin
qlbz.hair
qlhub.org.uk
qlto.hair
qlvnux.asia
qmrbe.com
qodiq.com
qoika.com
qopow.com
qoq.indevs.in
qpdm.beer
qq.my
qqcomeback.me
qrduwpak.asia
qrmason.me
qrt8e6v.ddnsfree.com
qrxs6eh.giize.com
qrzzq7z.ooguy.com
qsl.ro
qsmail.cc.cd
qsuo.uno
qtum-ico.com
quadrafit.com
quantorynexus.space
quantumeridian.site
quarvex.cfd
queenstonegroup.net
quentavo.cfd
questtechsystems.com
quick-mail.cc
quickaircontech.xyz
quickdrop.buzz
quickemail.info
quickgesture.click
quickinbox.com
quickmail.nl
quicksend.ch
quietdetour.me
quillet.eu
quillnestreading.lol
quillrelay.lol
quinz.me
quipas.com
quixentra.cfd
qukv.skin
quml.skin
quorixia.cfd
ququb.com
qvcq.skin
qvmao.com
qvttclass.us
qvwi.skin
qvy.me
qweasd123.cc.cd
qwertyhandsome.net
qwezxc321.cc.cd
qwickmail.com
qydxproapi.store
qytechs.cn
qzueos.com
r2money.io.vn
r4nd0m.de
r8cri1k.theworkpc.com
ra3.us
rabin.ca
rabiot.reisen
rabitex.com
racaho.com
rackabzar.com
racovor.com
radioastronomynet.com
rael.cc
rael.us
raelkorea.com
raetp9.com
rafiv2ray.xyz
rainbib.co.uk
rainbowly.ml
rajaiblis.com
raketenmann.de
raleigh-construction.com
rallywisp.me
ramcen.com
ramenmail.de
ramin200.site
ramizan.com
rancidhome.net
randol.infos.st
randomail.io
randomail.net
rankme.site
rapidairconservice.xyz
rapidcleangulf.xyz
rapidcoolfix.xyz
rapidcoolmaintenance.xyz
rapidducting.xyz
rapidefr.fr.nf
rapidinstallations365.xyz
rapidrambler.me
rapplo.com
rapt.be
raqid.com
ravavo.bond
ravc.beer
ravensholme.net
raveqxon.blog
raveqxon.store
rawr.foo
rax.la
raxtest.com
rayrayactive.com
razemail.com
razeny.com
razuz.com
rbb.org
rbmz.beer
rbs1.xyz
rc38643.ddnsfree.com
rcasd.com
rccgmanifestinghisglory.co.uk
rcpt.at
rdklcrv.xyz
rdlt0hi.mywire.org
rdsekaunx.top
re-gister.com
reacc.me
reality-concept.club
realize.edu.pl
reallymymail.com
realmail.co
realman.mywire.org
realmka.io
realquickemail.com
realseek.xyz
realtyalerts.ca
reapsa.com
reason.edu.pl
rebates.stream
receiveee.com
recipeforfailure.com
reclameaqui.services
recode.me
reconmail.com
recyclemail.dk
redbiodiesel.com
redfeathercrow.com
redi.fr.nf
rednotecreatoracademy.art
redproxies.com
reelpicnic.me
reestore.site
refblogs.com
refk.site
reftoken.net
regapts.com
regbypass.com
regexquill.me
registermc.online
regspaces.tk
regvippro.site
reimondo.com
rejectmail.com
rejo.technology
rekaer.com
relayne.top
reliable-mail.com
relicnacrecacaoplanner.lol
relieve.us.ci
remahankerupuk.com
remai.freeddns.org
remail.cf
remail.ga
remarkable.rocks
remind.edu.pl
remote.li
remoteflyer.co.uk
remraammaintenance.com
rensumo.top
rentaen.com
rentop.asia
renvotra.cfd
renydox.com
reovipvpn.top
repairannual365.xyz
repairgarhoud.xyz
repairsjumeirah.xyz
repairsolutionsae.xyz
repairssportshub.xyz
replyloop.com
reportfresh.com
reptilegenetics.com
resgedvgfed.tk
resmso.com
restorationchurchtv.com
resumeforest.cn
reusable.email
reusecomputers.site
reverendneedham.co.uk
reviewfood.vn
revolvingdoorhoax.org
rewermail.com
rexabot.com
rexmoo.ccwu.cc
rexornge.net
rexornge.site
reymaticx.com
rezalabs.shop
rezato.com
rezeptegesunde.com
rf.gd
rfc822.org
rfods.tech
rfzpnrbpv.top
rgbeastcomputers.site
rgwdomb.theworkpc.com
rhalmshouse.church
rhalmshouse.co.uk
rhyta.com
riazra.bond
ricardo0911.xyz
richfinances.pw
riddermark.de
riffproductions.co.uk
rifkian.ga
rifqysaputra.dev
rikka0612.site
rilzz.store
rimshacooking.site
rinseart.com
riposh.shop
rippb.com
ripplebrief.buzz
risinggirl.co.uk
risingsuntouch.com
riski.cf
risma.mom
risu.be
riwutz-gmail.com
rjzh8vf.giize.com
rklips.com
rkomo.com
rkzpcx.top
rm2rf.com
rma.ec
rmmr.fun
rmqkr.net
rnailinator.com
rniz667.mywire.org
rnmut8pudgj0ikregqx6.dynv6.net
rnvvpn.store
ro.lt
robertspcrepair.com
roborena.com
robot-mail.com
robothandcook.cfd
robustq.com
rodhazlitt.com
roguemaster.dev
roiv.hair
rollindo.agency
ronete.com
ronger.cfd
ronghsng.buzz
ronnierage.net
roomplumeroutine.lol
rootfest.net
roratu.com
roroki.cn
rosebearmylove.ru
rosella.my.id
rosequartzglow.beauty
rotaniliam.com
rotherhamcorp.net
rotomails.co.uk
rotomails.com
rouflav.com
route64.de
routerboardvietnam.com
rover.info
rovexani.store
rowdydow.com
rowe-solutions.com
roweryo.com
royal.net
royalairconservice.xyz
royalcoolair.xyz
royaldoodles.org
royalmarket.life
royalpriesthoodagc.org.uk
royalrepairs.xyz
royalthermo.xyz
royandk.com
roybl.com
rppkn.com
rr.nu
rshz.hair
rsvhr.com
rteet.com
rtrobinsbequest.org.uk
rtrtr.com
rtskiya.xyz
rua.pp.ua
rudymail.ml
ruinique.tech
rukiaops.me
rulersonline.com
rulp.skin
rumahweb.site
rumgel.com
runcubesapps.id
runi.ca
runlop6.ooguy.com
runpebble.me
rupayamail.com
ruru.be
rustydoor.com
rustyload.com
ruu.kr
ruutukf.com
rvb.ro
rvhx.hair
rvneous.com
rw1aifc.camdvr.org
rweebz-mail-1.online
rwstatus.com
rwxsxnomo.top
rxinai.com
rxs9.cn
rygel.infos.st
rynetvpn.site
ryteto.me
ryuu.codes
ryuucn.com
ryyr.ru
ryyr.store
rzbal.xyz
s-mail.social
s-mdg.top
s0ny.net
s1q59z82q.top
s33db0x.com
s3cmt5w.kozow.com
s3k.net
s40vwj8.camdvr.org
s4sfoundation.org.uk
s8gz4ay.kozow.com
sabrestlouis.com
sackboii.com
sad23321adja.cn
sada-sd.cc
saddope.lol
sadfg.indevs.in
sadrain.shop
sads-ads-awe.top
saeoil.com
safaat.cf
safeamcpro.xyz
safermail.info
safersignup.de
safetymail.info
safetypost.de
sagametour.com
sageoutfitters.top
saharanightstempe.com
sahildash.dev
sahmorareads.lol
sailmail.io
saisonhama.shop
sajutadollars.com
sakoonthroughcancer.com
sakurapink.top
salakoais.shop
saleis.live
salmeow.tk
sam1.eu.org
samaltour.site
samaritanfamilyfoundation.com
samblogs.nett.to
samblogs.zone.id
sampsave.tech
samsclass.info
samsung-gmail.com
samvix.life
sandcars.net
sandduct.xyz
sandelf.de
sandwhichvideo.com
sanfinder.com
sanfnge.run
sanfnges.cc
sanim.net
sanstr.com
saovangtiles.site
sappisi.com
sarawakreport.com
sast.ro
sasukiez.shop
sateayambento.com
satinfern.beauty
satisfyme.club
satorix.id
satukosong.com
saturrshop.uk
saungadaid.pro
sausen.com
save4now.com
savemydinar.com
savests.com
say0.com
saynotospams.com
sayverfox.com
scamlantern.me
scatmail.com
scatterteam.com
scay.net
scentlilt.me
schachrol.com
schafmail.de
schemastash.me
schmeissweg.tk
schrott-email.de
scook.cfd
scottcoffman.net
scottni.com
scpulse.com
scribito.de
scrsot.com
sd3.in
sdbbs.cc
sdhaiok.eu.cc
sdi5mon.ooguy.com
sdj.fr.nf
sds-awe.top
sdsfre.blog
sdvft.com
sdvgeft.com
sdvrecft.com
seamandstory.cfd
search4gpt.com
seasonofgrace.org
seaworld.asia
sebbcn.net
secmail.pw
secretemail.de
secure-mail.biz
secure-mail.cc
secured-link.net
securehost.com.es
securitybot.online
sedekah-mudah.com
seduck.com
seedancespace.shop
seedcorn.foundation
seedspeed.site
seekapps.com
seekjobs4u.com
sehier.fr
sejaa.lv
sekotong.store
selaciptama.com
seler25k.io.vn
selfdestructingmail.com
selfdestructingmail.org
selftrak.fit
selltub.com
selltub.me
seman.edu.kg
semester.bond
send22u.info
send4.uk
sendapp.uk
sendfree.org
sendgrid.ovh
sendingspecialflyers.com
sendnow.win
sendo.dedyn.io
sendo.giize.com
sendokai.click
sendos.fr.nf
sendos.infos.st
sendspamhere.com
sengkuni.dedyn.io
sengkuni.qzz.io
sengkuni.xx.kg
senseless-entertainment.com
sentra-premium.com
senvas.me
senyan.fun
seosnaps.com
seqerc.com
serbaprem.store
serbaserbisoftware.site
serenamaintenance.com
serenith.cfd
server.ms
servicee.es
servicenadalsheba.xyz
services391.com
servicesalquoz.xyz
servicesdso.xyz
servicesmeydan.xyz
serviceszabeel.xyz
servicetilal.xyz
servicetr.me
sesasdl.top
setxko.com
severnday.us
sevopay.com
sewink.my.id
sex520.eu.org
sexforswingers.com
sexfrancecute.lol
sexfrancecute.tattoo
sexfrancecute.xyz
sexical.com
sexyalwasmi.top
sexymeowers.site
sexymeowers.space
sexymeowers.store
sexymeowers.xyz
sfacg.org
sfolkar.com
sfr09g1.camdvr.org
sgatra.com
sgm.ovh
shaceng.biz.id
shaceng.my.id
shadap.org
shaguaaini.click
shahabnoor.org
shalar.net
shanhaijuli.sbs
sharebot.net
sharedmailbox.org
sharedwillow.sbs
sharkfaces.com
sharklasers.com
sharpairconcare.xyz
sharpaircool.xyz
sharpfreon.xyz
sharpmaint.xyz
shchiba.uk
sheerid.top
sheinup.com
shelfsonnet.me
shengxia.asia
sherazhaider.com
sheryli.com
shhmail.com
shhuut.org
shieldedmail.com
shieldemail.com
shiftmail.com
shiita12.com
shipfromto.com
shiphazmat.org
shipping-regulations.com
shippingterms.org
shiptudo.com
shiro-alice.live
shitaway.tk
shitmail.de
shitmail.me
shitmail.org
shitty.email
shizuku-lulu.love
shkele.cyou
shmavje.mywire.org
shmeriously.com
shopaccmmo.com
shopbantkclone.com
shopcreative.cc
shopempva11.com
shopld.linkpc.net
shopprimeaccounts.com
shopvipduzk666.shop
shopvipduzk6868.shop
shopxda.com
shopy.club
shortmail.net
shortweb.live
shotmail.ru
showslow.de
shrib.com
shuelder.com
shut.name
shut.ws
shxwonew.xyz
si1ver.xyz
siap-sepuh.com
sibafo.asia
siberpay.com
siby9w6.loseyourip.com
sicmg.com
sidelka-mytischi.ru
sidement.com
sidlabs.site
sidneymichaelpoland.travel
sidramaintenance.com
siempre.gratis
sifan077.cc.cd
siftportal.ru
sig.de5.net
signalxp.com
signsoflife.org.uk
sihanoma.store
sika3.com
sikux.com
silenceofthespam.com
silentmail.ccwu.cc
siliwangi.ga
silvaron.cfd
silveraircool.xyz
silvercoin.life
silverleafgroup.net
sim-simka.ru
sim-sppg.com
simaenaga.com
simoka.sbs
simplecoolmaintenance.xyz
simpleducting.xyz
simplefreon.xyz
simpleitsecurity.info
simranaitech.space
sin.cl
sinaite.net
sind-hier.com
sind-wir.com
sindhier.com
sindwir.com
sinema.ml
sinfiltro.cl
singapore.edu.pl
singlespride.com
sinnlos-mail.de
sino.tw
sinorto.com
siperer.online
siroja.top
siteinfox.com
sitemaplark.me
siteposter.net
situsbebas.com
sitwelltownlands.org.uk
six25.biz
sixoplus.com
sizzlemctwizzle.com
sjuaq.com
sjusngde.info
sk-ai.eu.cc
skeefmail.com
skibidimaill.cfd
skingkong.com
skrak.com
skrhqfnya.top
skrx.tk
sky-inbox.com
sky-ts.de
skyemails.app
skyemails.tech
skyforte25k.io.vn
skygazer42.cn
skygazerhub.com
skyhope666.icu
skyhope666.shop
skyhope666.xyz
skyhopenb.shop
skyhopenb.xyz
skyhopenba.shop
skyhopetw.xyz
skyhopewd.xyz
skyhopewdf.xyz
skynet.infos.st
skyrt.de
skyserver.cyou
skytopway.com
slapsfromlastnight.com
slaskpost.se
slave-auctions.net
sleepyplatypus.lol
slimirin.com
slippery.email
slipry.net
sliverkeigo.fun
slopsbox.com
slotbeer.com
slothmail.net
slowpokerfrance.eu
slowpokerfrance.fr
slowpokerfrance.org
slowpokerfrance.store
slushmail.com
slushpools.cloud
sluteen.com
sly.io
slyouthuk.org
smaau.com
smailpro.com
smailwork.com
smakit.vn
smallker.tk
smapfree24.com
smapfree24.de
smapfree24.eu
smapfree24.info
smapfree24.org
smartaccare.xyz
smartamccare.xyz
smartannualquick.xyz
smartcooltech.xyz
smartemailbox.co
smartfixgulf.xyz
smartnator.com
smartsolutionsfast.xyz
smarttalent.pw
smarttickethub.com
smashmail.de
smell.sbs
smellfear.com
smellrear.com
smellypotato.tk
smeux.com
smevzoli.icu
smkanba.com
smncloud.com
smpcharity.co.uk
smpnegeri4-pwt.my.id
smtp.id.vn
smtp.io.vn
smtp99.com
smwg.info
smykwb.com
snakebutt.com
snakemail.com
snapbx.com
snapcanvas.click
snapmail.cc
snapmail.site
snapmail.xyz
snapwet.com
sneakmail.de
snece.com
sneydgreen-communityhall.co.uk
snpmail.fun
sobhahartlandservices.com
soc123.net
social-mailer.tk
socialfurry.org
socialist.sbs
sociallymediocre.com
socialpulse.casa
socialtrash.online
sociefan.com
soco7.com
socoori.com
sofia.re
sofimail.com
sofort-mail.de
sofortmail.de
sofrge.com
softbank.id
softdailyguide.com
softkey-office.ru
softlitceg.com
softpls.asia
sogetthis.com
sohai.ml
sohus.cn
soioa.com
soisz.com
solar-impact.pro
solarnyx.com
solarunited.net
solarunited.org
solenox.cfd
soleoddity.me
solerbe.net
solidairconpro.xyz
solimoddin.online
solkill.store
solquira.cfd
solvemail.info
solventtrap.wiki
somadethcdk.site
somelora.com
somervillepartners.net
somestoneair.shop
somoj.com
son2d.site
songsan.business
songsign.com
soniot.fr
soniot.info
soniot.online
soniot.store
sonjj.edu.pl
sonl192.theworkpc.com
sonny.tk
sonphuongthinh.com
sonrusu.com
sonshi.cf
soodmail.com
soodomail.com
soodonims.com
soombo.com
soon.it
soscandia.org
soson.shop
soul-association.com
soundattic.me
southai.bond
southdubaimaintenance.com
southeastessexanimal.uk
soyboy.observer
sozenit.com
spacebazzar.ru
spacehotline.com
spacework.top
spacexyz.space
spacezin.space
spam-be-gone.com
spam.care
spam.ceo
spam.la
spam.org.es
spam.su
spam4.me
spamail.de
spamarrest.com
spamavert.com
spambob.com
spambob.net
spambob.org
spambog.com
spambog.de
spambog.net
spambog.ru
spambooger.com
spambox.info
spambox.me
spambox.org
spambox.us
spamcero.com
spamcon.org
spamcorptastic.com
spamcowboy.com
spamcowboy.net
spamcowboy.org
spamday.com
spamdecoy.net
spamex.com
spamfellas.com
spamfighter.cf
spamfighter.ga
spamfighter.gq
spamfighter.ml
spamfighter.tk
spamfree.eu
spamfree24.com
spamfree24.de
spamfree24.eu
spamfree24.info
spamfree24.net
spamfree24.org
spamgoes.in
spamherelots.com
spamhereplease.com
spamhole.com
spamify.com
spaminator.de
spamkill.info
spaml.com
spaml.de
spamlot.net
spammer.fail
spammotel.com
spammy.host
spamobox.com
spamoff.de
spamok.com
spamsalad.in
spamsandwich.com
spamslicer.com
spamsphere.com
spamspot.com
spamstack.net
spamthis.co.uk
spamthis.network
spamthisplease.com
spamtrail.com
spamtrap.ro
spamtroll.net
spamwc.cf
spamwc.ga
spamwc.gq
spamwc.ml
sparkletoc.com
sparxautomationhub.store
speak2all.com
speaknow.org.uk
specialneedscircle.co.uk
speedgaus.net
speedlooking.fun
sperma.cf
spicysoda.com
spiedemtion.store
spikio.com
spindl-e.com
spinly.net
splitparents.com
sponserme.store
spoofmail.de
sportcornwall.org
sportrid.com
sportscitymaintenance.com
sportsfunlifestyle.org
spotiy.site
spotlightdiary.com
spr.io
spritzzone.de
sproutassembly.sbs
spruzme.com
spurglaze.lol
spybox.de
spymail.com
spymail.one
square32o.com
squizzy.de
squizzy.net
srame.com
sroff.com
sry.li
srzi.makeup
ss0qw9a.ddnsfree.com
ssanphone.me
ssi-bsn.infos.st
sslglance.me
ssoia.com
sssig.one
sssvcv.uno
stableharvest.bond
stacys.mom
stanfordujjain.com
star-fish.org.uk
starbalance.site
starcheck.in
stardust-2.store
starlight-breaker.net
starlight.store
starmail.net
starnlink.com
starpower.space
startfu.com
startkeys.com
statdvr.com
stathost.net
statiix.com
stayhome.li
stc-88.com
steadyhabithub.com
steam-area.ru
steam-coin.com
steambot.net
steel4work.io.vn
stepsofhope.co.uk
sterlingpointco.com
stexsy.com
stgodanang.com
stinkefinger.net
stomatogomail.ru
stoneground.shop
stonesinwater.com
stop-my-spam.cf
stop-my-spam.com
stop-my-spam.ga
stop-my-spam.ml
stop-my-spam.pp.ua
stop-my-spam.tk
stopspam.app
storebanme.com
storegmail.net
storiesonthestreet.org
storiqax.top
storj99.com
storj99.top
storybuddies.online
storyloom.lol
stpaulsgrammaralumniusa.org
stravico.cfd
strayhood.org
streamingku.live
streamtv.biz.id
streamwolf.store
streetwisemail.com
stripesway.lol
stromox.com
strongairconpro.xyz
stronghvactech.xyz
strongmaintenance.xyz
strongthermo.xyz
stuckmail.com
student.nyc.mn
studio.jo3.org
studio.publicvm.com
studyhub.edu.pl
stuffmail.de
stufmail.com
stumpfwerk.com
stylist-volos.ru
su.cloudns.biz
suarj.com
submic.com
submitreports.com
substoretools.com
substoretools.site
substoretools.store
suburbanthug.com
suckmyd.com
sudern.de
sueshaw.com
suexamplesb.com
suft.autos
suftwari.com
sugarloafstudios.net
suhasmedam.com
suioe.com
sumberakun.com
summitamc.xyz
summitcabin.top
summitcare24x7.xyz
summitcare365.xyz
summitcoolcare.xyz
summitcoolservice.xyz
summitfacility.xyz
summitrepairquick.xyz
summitworksgulf.xyz
sunlitcircle.cyou
sunmoonlight.shop
sunnysill.homes
sunstarmoon.shop
suntuy.com
sunvaultreader.lol
super-auswahl.de
super.lgbt
superblohey.com
superbowlstarttime.org
supergreatmail.com
supergrok.site
supermailer.jp
superplatyna.com
superrito.com
supersave.net
superstachel.de
superti4r.dev
superyp.com
supplementsdiary.com
supplementwiki.org
supportorganization.online
supporttc.com
surbitonnewlifebaptist.com
sureaircon.xyz
surecoolrepair.xyz
suremail.info
suryain.app
sushisalmon.online
sustainablecitymaintenance.com
sute.jp
svetims.com
svgmend.me
svip520.cn
svip888888888.com
svipcun.eu.org
svk.jp
svlg.hair
svvf.hair
svxr.org
swagpapa.com
swap.name.ng
swapagrawal.work.gd
sweetberry.online
sweetpotato.ml
sweetxxx.de
swi4jut.ddnsfree.com
swift-mail.net
swift10minutemail.com
swiftcroft.org
swifthvacmaintenance.xyz
swiftmaintenancegulf.xyz
swiftwashdxb.xyz
swissokalmo.org.uk
swsdz.com
sx227.top
sx235.top
sx697.top
sx856.top
sx872.top
sx882.top
sx992.top
sydney.edu.pl
syecna9.ooguy.com
syinxun.com
sylentha.cfd
sylnetdns.site
sylnetgcp.site
sylnetgcp.top
sylnetx1.top
sylvannet.com
symphonyresume.com
synarca.com
syncax.com
synovaris.cfd
syntheradynamics.site
syosetu.gq
sysout.cloud
sytchampton.directory
sytchamptoncc.co.uk
syujob.accountants
sz345p7.loseyourip.com
szerz.com
szxcfagah.online
t15ippy.giize.com
t1mo.net
t2d9n0j.ooguy.com
t2t.email
t6s7.top
t7sqtao.giize.com
t8xieb2.kozow.com
tabmender.me
tacomail.de
tafmail.com
tafnsxo.ooguy.com
tafoi.gr
tagara.infos.st
taglead.com
tagmymedia.com
tagyourself.com
taikhoankiro.pro
taimb.com
taischaves.com
tako.skin
talemarketing.com
talkinator.com
talkmatrix.study
talkup.sbs
talmetry.com
tamo.my.id
tamthomca.click
tamttts.com
tandlplith.se
tanlanav.com
tanpony.com
tanukis.org
tanvo.online
taobudao.com
taohucom.store
taojingrun.online
taomail.web.id
tapchicuoihoi.com
taphear.com
tapi.re
tapparade.click
tarasbest.xyz
tartinemoi.com
tarzanmail.cf
taseek.cc.cd
taseek.top
tasselnudge.xyz
tasselsway.lol
tastmemail.com
tastrg.com
tatadidi.com
tatsu.uk
taugr.com
taukah.com
tavluniq.store
taxibmt.com
taxibmt.net
taymonera.de
tb-on-line.net
tbgroupconsultants.com
tbr.fr.nf
tbterqwzv.top
tcwlm.com
tcwlx.com
tdtda.com
teambunnyfoundation.org.uk
teamnewmexico.org
teamtitan.co
tech2grow.io.vn
tech69.com
techblast.ch
techcitywalk.xyz
techcyber.shop
techdubaicreek.xyz
techemail.com
techgroup.me
techjaddaf.xyz
techlhj.email
technoproxy.ru
techsdamachills.xyz
techsdifc.xyz
techsdubai.xyz
techsfestivalcity.xyz
techsgarhoud.xyz
techstecom.xyz
techstilal.xyz
techtecom.xyz
techusa.org
teerest.com
teewars.org
tefl.ro
tehillahpraise.uk
teihu.com
telecomix.pl
teleg.eu
telegmail.com
teleworm.com
teleworm.us
teliedge.com
teligmail.site
telimail.online
tellos.xyz
telos.lat
telvetto.com
temailz.com
tembusselalu.biz.id
tembusselalu.my.id
teml.net
temp-email.de5.net
temp-link.net
temp-mail-free.dedyn.io
temp-mail-free.dynv6.net
temp-mail.best
temp-mail.cfd
temp-mail.com
temp-mail.de
temp-mail.edu.rs
temp-mail.freeddns.org
temp-mail.gg
temp-mail.lol
temp-mail.now
temp-mail.org
temp-mail.pp.ua
temp-mail.ru
temp-mailer.dynv6.net
temp-mails.com
temp.skymeshdynamics.com
temp1month.icu
tempail.com
tempalias.com
tempblockchain.com
tempe-mail.com
tempebossok.my.id
tempemail.biz
tempemail.co
tempemail.co.za
tempemail.com
tempemail.de
tempemail.net
tempemail.nyc.mn
tempemailgen.com
tempemaill.com
tempemailo.org
tempestme.com
tempfastmail.com
tempinbox.co.uk
tempinbox.com
tempmail.at
tempmail.au
tempmail.best
tempmail.cc
tempmail.cloud
tempmail.cn
tempmail.co
tempmail.de
tempmail.email
tempmail.eu
tempmail.id.vn
tempmail.ing
tempmail.io.vn
tempmail.it
tempmail.ninja
tempmail.plus
tempmail.pp.ua
tempmail.us
tempmail.vip
tempmail.world
tempmail.ws
tempmail101.com
tempmail2.com
tempmail5.com
tempmaildemo.com
tempmailer.com
tempmailer.de
tempmailer.net
tempmailfree.net
tempmailnow.io
tempmailo.com
tempmailr.com
tempmails.net
tempmailto.com
tempmailyo.org
tempomail.fr
tempomail.org
tempomailo.site
temporalemail.org
temporam.com
temporam.online
temporam.xin
temporam.xyz
temporarily.de
temporarioemail.com.br
temporarly.com
temporary-mail.net
temporaryemail.dpdns.org
temporaryemail.net
temporaryemail.us
temporaryforwarding.com
temporaryinbox.com
temporarymailaddress.com
tempp-mails.com
temppppo.store
tempr.email
tempsky.com
temptami.com
tempthe.net
tempymail.com
tenhub.uk
tenmin.app
tensi.org
tenull.com
ternaklele.ga
terre.infos.st
test-infos.fr.nf
test1byali.cfd
testore.co
testudine.com
tetestebu.online
tevstart.com
texify.online
textpivot.me
tfbnw.asia
tfbnw.id.vn
tfbnw.in
tfbnw.info
tfbnw.io.vn
tfbnw.tech
tfbnw.xyz
tfcn.beer
tffv4a3.kozow.com
tgduck.com
tgmaiss.xyz
tgnm.hair
tgoj.skin
thaihp.net
thaitudang.xyz
thalarex.cfd
thameschamberorchestra.co.uk
thanhnhontienbao.com
thanksnospam.info
thankyou2010.com
thaotri.com
thatim.info
thc.st
thdfyrg.top
the23app.com
theaviors.com
thebearshark.com
thebest73.shop
theboys.cyou
thecarinformation.com
thechildrensfocus.com
thecity.biz
thecloudindex.com
thecwf.co.uk
thediamants.org
thedirhq.info
thedorsetcarershub.org
theducting.xyz
theeyeoftruth.com
thefixit.xyz
thegrampians.net
thehjhvj.ink
thejenkins.net
thejoker5.com
theking.id
thelakesmaintenance.com
thelifecentre.org.uk
thelightningmail.net
thelimescommunitygarden.org
thelimestones.com
themailer.de
thembones.com.au
themccarneyfoundation.co.uk
themegreview.com
themostemail.com
thereddoors.online
theroyalweb.club
thescrappermovie.com
these.cc
theshahnazfoundation.com
thespamfather.com
thespringsmaintenance.com
theteastory.info
thetechnext.net
thevalleymaintenance.com
thevillamaintenance.com
theweifamily.icu
thex.ro
thg.cc.cd
thichanthit.com
thichmmo.com
thiefness.com
thietbivanphong.asia
thirifara.com
thisisnotmyrealemail.com
thismail.net
thispmo.com
thispy.top
thisurl.website
thnikka.com
thoas.ru
thodianamdu.com
thoitrangnam2024.shop
thomasblackerby.org.uk
thor.my.id
thraml.com
threads.io.vn
thriftmorrow.me
thrma.com
throam.com
thrott.com
throwam.com
throwaway.dynv6.net
throwaway.io
throwawayemailaddress.com
throwawaymail.com
throwawaymail.pp.ua
throya.com
thrubay.com
thshyo.org
thueotp.net
thuha99.com
thulinh.net
thunderbolt.science
thunkinator.org
thuongxg.com
thurleighchurchestate.church
thxmate.com
tianblog.top
tianmi.me
tianstudy.space
tiapz.com
tic.ec
tidaksuka.cfd
tidewick.org
tidissajiiu.com
tidylifehub.com
tiendadezapasok.com
tiffincrane.com
tigrisstem.org
tijdelijke.email
tikanony.com
tikmail.org
tiksofi.uk
tiktakgrab.com
tiktakgrab.shop
tiktakgrabber.com
tiktokngon.com
tiktokus.us
tilalalghafmaintenance.com
tilien.com
tilumo.cfd
tilvex.click
timbourkescholarshipfund.org
timgiarevn.com
timkassouf.com
tinhoconline.com
tinoza.org
tinpho.com
tinyr.click
tinyroomlife.me
tinyshortcuts.click
tinytimer.org
tinyurl24.com
tipsb.com
tirasya.pro
titangamezz.com
titenpa.com
tittbit.in
tiv.cc
tivendra.cfd
tivertonhospitalleagueoffriends.co.uk
tivo.camdvr.org
tizi.com
tjhn.beer
tk4em7sk.icu
tkfb24h.com
tkitc.de
tlktok.us
tlpn.org
tmail.com
tmail.edu.rs
tmail.gg
tmail.io
tmail.link
tmail.lt
tmail.mx
tmail.ws
tmail1.org
tmail2.org
tmail3.com
tmail3.org
tmail4.org
tmail5.org
tmail6.com
tmail9.com
tmaile.net
tmailinator.com
tmailor.com
tmailor.net
tmails.net
tmmbt.net
tmpbox.net
tmpemails.com
tmpeml.com
tmpeml.info
tmpjr.me
tmpkit.com
tmpmail.net
tmpmail.org
tmpmailtor.com
tmpnator.live
tmpx.sa.com
tmxttvmail.com
tnbeta.com
toaik.com
toastunicorn.lol
tocuda.cloud
toddsbighug.com
tofeat.com
tofugongpostcards.lol
togetherbrook.sbs
tohru.org
toiea.com
tokem.co
token.ro
token0v0.com
tokenmail.de
tokfly.org
tokmail.fun
tokmail.net
tokobibit.co
tokyo.edu.pl
tokyo112.top
tokyoflarex.tokyo
tomhouse.shop
tommyfommy.site
tomvnet.uk
tonaeto.com
tongle.ccwu.cc
toni.io.vn
tonne.to
tonyfarm.indevs.in
tonymanso.com
too.li
toolbox.ovh
toolnator.plus
toolourles.tech
tools-capcut.com
toolsequipment.cyou
toomail.biz
toon.ml
top-shop-tovar.ru
top101.de
top1mail.ru
top1post.ru
topacservice.xyz
topclassacservice.xyz
topclassduct.xyz
topcleangulf.xyz
topcoolmaintenance.xyz
topdatamaster.com
topinrock.cf
topmail2.com
topmail2.net
topofertasdehoy.com
topranklist.de
topren.cyou
topren.top
toprumours.com
toptechdubai.xyz
topupgg.app
topvu.net
torchbench.lol
torkakak.site
tormail.org
toroma.store
torrent411.fr.nf
torvila.sbs
tospage.com
toss.pw
tosunkaya.com
totallynotfake.net
totalvista.com
totesmail.com
totoan.info
totococo.fr.nf
toupiao7003.top
tourcc.com
towerac.xyz
towerfacility.xyz
towerhubdubai.xyz
townsquaremaintenance.com
toyafterglow.me
tozya.com
tp-qa-mail.com
tppp.one
tppp.online
tpwlb.com
tqoai.com
tqosi.com
trackden.com
tradermail.info
tradingview.my.id
tradr.space
trainthem2fish.co.uk
tramynguyen.net
tranceversal.com
trandigabapoe.shop
trangiabao.click
trangzim.uk
tranhtai.com
transaksikita.tech
transferpulsa.net
translateid.com
traodoinick.com
traogiai.com
trap-mail.de
trash-amil.com
trash-mail.at
trash-mail.cf
trash-mail.com
trash-mail.de
trash-mail.ga
trash-mail.gq
trash-mail.ml
trash-mail.tk
trash-mail.webredirect.org
trash-me.com
trash2009.com
trash2010.com
trash2011.com
trashcanmail.com
trashdevil.com
trashdevil.de
trashemail.de
trashemails.de
trashinbox.com
trashmail.at
trashmail.com
trashmail.de
trashmail.fr
trashmail.gq
trashmail.hu
trashmail.io
trashmail.me
trashmail.net
trashmail.org
trashmail.se
trashmail.ws
trashmailer.com
trashmailgenerator.de
trashmails.com
trashymail.com
trashymail.net
trasz.com
travelfriend.online
travelistaworld.com
travelovelinka.club
travionex.cfd
trayna.com
trbvm.com
trbvn.com
trbvo.com
treesforderby.org
trend-maker.ru
trendcricket.buzz
treso.me
treterter.shop
trevourus.com
trfu.to
trgfu.com
trgovinanaveliko.info
trialmail.de
trickmail.net
trieuhao.site
trillianpro.com
trinovia.cfd
triots.com
trixtrux1.ru
trojanvmesswrt.dpdns.org
trolebrotmail.com
trollproject.com
tropicalbass.info
tropovenamail.com
trotcourseplanner.lol
trovantis.cfd
troveniq.cfd
truecoolcare.xyz
trumingovn.online
trunghocphothong.io.vn
trungmetax.com
trungtamtoeic.com
trustcheck.cc
trustdomainvn.us
trustedadmin2.shop
trustedadmindns.site
trusteddns.online
trustguru.vip
trusticloud.us
trustmailold.us
truthfinderlogin.com
tryalert.com
tryninja.io
trythe.net
tryzoe.com
tscasalnt.top
tsderp.com
tsdpt.co.uk
tshdn.cfd
tshirtsavvy.com
tsmtp.org
tstrust.org.uk
ttirv.org
ttpo89japan.com
ttszuo.xyz
tualias.com
tuamaeaquelaursa.com
tubebox.us
tubeemail.com
tuethong.shop
tuku26012023.xyz
tulw6ae.ooguy.com
tumroc.net
tunthuta.com
tuofs.com
tupmail.com
turkeyth.com
turkinster.us
turnimon.com
turoid.com
turual.com
turuma.com
tutuapp.bid
tuyenchau.click
tuyenchau.online
tuyenchau.site
tuyenhuy.click
tuyenhuy.online
tuyenhuy.site
tvchd.com
tverya.com
twck.hair
tweet.fr.nf
twinmail.de
twitch.work
twitchythoughtcreations.in
twitter.io.vn
twkly.ml
twocowmail.net
twoweirdtricks.com
twskyhope.top
twskyhope.xyz
twskyhopenb.shop
twzhhq.online
tx1ggv4.theworkpc.com
txcct.com
txen.de
txqx.skin
txtadvertise.com
tybz.hair
tyhe.ro
tyldd.com
tympe.net
tyoless.org.uk
tzrj.pro
u2v7nnn.mywire.org
u6a9a5wy.icu
uacro.com
uaecleanexpress.xyz
uaerepairquick.xyz
uaeserviceae.xyz
uber-mail.com
uberip.com
ubinert.com
ubismail.net
ubm.md
ucche.us
ucupdong.ml
uddinfoundation.org
udingclin.com
uemail99.com
ufacturing.com
ufokeuabmail.com
ug.wtf
uggsrock.com
uguuchantele.com
uhe2.com
uhhu.ru
uiemail.com
uiu.us
ujijima1129.gq
uk.to
ukev.org
uki.io.vn
ukm.ovh
ukshop538yt.uk
ukwv.skin
ulitmtehub.store
ulm-dsl.de
ulteriq.cfd
ultra.fyi
ultrada.ru
ultrafive.online
ultralabs24.store
ultralux.io.vn
ultrasix.online
ultraunitquick.xyz
ultravex.cfd
ultraz1.io.vn
ultrmigos.online
uma3.be
umail.net
umairkhan.online
umil.net
umiudi.cn
ummsuqeimmaintenance.com
umombiss.tk
undeadbank.com
undercliffholdings.net
underseagolf.com
undo.it
unfairship.com
unicodeworld.com
unids.com
unimain.tech
unimark.org
uniromax.com
unit7lahaina.com
unitedcharitiesosm.org.uk
universall.me
unlikeyth.com
unmail.ru
unratito.com
uofzcpg9ftykob.asia
uooos.com
uorak.com
upc.infos.st
upliftnow.com
uplipht.com
uploadnolimit.com
upozowac.info
upphim.net
upsnab.net
uqfb.hair
uqqlrdi.top
urbancoolpro.xyz
urbanmaintenance.xyz
urbanvalore.info
urfunktion.se
urgentmail.ovh
urhen.com
uroid.com
urvs.skin
urzy.skin
us-x.top
us.af
us.to
usa.cc
usa.edu.pl
usaishop.shop
usako.net
usbc.be
usdtbeta.com
used-product.fr
usedus.me
usefulbriefing.com
uselesswebsites.net
ushijima1129.cf
ushijima1129.ga
ushijima1129.gq
ushijima1129.ml
ushijima1129.tk
usm.ovh
usmail.one
uspsp.top
usrl71x.camdvr.org
ustorp.com
usus.accesscam.org
usus.camdvr.org
usus.casacam.net
usus.ddnsfree.com
ususus.dynv6.net
utiket.us
utkarsh.tech
utmastream.com
uu.gl
uu2.ovh
uue.edu.pl
uuf.me
uuii.in
uvaul.us.ci
uvicone.in
uwork4.us
uyhip.com
uyqs.skin
uz8.net
v-mail.xyz
v1jhjrc.giize.com
v2v.click
v2v.email
v2v.world
v6omlz6.giize.com
va7tkaqk55.icu
vaasfc4.tk
vaati.org
vae.indevs.in
vafyxh.com
valanides.com
valemail.net
valhalladev.com
valueacrepair.xyz
valueairconrepair.xyz
valueamcdubai.xyz
valuehandyman.xyz
valuehvac.xyz
valueineveryone.co.uk
valuerepairs.xyz
vankin.de
vasteron.com
vatos.gg
vaupk.org
vbgvd.com
vbv.cards
vcois.com
vctel.com
vda.ro
vddaz.com
vdig.com
vdzc.skin
veanlo.com
veb37.com
vectorbrasil.app
velatrix.cfd
veletis.bond
velloxist.site
velmoor.org
velmoralists.lol
velocitronix.online
velonarix.com
velpinosort.lol
veltexline.com
velvetpetalia.beauty
velvetstitchery.cfd
vemomail.win
venariq.cfd
venompen.com
ventrovia.cfd
veo.kr
veo325k.io.vn
veo325kcredit.io.vn
veo33.io.vn
veo3ultra.sbs
veomatrix25k.io.vn
veoverse25k.io.vn
ver0.cf
ver0.ga
ver0.gq
ver0.ml
ver0.tk
vercelli.cf
vercelli.ga
vercelli.gq
vercelli.ml
vercelspace.shop
verdejo.com
verel.online
verifycenter.net
verityemail.site
vermutlich.net
vernonbourne.uk
veronicamira.info
vertexinbox.com
vertexium.net
veruvercomail.com
verybigdick.cyou
veryday.ch
veryday.eu
veryday.info
veryrealemail.com
ves.ink
vesa.pw
vesdev01.shop
vesperkitekinboard.lol
vetra.cyou
vevs.de
vexalor.cfd
vexaluno.xyz
vexi.my
vextora.click
vfdhks.eu.cc
vfre4w3.dynv6.net
vfwladiesauxin.org
vgfautd.mywire.org
vggh.beer
vgyi.hair
vi1ilpa.mywire.org
via.tokyo.jp
viavuive.net
vibeify.cc
viberpulse.xyz
vibertees.com
vibify.cc
vibzi.net
vickaentb.tk
victime.ninja
victoriaalison.com
victoriantwins.com
victoryheightsmaintenance.com
vidchart.com
videoigdownload.com
videotoptop.com
viditag.com
vidwobox.com
vidxlr.me
viemarter.online
viettravel.io.vn
vietxf.com
viewbuster.ru
viewcastmedia.com
viewcastmedia.net
viewcastmedia.org
viewmuse.com
vigilantkeep.net
vigoneo.com
vikingsonly.com
villaamcdubai.xyz
villaamcrepair.xyz
villaclimate.xyz
villanovaservices.com
villasdesk.xyz
villaspro.xyz
villaxoa.site
vinaemail.com
vinakoop.com
vinakop.com
vinatissue.org
vinernet.com
vinhdo.shop
vintomaper.com
viole.cfd
violet0923.online
vipepe.com
vipmail.name
vipmail.pw
vipmba.cc
vips.pics
vipxm.net
viralplays.com
virelio.cfd
virellonotes.lol
vireonacreradiolog.xyz
virgilian.com
virginsrus.xyz
virtual-hipster.com
virtualemail.info
virtualminerals.com
visal007.tk
visal168.cf
visal168.ga
visal168.gq
visal168.ml
visal168.tk
visignal.com
visualdep.run.place
visualnest.work
visuals.linkpc.net
vitahicks.com
vitaspherelife.com
vitrineproducoes.com
viv2.com
vividtipzone.com
vixces.cyou
vixletdev.com
vixtricks.com
vjbl.skin
vjoid.ru
vjoid.store
vjuum.com
vkbb.ru
vkbb.store
vkbt.ru
vkbt.store
vkcbt.ru
vkcbt.store
vkcode.ru
vkfu.ru
vkfu.store
vkjashdf.eu.cc
vkpr.store
vkr1.com
vkrr.ru
vkrr.store
vladhub.buzz
vlemi.com
vlrregulatory.com
vmailing.info
vmani.com
vmbx.skin
vmm.indevs.in
vmpanda.com
vn-one.com
vncctv.org
vncgroup.us
vnedu.me
vnfjsh.eu.cc
vnqi.skin
vntechhub.online
vnvmail.com
vnxdxpf.loseyourip.com
vobau.net
voerpemww.click
voicesforchangeinc.org
voidbay.com
voidmail.one
voidpop.win
volaj.com
volku.org
voltaer.com
voltr.click
voltravia.cfd
vomoto.com
vorga.org
vornelixa.store
vortalis.cfd
voryxen.com
vothanhtuan.shop
votiputox.org
voxelcore.com
voxinh.net
voyagecrate.lol
vpbz.skin
vpii.beer
vpkv.skin
vpn.st
vpn64.de
vpnseat.com
vps30.com
vps79.com
vps911.net
vqdz.hair
vqdz.skin
vradportal.com
vremonte24-store.ru
vrjxk.com
vrmtr.com
vsdsd23gsdf.shop
vsimcard.com
vsmailpro.com
vssms.com
vtmpj.com
vtmpj.net
vtxmail.us
vuatrochoi.nl
vubby.com
vuiy.pw
vuket.org
vulca.sbs
vulcanpioneerjers.org
vupn.me
vusra.com
vutrugay.org
vuv.indevs.in
vvatxiy.com
vwagamlk.top
vwhins.com
vxsolar.com
vystella.cfd
vztc.com
w-asertun.ru
w154ed2.giize.com
w3internet.co.uk
wacold.com
waguriagent.codes
waisfoundation.com
waitbeqa.com
waivey.com
wakingupesther.com
walala.org
walkmail.net
walkmail.ru
wallm.com
wanai.biz.id
wanaofamouscar.com
wandouyu.run
wanko.be
wansnode-dice.site
wanting2work.org.uk
wanva.shop
wargravepreschool.uk
warlus.asso.st
warmwindow.homes
waroengku.cc
waroengmail.com
waroengpremium.com
warrity25k.io.vn
warsanmaintenance.com
warunkto.com
watch-harry-potter.com
watchever.biz
watchfull.net
watchironman3onlinefreefullmovie.com
waterisgone.com
waterpalace.pro
watersoftenersystemcost.com
watrf.com
watsawang.com
wattcottage.me
waventra.cfd
waw.indevs.in
wazabi.club
wbdev.tech
wbml.net
wbslxy.cc.cd
wdhu.skin
wdrd.beer
wearkeymail.site
wearvault.biz.id
weatherbx.xyz
weaxymt.loseyourip.com
web-contact.info
web-ideal.fr
web-inc.net
web-library.net
web-mail.pp.ua
web2mailco.com
webcamness.com
webcenterfairbanks.dedyn.io
webclub.infos.st
webcontact-france.eu
webemail.me
webhook.site
webinarmoa.com
webm4il.info
webmail24.top
webmailus.com
webofip.com
webscash.com
webstore.fr.nf
webtrip.ch
webui.cc.cd
webuser.in
wecanmakehit.win
wecp.ru
wecp.store
wee.my
weekendwok.me
weekfly.com
weekzs.icu
weeline.fun
wef.gr
weg-werf-email.de
wegoo.dpdns.org
wegwerf-email-addressen.de
wegwerf-email-adressen.de
wegwerf-email.at
wegwerf-email.de
wegwerf-email.net
wegwerf-emails.de
wegwerfadresse.de
wegwerfemail.com
wegwerfemail.de
wegwerfemail.info
wegwerfemail.net
wegwerfemail.org
wegwerfemailadresse.com
wegwerfmail.de
wegwerfmail.info
wegwerfmail.net
wegwerfmail.org
wegwerpmailadres.nl
wegwrfmail.de
wegwrfmail.net
wegwrfmail.org
weirdlytemp.sbs
weiruipingji.com
weizixu.com
wejedvv.giize.com
wekawa.com
welaclean.com
welikecookies.com
wellsfargocomcardholders.com
wemel.top
wenkuu.com
wentcity.com
wenyuanshe.com
wep.email
were-w.top
wetrainbayarea.com
wetrainbayarea.org
weyword.cfd
wfgdfhj.tk
wfpe.autos
wg0.com
wh4f.org
whaaaaaaaaaat.com
whatagarbage.com
whatemi.de
whatever.za.net
whatiaas.com
whatifanalytics.com
whatpaas.com
whatsaas.com
whf222.top
whiffles.org
whirlygirlink.org
whispermail.org
whiteaircond.xyz
whiteairconfix.xyz
whiteamcservice.xyz
whitechiller.xyz
whitehousecalculator.com
whitehvacrepair.xyz
whitemistral.pro
whob31o.camdvr.org
whoopza.org
whoopza.store
whopy.com
whyspam.me
wibblesmith.com
wicfolhumanservices.org
wickmail.net
widaryanto.info
widget.gg
wiemei.com
wierie.tk
wifimaple.com
wifioak.com
wikfee.com
wikidocuslava.ru
wildan.tech
wildlinenlab.cfd
wilemail.com
willhackforfood.biz
willselfdestruct.com
wimsg.com
windsurfcom.shop
winemaven.info
wingsai.online
winocs.com
wins.com.br
wintersgf.store
wintersmail.site
wir-sind.com
wireconnected.com
wishy.fr
wivstore.com
wjah.hair
wjah.skin
wlist.ro
wlsom.com
wmail.cf
wmail.club
wmct.info
wmksuhd.cn
wnbaldwy.com
wohbc.co.uk
wokcy.com
wolfmail.ml
wolfsmail.tk
wollan.info
womp-wo.mp
woofgl.email
woofidog.fr.nf
woopros.com
workhorsefilms.com
workingtall.com
worldcoins.top
worldcricket.org.uk
worldlylife.store
worldspace.link
woshiemoman.cloud-ip.cc
wovoemj1119.icu
wpdork.com
wpg.im
wpnf.skin
wralawfirm.com
wrgee.com
writeme.us
wronghead.com
wrqj.top
wrxx.beer
ws.gy
wshu.net
wsvpsft.xyz
wsxnxce.online
wsym.de
wsypc.com
wtjinkintrust.co.uk
wtsl.hair
wudet.men
wudiai.shop
wuespdj.xyz
wupics.com
wusongdahu.cc.cd
wuuvo.com
wuzak.com
wuzup.net
wuzupmail.net
wvdg.skin
wvyt851.ddnsfree.com
wwc8.com
wwdskboiv.top
wwefd.top
wwej.cc.cd
wwjmp.com
wwtykkm.bond
wwvec.uno
wwvk.ru
wwvk.store
wwwnew.eu
wxcv.fr.nf
wxf07.shop
wxhp.hair
wxnw.net
wxxu.hair
wyoxafp.com
wywnxa.com
wzjpj.com
wzjyyds.com
wzofit.com
x-clone.asia
x-lab.net
x0bdu6n.mywire.org
x0q.net
x1ix.com
x24.com
x80.dpdns.org
x80la.shop
x8nxh3g.theworkpc.com
x9ad1.my
xagloo.co
xagloo.com
xandoria.cfd
xapimail.top
xazymarcie.space
xbaby69.top
xbrok.com
xcf.pet
xclone.asia
xcode.ro
xcodes.net
xcompress.com
xcoxc.com
xcp3iiv.ooguy.com
xcpy.com
xcsllajs.eu.cc
xcucngon.site
xcvuaylik.top
xcvv.xyz
xczv.hair
xdfrms.fun
xdnss.cc
xdpxdp.online
xehop.org
xelio.sbs
xelu.space
xemaps.com
xemne.com
xen-bypass.com
xenloria.cfd
xeno.gay
xenta.cfd
xents.com
xeovo.ru
xepa.ru
xeramail.com
xfavaj.com
xfft.beer
xgcpking.space
xgmail.bond
xgng.skin
xhke.hair
xhke.skin
xhotmail.cyou
xi2.cc
xiajspof.eu.cc
xiangshan.eu.cc
xiaoche.ggff.net
xiaoguaishou.icu
xiaohuangyu.ccwu.cc
xiaokong.site
xiaoting.cc
xib.icu
xidealx.com
xiiqtg.com
xiiqtg.vip
xikemail.com
ximenor.site
xingmeisofa.com
xirentha.cfd
xitler.top
xiwinnie.icu
xjau.homes
xjm.homes
xjoi.com
xkgm.hair
xktu.hair
xkx.me
xkxkud.com
xl.cx
xlcsh.icu
xmailer.be
xmailtm.com
xmaily.com
xmisom.help
xmlab.icu
xmyvgkvw.top
xn--5nx.cc
xn--9kq967o.com
xn--ai-ry2ck37oorv.com
xn--d-bga.net
xn--di5au2k.shop
xn--ihq4pool8g32cwxiiqcovaa9159jhvah03g.top
xn--jxsa73o.eu.org
xn--o38h.abrdns.com
xn--rhqv96g.tv
xn--yaho-sqa.com
xn-xp8h.bond
xo00wda.loseyourip.com
xojxe.com
xolic.me
xopmail.fun
xost.us
xoxo3.website
xoxox.cc
xperiae5.com
xpremium.pro
xpromail.xyz
xqmm.hair
xqqgegsd.eu.cc
xrap.de
xshop.bond
xsioap.eu.cc
xsnipersquad.com
xsnipersquad.site
xsnipersquad.space
xstyled.net
xswl.xyz
xt81.help
xtzg.beer
xunika.uk
xvx.us
xww.ro
xxhamsterxx.ga
xxi2.com
xxl.st
xxlocanto.us
xxmailedu.dpdns.org
xxolocanto.us
xxqx3802.com
xxvd.net
xxvk.ru
xxvk.store
xxxhi.cc
xxymail.me
xy9ce.tk
xylanta.cfd
xylar.ru
xylar.store
xyxy.app
xyzfree.net
xzcoot.com
xzsok.com
y0fwzc2.mywire.org
y0p8gli.loseyourip.com
y1dk5vk.giize.com
y4plv.cyou
y6jxjln.kozow.com
yabai-oppai.tk
yabes.ovh
yahmail.top
yahooproduct.net
yahoox.cyou
yaloo.fr.nf
yamail.win
yanet.me
yang-j.top
yangzazhong.top
yangzhai.xyz
yangzhong-sfd.cc
yangzhong-sfd.shop
yanhd-jkd.top
yannmail.win
yanxuan.eu.cc
yapped.net
yaqp.com
yarnpedia.ga
yasuo.sbs
yb9ye8c.kozow.com
ybidbccmv.top
yc08.cn
ycare.de
ycglobalmovement.com
ycn.ro
ydhfks.shop
ydns.eu
ydscontingencia.com
ye.vc
yearlyamctower.xyz
yecp.ru
yecp.store
yedi.org
yeezus.ru
yellofdf2.click
yenphandinhe.com
yep.it
yermail.net
yeummo.io.vn
yfhsdb.eu.cc
yfnc.skin
ygbelira.me
ygebjd8-ktyd.top
ygpa.autos
yhg.biz
yieldwillow.bond
yihacihuy.top
yilue.eu.org
ying-ge.com
yingzi321.shop
yiuogmq.loseyourip.com
yjlwcbrf.top
yl66.cfd
ymonthl.com
ynagjie-66.cc
ynmrealty.com
ynnord.top
yodwg.sbs
yodx.ro
yogamaven.com
yoggm.com
yogirt.com
yogo.beer
yolkcairnnudge.lol
yolkspinrollway.lol
yomail.edu.pl
yomail.info
yomand.store
yondrix.cfd
yongdan-hstn.best
yoo.ro
yopm.zone.id
yopmail.com
yopmail.fr
yopmail.gq
yopmail.kro.kr
yopmail.loseyourip.com
yopmail.net
yopmail.ooguy.com
yopmail.pp.ua
yopmail.theworkpc.com
yopmail.webredirect.org
yoptruc.fr.nf
yordanmail.cf
yorushika.one
yotmail.fr.nf
you-spam.com
yougotgoated.com
youmail.ga
youmailr.com
youneedmore.info
youpymail.com
your5.ru
your5.store
yourdomain.com
youremail.cf
yourewronghereswhy.com
yourlms.biz
yours.tools
yourspamgoesto.space
yourtube.ml
yourwiseguide.com
youtube-com-watch-jtpdc8khnpi.accesscam.org
youtube-com-watch-jtpdc8khnpi.bond
youtube-com-watch-jtpdc8khnpi.cyou
youtube-com-watch-jtpdc8khnpi.dedyn.io
youtube-com-watch-jtpdc8khnpi.freeddns.org
youtube-com-watch-jtpdc8khnpi.gleeze.com
youtube-com-watch-jtpdc8khnpi.loseyourip.com
youtube-com-watch-jtpdc8khnpi.mywire.org
youtube-com-watch-jtpdc8khnpi.ooguy.com
youtube-com-watch-jtpdc8khnpi.theworkpc.com
youtube-com-watch-jtpdc8khnpi.webredirect.org
youxiang.dev
ypyb.hair
yralexchimera.fun
yroid.com
yrppwsekv.top
ysfuddr.top
ysgdjd.fun
yshdnhh.click
ysngdtw55n.top
yspend.com
ysuhd.art
yszmy.cn
ytkj.us.ci
ytnhy.com
ytoof.app
ytpayy.com
yugasandrika.com
yui.it
yujiehanjiao.cc
yuki.ren
yummymeow.eu
yummymeow.fr
yummymeow.org
yummymeow.store
yun.pics
yunxiangpnv.lol
yuoia.com
yurevia.cfd
yurovovault.shop
yuurok.com
ywiueryweqrwerqsdf.us.ci
ywzmb.top
yxdad.ru
yxdad.store
yxkm.skin
yxx1.ccwu.cc
yxxala.ccwu.cc
yxxawa.ccwu.cc
yxxawa.top
yxzx.net
yydsplus.top
yykzv53.theworkpc.com
yyolf.net
yyqzc8v.giize.com
yzcalo.com
yzm.de
z-o-e-v-a.ru
z0d.eu
z1p.biz
z86.ru
z8ebbq2.camdvr.org
zai.asia
zain.com.co
zain.site
zainmax.net
zaktouni.fr
zalesie.net.pl
zantrax.com
zapmail.one
zarabotokdoma11.ru
zarkbin.store
zasod.com
zauxpbp.cn
zaym-zaym.ru
zcdpbx.top
zcjzy.cc.cd
zcovz.ru
zcovz.store
zcrcd.com
zdenka.net
zdge.hair
ze.tc
zebins.com
zebins.eu
zefvo.com
zehnminuten.de
zehnminutenmail.de
zeldaa.ccwu.cc
zellatrix.cfd
zellio.yachts
zemzar.net
zenbada.com
zenbyul.com
zenithac.xyz
zenithaccare.xyz
zenithaircool.xyz
zenrepair365.xyz
zensurpirat.de
zenthara.cfd
zenthira.cfd
zenthranet.com
zenworksfast.xyz
zephyracpro.xyz
zephyrairconpro.xyz
zephyramcpro.xyz
zephyrhvac.xyz
zephyros.cfd
zepp.dk
zeppost.com
zeroai.sbs
zeronerbacomail.com
zeropolly.com
zetmail.com
zetrixa.xyz
zevionyx.com
zexic.cyou
zfymail.com
zgg0.help
zhaji.eu.org
zhanhuokma2.wang
zhaoqian.ninja
zhaoyuanedu.cn
zhcne.com
zhengwz.dpdns.org
zhewei88.com
zhiezmotion.me
zhizhiwei.fun
zhjjq.tech
zhorachu.com
zhousj.eu.org
ziell.my.id
zigzagpulse.buzz
zik.dj
zikzak.site
zimf.hair
zipcad.com
zipcatfish.com
ziping.me
zipmail.one
zipo1.gq
zippymail.info
zipsendtest.com
zira.my
ziragold.com
zivox.sbs
ziyoupi.asia
zizo7.com
zkfdwz.shop
zkfr.hair
zlqkuzx.ddnsfree.com
zlzu.skin
zmail.cam
zmnai.top
zmypxprb.sbs
znext.bond
zoaxe.com
zoemail.com
zoemail.net
zoemail.org
zoetropes.org
zohobillings.com
zolamin.com
zolmiu.cfd
zombie-hive.com
zomg.info
zoomintens.com
zorg.fr.nf
zouz.fr.nf
zovion.com
zozozo123.com
zpva4pd.mywire.org
zqjq.hair
zqwn.skin
zrpu.hair
zrufe.com
zsero.com
zsmj.cc.cd
zsts.top
zubika.site
zudpck.com
zuldev.live
zulmavix.store
zumnime.me
zumpul.com
zutomayo.best
zv68.com
zvvzuv.com
zw5pkjm.camdvr.org
zx81.ovh
zxb8bds.loseyourip.com
zxcv.com
zxcvbn123.cc.cd
zxcvbnm.com
zxhyzlwcp.top
zxqzin.cn
zxrey.club
zymuying.com
zyns.com
zypherin.cfd
zyranova.cfd
zyvenix.cfd
zzaidah.cloud
zzeu.us
zzi.us
zzrgg.com
zzz.com
zzzzzzzzzzzzzz-1090.dynv6.net
zzzzzzzzzzzzzz-2092.dynv6.net
zzzzzzzzzzzzzz-277.dynv6.net
zzzzzzzzzzzzzz-3294.dynv6.net
zzzzzzzzzzzzzz-3330.dynv6.net
zzzzzzzzzzzzzz-3535.dynv6.net
zzzzzzzzzzzzzz-3928.dynv6.net
zzzzzzzzzzzzzz-3940.dynv6.net
zzzzzzzzzzzzzz-4283.dynv6.net
zzzzzzzzzzzzzz-4904.dynv6.net
zzzzzzzzzzzzzz-5055.dynv6.net
zzzzzzzzzzzzzz-5246.dynv6.net
zzzzzzzzzzzzzz-546.dynv6.net
zzzzzzzzzzzzzz-739.dynv6.net
zzzzzzzzzzzzzz-7619.dynv6.net
zzzzzzzzzzzzzz-7911.dynv6.net
zzzzzzzzzzzzzz-8050.dynv6.net
zzzzzzzzzzzzzz-8079.dynv6.net
zzzzzzzzzzzzzz-8874.dynv6.net
zzzzzzzzzzzzzz-969.dynv6.net
zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz.loseyourip.com
zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz.ooguy.com$keynest_domains$,E'\n')) as t(domain)
where btrim(domain,E' \t\r')<>'';

-- Prefer the most specific rule. A manual blocked=false rule can correct a
-- false positive without allowing lookalikes such as mailinator.com.example.org.
create function public.signup_email_is_disposable(p_domain text) returns boolean
language sql stable security definer set search_path='' as $$
 with recursive candidates(domain) as (
  select lower(btrim(p_domain,'. ')) where char_length(p_domain)<=253
  union all
  select substr(domain,strpos(domain,'.')+1) from candidates where strpos(domain,'.')>0
 )
 select coalesce((select r.blocked from candidates c join public.signup_email_domains r on r.domain=c.domain
   order by char_length(r.domain) desc limit 1),false);
$$;

-- Auth creates users through email signup, OAuth and the admin API. This guard
-- runs before any profile or signup side effect, regardless of the entry point.
-- Existing accounts are not scanned, deleted or modified by this migration.
create function public.guard_signup_email() returns trigger
language plpgsql security definer set search_path='' as $$
declare domain text;
begin
 if coalesce(new.email,'')='' then return new; end if;
 domain:=lower(btrim(split_part(new.email,'@',2),'. '));
 -- The app accepts DNS ASCII/IDNA domains; do not allow an alternate Unicode
 -- spelling of a blocked domain through a direct Auth API request.
 if char_length(domain) not between 3 and 253
   or domain !~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$'
   or length(new.email)-length(replace(new.email,'@',''))<>1 then
  raise exception 'Invalid signup email domain';
 end if;
 if public.signup_email_is_disposable(domain) then
  raise exception 'DISPOSABLE_EMAIL: Email tạm thời không được hỗ trợ. Vui lòng dùng email cá nhân hoặc công việc.';
 end if;
 return new;
end $$;
create trigger signup_email_guard before insert on auth.users
 for each row execute function public.guard_signup_email();

revoke all on function public.signup_email_is_disposable(text),public.guard_signup_email() from public,anon,authenticated;
grant execute on function public.signup_email_is_disposable(text) to service_role;
notify pgrst,'reload schema';
commit;
-- KEYNEST STEP 059_signup_email_policy END

-- KEYNEST STEP 060_support_email_alerts BEGIN
begin;

-- Queue only new requests. Email addresses and message bodies are resolved at
-- claim time; no credentials or delivered product secrets enter this queue.
create table public.ticket_emails (
 id uuid primary key default gen_random_uuid(),
 ticket_id uuid not null references public.tickets(id) on delete cascade,
 recipient_id uuid not null references public.profiles(id) on delete cascade,
 recipient_kind text not null check(recipient_kind in ('admin','seller')),
 status text not null default 'pending' check(status in ('pending','sending','sent','failed','cancelled')),
 attempts integer not null default 0,
 available_at timestamptz not null default now(),
 lease_until timestamptz,
 claim_token uuid,
 last_error text,
 sent_at timestamptz,
 created_at timestamptz not null default now(),
 unique(ticket_id,recipient_id)
);
create index ticket_emails_pending on public.ticket_emails(available_at) where status in ('pending','sending');
alter table public.ticket_emails enable row level security;
revoke all on public.ticket_emails from public,anon,authenticated;
grant select,update on public.ticket_emails to service_role;

create function public.queue_ticket_emails() returns trigger
language plpgsql security definer set search_path='' as $$
declare owner_id uuid; admin_needed boolean := new.kind<>'warranty'; matched boolean := false;
begin
 if new.deleted_at is not null then return null; end if;
 if new.kind='warranty' then
  -- A mixed order notifies only owners of the selected warranty items.
  for owner_id in
   select distinct i.seller_id from public.order_items i
   where i.order_id=new.order_id and (i.id=new.refund_item_id or exists(
    select 1 from public.inventory k where k.item_id=i.id and k.order_id=i.order_id
     and k.id=any(new.warranty_key_ids)))
  loop
   matched := true;
   if owner_id is not null and exists(select 1 from public.profiles p
    where p.id=owner_id and p.role='seller'
    and not exists(select 1 from public.account_controls c where c.user_id=p.id and c.suspended)) then
    insert into public.ticket_emails(ticket_id,recipient_id,recipient_kind)
    values(new.id,owner_id,'seller') on conflict(ticket_id,recipient_id) do nothing;
   else admin_needed := true;
   end if;
  end loop;
  if not matched then admin_needed := true; end if;
 end if;
 if admin_needed then
  insert into public.ticket_emails(ticket_id,recipient_id,recipient_kind)
  select new.id,p.id,'admin' from public.profiles p where p.role='admin'
   and not exists(select 1 from public.account_controls c where c.user_id=p.id and c.suspended)
  on conflict(ticket_id,recipient_id) do nothing;
 end if;
 return null;
end $$;
create trigger ticket_email_created after insert on public.tickets
 for each row execute function public.queue_ticket_emails();

create function public.claim_ticket_email() returns table(id uuid,claim_token uuid,payload jsonb)
language plpgsql security definer set search_path='' as $$
declare target uuid; job public.ticket_emails;
begin
 update public.ticket_emails q set status='failed',last_error='worker_lease_exhausted',claim_token=null,lease_until=null
 where q.status='sending' and q.lease_until<=now() and q.attempts>=8;
 -- Recheck access and use the current Auth email before each send/retry.
 update public.ticket_emails q set status='cancelled',last_error='recipient_unavailable',claim_token=null,lease_until=null
 where (q.status='pending' or (q.status='sending' and q.lease_until<=now())) and not exists(
  select 1 from public.tickets t join public.profiles p on p.id=q.recipient_id
  join auth.users u on u.id=p.id
  where t.id=q.ticket_id and t.deleted_at is null and u.email is not null and u.email<>''
   and ((q.recipient_kind='admin' and p.role='admin') or (q.recipient_kind='seller' and p.role='seller'))
   and not exists(select 1 from public.account_controls c where c.user_id=p.id and c.suspended));
 select q.id into target from public.ticket_emails q
 where q.attempts<8 and ((q.status='pending' and q.available_at<=now()) or (q.status='sending' and q.lease_until<=now()))
 order by q.available_at,q.id for update skip locked limit 1;
 if target is null then return; end if;
 update public.ticket_emails q set status='sending',attempts=q.attempts+1,
  lease_until=now()+interval '2 minutes',claim_token=gen_random_uuid()
 where q.id=target returning q.* into job;
 return query select job.id,job.claim_token,jsonb_build_object(
  'id',t.id,'kind',t.kind,'subject',t.subject,'message',t.message,'created_at',t.created_at,
  'order_number',o.number,'recipient_kind',job.recipient_kind,'email',u.email)
 from public.tickets t join auth.users u on u.id=job.recipient_id
 left join public.orders o on o.id=t.order_id where t.id=job.ticket_id;
end $$;

create function public.finish_ticket_email(p_id uuid,p_claim uuid,p_sent boolean,p_error text default '') returns boolean
language plpgsql security definer set search_path='' as $$
begin
 update public.ticket_emails q set status=case when p_sent then 'sent' when q.attempts>=8 then 'failed' else 'pending' end,
  sent_at=case when p_sent then now() else null end,lease_until=null,claim_token=null,
  last_error=case when p_sent then null else left(p_error,100) end,
  available_at=now()+make_interval(secs=>least(3600,30*(2^q.attempts)::int))
 where q.id=p_id and q.claim_token=p_claim and q.status='sending';
 return found;
end $$;
revoke all on function public.queue_ticket_emails(),public.claim_ticket_email(),public.finish_ticket_email(uuid,uuid,boolean,text) from public,anon,authenticated;
grant execute on function public.claim_ticket_email(),public.finish_ticket_email(uuid,uuid,boolean,text) to service_role;
notify pgrst,'reload schema';
commit;
-- KEYNEST STEP 060_support_email_alerts END

-- KEYNEST STEP 061_security_center BEGIN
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
-- KEYNEST STEP 061_security_center END

-- KEYNEST STEP 062_ids_nginx_rate_limits BEGIN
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
-- KEYNEST STEP 062_ids_nginx_rate_limits END

-- KEYNEST STEP 063_ip_access_controls BEGIN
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
-- KEYNEST STEP 063_ip_access_controls END

-- KEYNEST STEP 064_confirmed_logout BEGIN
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
-- KEYNEST STEP 064_confirmed_logout END

-- KEYNEST STEP 065_future_object_privileges BEGIN
begin;

-- Existing app ACLs stay explicit. Prevent newly created objects from inheriting
-- the self-host defaults that grant browser roles ALL privileges in public.
-- Run as supabase_admin on self-host (or a role allowed to alter both owners).
do $$
declare owner_name text;
begin
 for owner_name in select rolname from pg_catalog.pg_roles where rolname in ('postgres','supabase_admin') loop
  execute format('alter default privileges for role %I in schema public revoke all on tables from public,anon,authenticated',owner_name);
  execute format('alter default privileges for role %I in schema public revoke all on sequences from public,anon,authenticated',owner_name);
  execute format('alter default privileges for role %I in schema public revoke all on functions from public,anon,authenticated',owner_name);
  -- Per-schema REVOKE cannot override PostgreSQL's global PUBLIC EXECUTE default.
  -- This applies to future routines created by these two owners in any schema;
  -- required browser execution must be granted explicitly by its migration.
  execute format('alter default privileges for role %I revoke execute on functions from public,anon,authenticated',owner_name);
 end loop;
end $$;
revoke create on schema public from public,anon,authenticated;

notify pgrst,'reload schema';
commit;

-- KEYNEST STEP 065_future_object_privileges END

-- KEYNEST STEP 066_studio_admin_access BEGIN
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

-- KEYNEST STEP 066_studio_admin_access END

-- KEYNEST STEP 067_coupon_ip_limits BEGIN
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
-- KEYNEST STEP 067_coupon_ip_limits END

-- KEYNEST STEP 068_immediate_password_change BEGIN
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
-- KEYNEST STEP 068_immediate_password_change END

-- KEYNEST STEP 069_ids_accuracy BEGIN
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
-- KEYNEST STEP 069_ids_accuracy END

-- KEYNEST STEP 070_studio_app_ownership BEGIN
begin;

-- Studio already connects as postgres. Align application-object ownership with
-- that role without making it a superuser or changing managed Supabase schemas.
-- Bootstrap once as supabase_admin (or another existing database superuser).
do $$
declare item record; object_type text;
begin
 for item in
  select c.oid,c.relkind,n.nspname,c.relname from pg_catalog.pg_class c
  join pg_catalog.pg_namespace n on n.oid=c.relnamespace
  join pg_catalog.pg_roles r on r.oid=c.relowner
  where n.nspname='public' and r.rolname='supabase_admin' and c.relkind in ('r','p','v','m','S','f')
   and not exists(select 1 from pg_catalog.pg_depend d where d.classid='pg_catalog.pg_class'::regclass
    and d.objid=c.oid and d.deptype='e')
  order by case when c.relkind='S' then 1 else 0 end,c.oid
 loop
  object_type:=case item.relkind when 'v' then 'view' when 'm' then 'materialized view'
   when 'S' then 'sequence' when 'f' then 'foreign table' else 'table' end;
  execute format('alter %s %I.%I owner to postgres',object_type,item.nspname,item.relname);
 end loop;
 for item in
  select p.oid,p.prokind,n.nspname,p.proname,pg_catalog.pg_get_function_identity_arguments(p.oid) as args
  from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid=p.pronamespace
  join pg_catalog.pg_roles r on r.oid=p.proowner
  where n.nspname='public' and r.rolname='supabase_admin' and p.prokind in ('f','p')
   and not exists(select 1 from pg_catalog.pg_depend d where d.classid='pg_catalog.pg_proc'::regclass
    and d.objid=p.oid and d.deptype='e')
 loop
  execute format('alter %s %I.%I(%s) owner to postgres',
   case item.prokind when 'p' then 'procedure' else 'function' end,item.nspname,item.proname,item.args);
 end loop;
end $$;

notify pgrst,'reload schema';
commit;
-- KEYNEST STEP 070_studio_app_ownership END

-- KEYNEST STEP 071_ids_exempt_mail BEGIN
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
-- KEYNEST STEP 071_ids_exempt_mail END

-- KEYNEST STEP 072_order_chat_attachments BEGIN
begin;

create table public.order_chat_attachments (
 id uuid primary key, item_id uuid not null references public.order_items(id),
 author_id uuid not null references public.profiles(id),
 message_id uuid references public.seller_chat_messages(id),
 name text not null check(char_length(name) between 1 and 180),
 mime text not null check(mime in('image/webp','application/pdf','text/plain','text/csv','application/zip',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')),
 bytes integer not null check(bytes between 1 and 8388608),
 sha256 text not null check(sha256 ~ '^[0-9a-f]{64}$'),
 width integer, height integer, ready boolean not null default false,
 created_at timestamptz not null default clock_timestamp()
);
create index on public.order_chat_attachments(author_id,created_at);
create index on public.order_chat_attachments(created_at) where message_id is null;
alter table public.order_chat_attachments enable row level security;
revoke all on public.order_chat_attachments from public,anon,authenticated;
grant select,insert,update,delete on public.order_chat_attachments to service_role;

alter table public.seller_chat_messages add column attachment_ids uuid[] not null default '{}';
alter table public.seller_chat_messages drop constraint seller_chat_messages_body_check;
alter table public.seller_chat_messages add constraint seller_chat_message_content check(
 char_length(btrim(body)) between 0 and 3000 and cardinality(attachment_ids)<=4
 and (char_length(btrim(body))>0 or cardinality(attachment_ids)>0));

-- Reserve quota atomically across concurrent uploads and backend processes.
create function public.reserve_order_chat_attachment(p_actor uuid,p_item uuid,p_id uuid,p_meta jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare old_file public.order_chat_attachments; conversation jsonb; total_bytes bigint; total_files integer;
begin
 conversation:=public.seller_conversation(p_actor,p_item);
 if not coalesce((conversation->>'can_message')::boolean,false) then raise exception 'Không có quyền gửi tệp trong cuộc trò chuyện'; end if;
 if p_id is null or p_meta is null then raise exception 'Tệp đính kèm không hợp lệ'; end if;
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('chat-upload:'||p_actor::text,0));
 select * into old_file from public.order_chat_attachments where id=p_id for update;
 if found then
  if old_file.author_id<>p_actor or old_file.item_id<>p_item or old_file.sha256<>p_meta->>'sha256'
   or old_file.name<>p_meta->>'name' or old_file.mime<>p_meta->>'mime' or old_file.bytes<>(p_meta->>'bytes')::integer
   or (old_file.message_id is null and old_file.created_at<clock_timestamp()-interval '24 hours') then raise exception 'Mã gửi tệp đã được sử dụng'; end if;
  return to_jsonb(old_file);
 end if;
 select coalesce(sum(bytes),0),count(*) into total_bytes,total_files from public.order_chat_attachments
 where author_id=p_actor and created_at>clock_timestamp()-interval '24 hours';
 if total_files>=40 or total_bytes+(p_meta->>'bytes')::integer>104857600 then raise exception 'Đã đạt giới hạn gửi tệp trong 24 giờ. Vui lòng thử lại sau'; end if;
 insert into public.order_chat_attachments(id,item_id,author_id,name,mime,bytes,sha256,width,height)
 values(p_id,p_item,p_actor,p_meta->>'name',p_meta->>'mime',(p_meta->>'bytes')::integer,p_meta->>'sha256',
  (p_meta->>'width')::integer,(p_meta->>'height')::integer) returning * into old_file;
 return to_jsonb(old_file);
end $$;

-- Keep existing refund/ownership logic, add an explicit attachment argument,
-- and keep the old service RPC as a compatibility wrapper.
do $migration$
declare definition text; old_header text; old_guard text; old_existing text; old_insert text; old_projection text;
begin
 select pg_get_functiondef('public.seller_conversation(uuid,uuid,text,text,uuid)'::regprocedure) into definition;
 old_header:=substring(definition from 'CREATE OR REPLACE FUNCTION public.seller_conversation\([^\n]+\)');
 if old_header is null then raise exception 'Conversation function header missing'; end if;
 definition:=replace(definition,old_header,'CREATE OR REPLACE FUNCTION public.seller_conversation(p_actor uuid,p_item uuid,p_action text,p_body text,p_request uuid,p_attachments uuid[])');
 definition:=replace(definition,'if p_action=''message'' then', $patch$
 if p_attachments is null or cardinality(p_attachments)>4 or cardinality(p_attachments)<>(select count(distinct x) from unnest(p_attachments) x)
  or (p_action<>'message' and cardinality(p_attachments)>0) then raise exception 'Tệp đính kèm không hợp lệ'; end if;
 if p_action='message' then
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('chat-message:'||p_actor::text||':'||coalesce(p_request::text,''),0));
 $patch$);
 old_guard:='if p_body is null or char_length(btrim(p_body)) not between 1 and 3000 or p_request is null then raise exception ''Tin nhắn không hợp lệ''; end if;';
 if strpos(definition,old_guard)=0 then raise exception 'Conversation message guard missing'; end if;
 definition:=replace(definition,old_guard,'if p_body is null or char_length(btrim(p_body))>3000 or (btrim(p_body)='''' and cardinality(p_attachments)=0) or p_request is null then raise exception ''Tin nhắn không hợp lệ''; end if;');
 old_existing:='if found and (old_message.item_id<>p_item or old_message.body<>btrim(p_body)) then raise exception ''Mã gửi đã được sử dụng''; end if;';
 if strpos(definition,old_existing)=0 then raise exception 'Conversation idempotency guard missing'; end if;
 definition:=replace(definition,old_existing,$patch$
 if found and (old_message.item_id<>p_item or old_message.body<>btrim(p_body) or old_message.attachment_ids<>p_attachments) then raise exception 'Mã gửi đã được sử dụng'; end if;
 perform 1 from public.order_chat_attachments where id=any(p_attachments) order by id for update;
 if (select count(*) from public.order_chat_attachments a where a.id=any(p_attachments) and a.item_id=p_item and a.author_id=p_actor and a.ready
  and (a.message_id=old_message.id or (a.message_id is null and a.created_at>clock_timestamp()-interval '24 hours')))<>cardinality(p_attachments)
 then raise exception 'Tệp chưa sẵn sàng, đã dùng hoặc không thuộc cuộc trò chuyện'; end if;
 $patch$);
 old_insert:='insert into public.seller_chat_messages(item_id,author_id,body,request_id) values(p_item,p_actor,btrim(p_body),p_request) on conflict(author_id,request_id) do nothing returning id into message_id;';
 if strpos(definition,old_insert)=0 then raise exception 'Conversation insert missing'; end if;
 definition:=replace(definition,old_insert,$patch$
 insert into public.seller_chat_messages(item_id,author_id,body,request_id,attachment_ids) values(p_item,p_actor,btrim(p_body),p_request,p_attachments)
 on conflict(author_id,request_id) do nothing returning id into message_id;
 if message_id is not null then update public.order_chat_attachments set message_id=message_id_placeholder where id=any(p_attachments); end if;
 $patch$);
 -- Qualify the PL/pgSQL variable to avoid collision with the column name.
 definition:=replace(definition,'set message_id=message_id_placeholder','set message_id=(select scm.id from public.seller_chat_messages scm where scm.author_id=p_actor and scm.request_id=p_request)');
 old_projection:='select id,body,created_at,case when author_id=o.user_id then ''customer'' else ''seller'' end as role from public.seller_chat_messages where item_id=p_item';
 if strpos(definition,old_projection)=0 then raise exception 'Conversation message projection missing'; end if;
 definition:=replace(definition,old_projection,$patch$
 select cm.id,cm.body,cm.created_at,case when cm.author_id=o.user_id then 'customer' else 'seller' end as role,
 coalesce((select jsonb_agg(jsonb_build_object('id',a.id,'name',a.name,'mime',a.mime,'bytes',a.bytes,'width',a.width,'height',a.height) order by array_position(cm.attachment_ids,a.id))
 from public.order_chat_attachments a where a.message_id=cm.id and a.ready),'[]'::jsonb) as attachments
 from public.seller_chat_messages cm where cm.item_id=p_item
 $patch$);
 execute definition;
end $migration$;

create or replace function public.seller_conversation(p_actor uuid,p_item uuid,p_action text default 'read',p_body text default '',p_request uuid default null)
returns jsonb language sql security definer set search_path='' as $$
 select public.seller_conversation(p_actor,p_item,p_action,p_body,p_request,'{}'::uuid[])
$$;

revoke all on function public.reserve_order_chat_attachment(uuid,uuid,uuid,jsonb),public.seller_conversation(uuid,uuid,text,text,uuid,uuid[]),public.seller_conversation(uuid,uuid,text,text,uuid) from public,anon,authenticated;
grant execute on function public.reserve_order_chat_attachment(uuid,uuid,uuid,jsonb),public.seller_conversation(uuid,uuid,text,text,uuid,uuid[]),public.seller_conversation(uuid,uuid,text,text,uuid) to service_role;
alter table public.order_chat_attachments owner to postgres;
alter function public.reserve_order_chat_attachment(uuid,uuid,uuid,jsonb) owner to postgres;
alter function public.seller_conversation(uuid,uuid,text,text,uuid,uuid[]) owner to postgres;

-- Storage is absent from the isolated SQL test database. Real Supabase gets a
-- private bucket and a restrictive policy even if another bucket policy is broad.
do $$ begin
 if to_regclass('storage.buckets') is not null and to_regclass('storage.objects') is not null then
  insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
   values('order-chat-attachments','order-chat-attachments',false,8388608,array['image/webp','application/octet-stream'])
   on conflict(id) do update set public=false,file_size_limit=8388608,allowed_mime_types=excluded.allowed_mime_types;
  execute 'create policy order_chat_files_no_browser on storage.objects as restrictive for all to anon,authenticated using(bucket_id<>''order-chat-attachments'') with check(bucket_id<>''order-chat-attachments'')';
 end if;
end $$;
notify pgrst,'reload schema';
commit;
-- KEYNEST STEP 072_order_chat_attachments END

-- KEYNEST STEP 073_seller_direct_refunds BEGIN
begin;

-- Preserve the existing transaction, wallet ledger and notifications. The
-- internal helper remains inaccessible to browser and service roles directly.
do $migration$
declare definition text; previous text;
begin
 select pg_get_functiondef('public.complete_item_refund(uuid,uuid,text)'::regprocedure) into definition;
 previous:='or (p_actor not in(o.user_id,i.seller_id) and exists(select 1 from public.profiles where id=p_actor and role=''admin''))) is not true';
 if strpos(definition,previous)=0 then raise exception 'Item refund authorization guard missing'; end if;
 definition:=replace(definition,previous,$patch$
  or (p_actor=i.seller_id and p_actor<>o.user_id and d.requested_by in(o.user_id,i.seller_id)
   and exists(select 1 from public.profiles where id=p_actor and role='seller'))
  or (p_actor not in(o.user_id,i.seller_id) and exists(select 1 from public.profiles where id=p_actor and role='admin'))) is not true
 $patch$);
 execute definition;

 select pg_get_functiondef('public.seller_conversation(uuid,uuid,text,text,uuid,uuid[])'::regprocedure) into definition;
 previous:='''can_request'',eligible and d.item_id is null,';
 if strpos(definition,previous)=0 then raise exception 'Conversation refund eligibility marker missing'; end if;
 definition:=replace(definition,previous,$patch$
 'can_request',eligible and d.item_id is null,
 'can_seller_refund',eligible and p_actor=i.seller_id and p_actor<>o.user_id and actor_role='seller'
  and (d.item_id is null or d.status in('open','agreed')),
 $patch$);
 execute definition;
end $migration$;

create function public.refund_seller_item(p_actor uuid,p_item uuid,p_reason text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare i public.order_items; o public.orders; d public.seller_disputes; actor_role text; tid uuid;
begin
 select role into actor_role from public.profiles where id=p_actor;
 if actor_role is distinct from 'seller' or exists(select 1 from public.account_controls where user_id=p_actor and suspended)
 then raise exception 'Không có quyền hoàn tiền sản phẩm'; end if;
 if p_reason is null or char_length(btrim(p_reason)) not between 10 and 2000
 then raise exception 'Nhập lý do xử lý từ 10 đến 2000 ký tự'; end if;
 select * into i from public.order_items where id=p_item;
 if i.id is null or i.seller_id is distinct from p_actor then raise exception 'Không có quyền hoàn tiền sản phẩm'; end if;
 -- Match complete_item_refund and settlement lock ordering, then re-read the
 -- item so a completed payout/refund cannot race this seller confirmation.
 perform 1 from public.profiles where id=(select user_id from public.orders where id=i.order_id) for update;
 select * into o from public.orders where id=i.order_id for update;
 select * into i from public.order_items where id=p_item for update;
 if p_actor=o.user_id then raise exception 'Không có quyền hoàn tiền sản phẩm'; end if;
 if o.paid_at is null or o.status not in('processing','completed') or i.seller_id is distinct from p_actor
  or i.refunded_at is not null or i.seller_reversed_at is not null or i.seller_settled_at is not null
  or (i.delivered_at is not null and i.delivered_at+interval '48 hours'<=clock_timestamp())
 then raise exception 'Sản phẩm không thể hoàn tiền hoặc đã hoàn trước đó'; end if;
 select * into d from public.seller_disputes where item_id=p_item for update;
 if d.item_id is not null and (d.status not in('open','agreed') or d.requested_by not in(o.user_id,p_actor))
 then raise exception 'Yêu cầu đã xử lý hoặc không tồn tại'; end if;
 if d.item_id is null then
  insert into public.tickets(user_id,order_id,refund_item_id,kind,subject,message)
  values(o.user_id,o.id,i.id,'warranty','Người bán hoàn tiền · '||i.name||' · '||o.number,btrim(p_reason)) returning id into tid;
  insert into public.seller_disputes(order_id,item_id,requested_by,seller_id,ticket_id,reason,amount)
  values(o.id,i.id,p_actor,p_actor,tid,btrim(p_reason),public.item_paid_amount(i.id));
 end if;
 perform public.complete_item_refund(i.id,p_actor,btrim(p_reason));
 return public.seller_conversation(p_actor,p_item);
end $$;

revoke all on function public.complete_item_refund(uuid,uuid,text) from public,anon,authenticated,service_role;
revoke all on function public.refund_seller_item(uuid,uuid,text) from public,anon,authenticated;
grant execute on function public.refund_seller_item(uuid,uuid,text) to service_role;
alter function public.refund_seller_item(uuid,uuid,text) owner to postgres;
notify pgrst,'reload schema';
commit;
-- KEYNEST STEP 073_seller_direct_refunds END

-- KEYNEST STEP 074_order_chat_receipts BEGIN
begin;

-- Reuse the durable notification receipt for each incoming chat message.
-- Counts cover the whole inbox, independently of its visible page size.
create index order_chat_unread_recipient on public.notifications(user_id,id)
 where read_at is null and id like 'seller-chat:%';

create function public.order_chat_unread_counts(p_actor uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare result jsonb;
begin
 if not exists(select 1 from public.profiles where id=p_actor)
  or exists(select 1 from public.account_controls where user_id=p_actor and suspended)
 then raise exception 'Không có quyền truy cập'; end if;
 select coalesce(jsonb_object_agg(item_id::text,unread_count),'{}'::jsonb) into result from (
  select m.item_id,count(*) as unread_count
  from public.notifications n
  join public.seller_chat_messages m on n.id='seller-chat:'||m.id
  join public.order_items i on i.id=m.item_id
  join public.orders o on o.id=i.order_id
  join public.profiles s on s.id=i.seller_id and s.role<>'admin'
  where n.user_id=p_actor and n.read_at is null and n.id like 'seller-chat:%'
   and m.author_id<>p_actor and p_actor in(o.user_id,i.seller_id)
  group by m.item_id
 ) counts;
 return result;
end $$;

create function public.read_order_chat_messages(p_actor uuid,p_item uuid,p_messages uuid[]) returns jsonb
language plpgsql security definer set search_path='' as $$
declare conversation jsonb; updated integer;
begin
 conversation:=public.seller_conversation(p_actor,p_item);
 if not coalesce((conversation->>'can_message')::boolean,false)
 then raise exception 'Không có quyền truy cập cuộc trò chuyện'; end if;
 if p_messages is null or cardinality(p_messages) not between 1 and 200
  or cardinality(p_messages)<>(select count(distinct id) from unnest(p_messages) id)
 then raise exception 'Tin nhắn không hợp lệ'; end if;
 if (select count(*) from public.seller_chat_messages
   where id=any(p_messages) and item_id=p_item and author_id<>p_actor)<>cardinality(p_messages)
 then raise exception 'Không có quyền truy cập cuộc trò chuyện'; end if;
 -- Acknowledge only message IDs delivered to this client. A message arriving
 -- after its snapshot remains unread, regardless of timestamp/clock skew.
 update public.notifications n set read_at=clock_timestamp()
 where n.user_id=p_actor and n.read_at is null and exists(
  select 1 from public.seller_chat_messages m
  where m.id=any(p_messages) and m.item_id=p_item and m.author_id<>p_actor and n.id='seller-chat:'||m.id
 );
 get diagnostics updated=row_count;
 return jsonb_build_object('ok',true,'updated',updated);
end $$;

revoke all on function public.order_chat_unread_counts(uuid),public.read_order_chat_messages(uuid,uuid,uuid[]) from public,anon,authenticated;
grant execute on function public.order_chat_unread_counts(uuid),public.read_order_chat_messages(uuid,uuid,uuid[]) to service_role;
alter function public.order_chat_unread_counts(uuid) owner to postgres;
alter function public.read_order_chat_messages(uuid,uuid,uuid[]) owner to postgres;
notify pgrst,'reload schema';
commit;
-- KEYNEST STEP 074_order_chat_receipts END

-- KEYNEST STEP 075_product_chat BEGIN
begin;

create table public.product_chats (
 id uuid primary key default gen_random_uuid(),
 product_id uuid not null references public.products(id),
 buyer_id uuid not null references public.profiles(id),
 seller_id uuid not null references public.profiles(id),
 product_name text not null, product_slug text not null,
 created_at timestamptz not null default clock_timestamp(),
 updated_at timestamptz not null default clock_timestamp(),
 unique(product_id,buyer_id,seller_id), check(buyer_id<>seller_id)
);
create index on public.product_chats(buyer_id,updated_at desc,id);
create index on public.product_chats(seller_id,updated_at desc,id);
create table public.product_chat_messages (
 id uuid primary key default gen_random_uuid(),
 chat_id uuid not null references public.product_chats(id),
 author_id uuid not null references public.profiles(id),
 body text not null, request_id uuid not null,
 attachment_ids uuid[] not null default '{}',
 created_at timestamptz not null default clock_timestamp(),
 unique(author_id,request_id),
 check(char_length(btrim(body)) between 0 and 3000 and cardinality(attachment_ids)<=4
  and (char_length(btrim(body))>0 or cardinality(attachment_ids)>0))
);
create index on public.product_chat_messages(chat_id,created_at desc,id);
alter table public.product_chats enable row level security;
alter table public.product_chat_messages enable row level security;
revoke all on public.product_chats,public.product_chat_messages from public,anon,authenticated;
grant select,insert,update,delete on public.product_chats,public.product_chat_messages to service_role;
alter table public.product_chats owner to postgres;
alter table public.product_chat_messages owner to postgres;

-- Reuse the private bucket, quota and immutable file metadata. Each file has
-- exactly one conversation type; a product chat never impersonates an order.
alter table public.order_chat_attachments alter column item_id drop not null;
alter table public.order_chat_attachments add column product_chat_id uuid references public.product_chats(id),
 add column product_message_id uuid references public.product_chat_messages(id),
 add constraint chat_attachment_parent check(
  (item_id is not null and product_chat_id is null and product_message_id is null)
  or (item_id is null and product_chat_id is not null and message_id is null));
create index on public.order_chat_attachments(product_chat_id,product_message_id);
do $patch$
declare definition text;
begin
 select pg_get_functiondef('public.reserve_order_chat_attachment(uuid,uuid,uuid,jsonb)'::regprocedure) into definition;
 if strpos(definition,'old_file.item_id<>p_item')=0 then raise exception 'Attachment parent guard missing'; end if;
 execute replace(definition,'old_file.item_id<>p_item','old_file.item_id is distinct from p_item');
end $patch$;

create function public.product_chat_access(p_actor uuid,p_chat uuid) returns public.product_chats
language plpgsql stable security definer set search_path='' as $$
declare c public.product_chats; actor_role text;
begin
 select role into actor_role from public.profiles where id=p_actor;
 select * into c from public.product_chats where id=p_chat;
 if actor_role is null or c.id is null or exists(select 1 from public.account_controls where user_id=p_actor and suspended)
  or (p_actor not in(c.buyer_id,c.seller_id) and actor_role<>'admin')
 then raise exception 'Không có quyền truy cập cuộc trò chuyện'; end if;
 return c;
end $$;

create function public.open_product_chat(p_actor uuid,p_product uuid) returns uuid
language plpgsql security definer set search_path='' as $$
declare p public.products; chat uuid;
begin
 if not exists(select 1 from public.profiles where id=p_actor)
  or exists(select 1 from public.account_controls where user_id=p_actor and suspended)
 then raise exception 'Không có quyền truy cập'; end if;
 select * into p from public.products where id=p_product for share;
 if p.id is null or not p.active or p.review_status<>'approved' or p.seller_id is null
  or p.seller_id=p_actor or not exists(select 1 from public.profiles where id=p.seller_id and role='seller')
  or exists(select 1 from public.account_controls where user_id=p.seller_id and suspended)
 then raise exception 'Sản phẩm không còn bán'; end if;
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('product-chat-open:'||p_actor::text,0));
 select id into chat from public.product_chats where product_id=p.id and buyer_id=p_actor and seller_id=p.seller_id;
 if chat is not null then return chat; end if;
 if (select count(*) from public.product_chats where buyer_id=p_actor and created_at>clock_timestamp()-interval '24 hours')>=20
 then raise exception 'Đã đạt giới hạn cuộc trò chuyện mới trong 24 giờ'; end if;
 insert into public.product_chats(product_id,buyer_id,seller_id,product_name,product_slug)
 values(p.id,p_actor,p.seller_id,p.name,p.slug) returning id into chat;
 return chat;
end $$;

create function public.product_conversation(p_actor uuid,p_chat uuid,p_action text default 'read',p_body text default '',p_request uuid default null,p_attachments uuid[] default '{}') returns jsonb
language plpgsql security definer set search_path='' as $$
declare c public.product_chats; previous public.product_chat_messages; mid uuid; buyer jsonb; seller jsonb; writable boolean;
begin
 c:=public.product_chat_access(p_actor,p_chat);
 writable:=p_actor in(c.buyer_id,c.seller_id)
  and exists(select 1 from public.profiles where id=c.seller_id and role='seller')
  and not exists(select 1 from public.account_controls where user_id in(c.buyer_id,c.seller_id) and suspended);
 if p_action='message' then
  if not writable then raise exception 'Không có quyền truy cập cuộc trò chuyện'; end if;
  if p_body is null or char_length(btrim(p_body))>3000 or p_request is null or p_attachments is null
   or cardinality(p_attachments)>4 or cardinality(p_attachments)<>(select count(distinct x) from unnest(p_attachments) x)
   or (btrim(p_body)='' and cardinality(p_attachments)=0) then raise exception 'Tin nhắn không hợp lệ'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('product-chat-message:'||p_actor::text||':'||p_request::text,0));
  select * into previous from public.product_chat_messages where author_id=p_actor and request_id=p_request;
  if found and (previous.chat_id<>p_chat or previous.body<>btrim(p_body) or previous.attachment_ids<>p_attachments)
  then raise exception 'Mã gửi đã được sử dụng'; end if;
  perform 1 from public.order_chat_attachments where id=any(p_attachments) order by id for update;
  if (select count(*) from public.order_chat_attachments a where a.id=any(p_attachments)
   and a.product_chat_id=p_chat and a.author_id=p_actor and a.ready
   and (a.product_message_id=previous.id or (a.product_message_id is null and a.created_at>clock_timestamp()-interval '24 hours')))<>cardinality(p_attachments)
  then raise exception 'Tệp chưa sẵn sàng, đã dùng hoặc không thuộc cuộc trò chuyện'; end if;
  if previous.id is null then
   insert into public.product_chat_messages(chat_id,author_id,body,request_id,attachment_ids)
   values(p_chat,p_actor,btrim(p_body),p_request,p_attachments) returning id into mid;
   update public.order_chat_attachments set product_message_id=mid where id=any(p_attachments);
   update public.product_chats set updated_at=clock_timestamp() where id=p_chat;
   insert into public.notifications(id,user_id,title,href)
   values('product-chat:'||mid,case when p_actor=c.buyer_id then c.seller_id else c.buyer_id end,
    'Tin nhắn sản phẩm · '||c.product_name,'/messages?chat='||c.id);
  end if;
 elsif p_action<>'read' then raise exception 'Thao tác không hợp lệ'; end if;
 select jsonb_build_object('name',name,'avatar_url',avatar_url) into buyer from public.profiles where id=c.buyer_id;
 select jsonb_build_object('name',coalesce(nullif(seller_name,''),name),'avatar_url',avatar_url) into seller from public.profiles where id=c.seller_id;
 return jsonb_build_object('id',c.id,'name',c.product_name,'product_slug',c.product_slug,'seller_name',seller->>'name',
  'participants',jsonb_build_object('customer',buyer,'seller',seller),'can_message',writable,
  'viewer_role',case when p_actor=c.buyer_id then 'customer' when p_actor=c.seller_id then 'seller' else 'admin' end,
  'can_request',false,'can_seller_refund',false,'dispute',null,
  'messages',coalesce((select jsonb_agg(to_jsonb(m) order by m.created_at,m.id) from (
   select pm.id,pm.body,pm.created_at,case when pm.author_id=c.buyer_id then 'customer' else 'seller' end as role,
    coalesce((select jsonb_agg(jsonb_build_object('id',a.id,'name',a.name,'mime',a.mime,'bytes',a.bytes,'width',a.width,'height',a.height) order by array_position(pm.attachment_ids,a.id))
     from public.order_chat_attachments a where a.product_message_id=pm.id and a.ready),'[]'::jsonb) as attachments
   from public.product_chat_messages pm where pm.chat_id=p_chat order by pm.created_at desc,pm.id desc limit 200
  ) m),'[]'::jsonb));
end $$;

create function public.list_product_chats(p_actor uuid,p_page integer default 1) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare is_admin boolean; total bigint; result jsonb;
begin
 select role='admin' into is_admin from public.profiles where id=p_actor;
 if is_admin is null or exists(select 1 from public.account_controls where user_id=p_actor and suspended)
 then raise exception 'Không có quyền truy cập'; end if;
 if p_page not between 1 and 10000 then raise exception 'Bộ lọc không hợp lệ'; end if;
 select count(*) into total from public.product_chats where p_actor in(buyer_id,seller_id) or is_admin;
 select coalesce(jsonb_agg(to_jsonb(row)),'[]'::jsonb) into result from (
  select c.id,c.product_name as name,c.product_slug,c.updated_at,
   case when p_actor=c.seller_id then b.name else coalesce(nullif(s.seller_name,''),s.name) end as peer_name,
   case when p_actor=c.seller_id then b.avatar_url else s.avatar_url end as avatar_url,
   (select left(body,120) from public.product_chat_messages where chat_id=c.id order by created_at desc,id desc limit 1) as preview
  from public.product_chats c join public.profiles b on b.id=c.buyer_id join public.profiles s on s.id=c.seller_id
  where p_actor in(c.buyer_id,c.seller_id) or is_admin order by c.updated_at desc,c.id limit 20 offset (p_page-1)*20
 ) row;
 return jsonb_build_object('items',result,'page',p_page,'pages',ceil(total/20.0),'total',total);
end $$;

create function public.product_chat_unread_counts(p_actor uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
begin
 if not exists(select 1 from public.profiles where id=p_actor)
  or exists(select 1 from public.account_controls where user_id=p_actor and suspended)
 then raise exception 'Không có quyền truy cập'; end if;
 return coalesce((select jsonb_object_agg(chat_id::text,n) from (
  select m.chat_id,count(*) as n from public.notifications n
  join public.product_chat_messages m on n.id='product-chat:'||m.id
  join public.product_chats c on c.id=m.chat_id
  where n.user_id=p_actor and n.read_at is null and n.id like 'product-chat:%'
   and m.author_id<>p_actor and p_actor in(c.buyer_id,c.seller_id) group by m.chat_id
 ) counts),'{}'::jsonb);
end $$;

create function public.read_product_chat_messages(p_actor uuid,p_chat uuid,p_messages uuid[]) returns jsonb
language plpgsql security definer set search_path='' as $$
declare c public.product_chats; updated integer;
begin
 c:=public.product_chat_access(p_actor,p_chat);
 if p_actor not in(c.buyer_id,c.seller_id) then raise exception 'Không có quyền truy cập cuộc trò chuyện'; end if;
 if p_messages is null or cardinality(p_messages) not between 1 and 200
  or cardinality(p_messages)<>(select count(distinct id) from unnest(p_messages) id)
 then raise exception 'Tin nhắn không hợp lệ'; end if;
 if (select count(*) from public.product_chat_messages where id=any(p_messages) and chat_id=p_chat and author_id<>p_actor)<>cardinality(p_messages)
 then raise exception 'Không có quyền truy cập cuộc trò chuyện'; end if;
 update public.notifications n set read_at=clock_timestamp() where user_id=p_actor and read_at is null
  and exists(select 1 from public.product_chat_messages m where m.id=any(p_messages) and m.chat_id=p_chat and m.author_id<>p_actor and n.id='product-chat:'||m.id);
 get diagnostics updated=row_count;
 return jsonb_build_object('ok',true,'updated',updated);
end $$;

create function public.reserve_product_chat_attachment(p_actor uuid,p_item uuid,p_id uuid,p_meta jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare old_file public.order_chat_attachments; conversation jsonb; total_bytes bigint; total_files integer;
begin
 conversation:=public.product_conversation(p_actor,p_item);
 if not coalesce((conversation->>'can_message')::boolean,false) then raise exception 'Không có quyền gửi tệp trong cuộc trò chuyện'; end if;
 if p_id is null or p_meta is null then raise exception 'Tệp đính kèm không hợp lệ'; end if;
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('chat-upload:'||p_actor::text,0));
 select * into old_file from public.order_chat_attachments where id=p_id for update;
 if found then
  if old_file.author_id<>p_actor or old_file.product_chat_id is distinct from p_item or old_file.sha256<>p_meta->>'sha256'
   or old_file.name<>p_meta->>'name' or old_file.mime<>p_meta->>'mime' or old_file.bytes<>(p_meta->>'bytes')::integer
   or (old_file.product_message_id is null and old_file.created_at<clock_timestamp()-interval '24 hours') then raise exception 'Mã gửi tệp đã được sử dụng'; end if;
  return to_jsonb(old_file);
 end if;
 select coalesce(sum(bytes),0),count(*) into total_bytes,total_files from public.order_chat_attachments
 where author_id=p_actor and created_at>clock_timestamp()-interval '24 hours';
 if total_files>=40 or total_bytes+(p_meta->>'bytes')::integer>104857600 then raise exception 'Đã đạt giới hạn gửi tệp trong 24 giờ. Vui lòng thử lại sau'; end if;
 insert into public.order_chat_attachments(id,product_chat_id,author_id,name,mime,bytes,sha256,width,height)
 values(p_id,p_item,p_actor,p_meta->>'name',p_meta->>'mime',(p_meta->>'bytes')::integer,p_meta->>'sha256',(p_meta->>'width')::integer,(p_meta->>'height')::integer)
 returning * into old_file;
 return to_jsonb(old_file);
end $$;

revoke all on function public.product_chat_access(uuid,uuid),public.open_product_chat(uuid,uuid),public.product_conversation(uuid,uuid,text,text,uuid,uuid[]),public.list_product_chats(uuid,integer),public.product_chat_unread_counts(uuid),public.read_product_chat_messages(uuid,uuid,uuid[]),public.reserve_product_chat_attachment(uuid,uuid,uuid,jsonb) from public,anon,authenticated;
revoke all on function public.product_chat_access(uuid,uuid) from service_role;
grant execute on function public.open_product_chat(uuid,uuid),public.product_conversation(uuid,uuid,text,text,uuid,uuid[]),public.list_product_chats(uuid,integer),public.product_chat_unread_counts(uuid),public.read_product_chat_messages(uuid,uuid,uuid[]),public.reserve_product_chat_attachment(uuid,uuid,uuid,jsonb) to service_role;
alter function public.product_chat_access(uuid,uuid) owner to postgres;
alter function public.open_product_chat(uuid,uuid) owner to postgres;
alter function public.product_conversation(uuid,uuid,text,text,uuid,uuid[]) owner to postgres;
alter function public.list_product_chats(uuid,integer) owner to postgres;
alter function public.product_chat_unread_counts(uuid) owner to postgres;
alter function public.read_product_chat_messages(uuid,uuid,uuid[]) owner to postgres;
alter function public.reserve_product_chat_attachment(uuid,uuid,uuid,jsonb) owner to postgres;
create index product_chat_unread_recipient on public.notifications(user_id,id) where read_at is null and id like 'product-chat:%';
notify pgrst,'reload schema';
commit;

-- KEYNEST STEP 075_product_chat END

-- KEYNEST STEP 076_buyer_seller_threads BEGIN
begin;

create function public.chat_thread_schema_version() returns integer language sql stable security definer set search_path='' as $$ select 1 $$;

-- One durable inbox per buyer/seller pair. Historical messages stay in their
-- original tables, including original IDs, private files and read receipts.
create table public.chat_threads (
 id uuid primary key default gen_random_uuid(), buyer_id uuid not null references public.profiles(id),
 seller_id uuid not null references public.profiles(id), created_at timestamptz not null default clock_timestamp(),
 updated_at timestamptz not null default clock_timestamp(), unique(buyer_id,seller_id), check(buyer_id<>seller_id)
);
create index on public.chat_threads(seller_id,updated_at desc,id);
create index on public.chat_threads(buyer_id,updated_at desc,id);
create table public.chat_thread_messages (
 id uuid primary key default gen_random_uuid(), thread_id uuid not null references public.chat_threads(id),
 author_id uuid references public.profiles(id), body text not null default '', request_id uuid,
 kind text not null default 'message' check(kind in('message','purchase','refund','request')),
 order_id uuid references public.orders(id), payload jsonb not null default '{}',
 attachment_ids uuid[] not null default '{}', created_at timestamptz not null default clock_timestamp(),
 unique(author_id,request_id), check(char_length(btrim(body))<=3000 and cardinality(attachment_ids)<=4),
 check(kind<>'message' or (author_id is not null and request_id is not null and (btrim(body)<>'' or cardinality(attachment_ids)>0)))
);
create unique index chat_purchase_once on public.chat_thread_messages(thread_id,order_id) where kind='purchase';
create index on public.chat_thread_messages(thread_id,created_at desc,id);
create table public.chat_refund_batches (
 actor_id uuid not null references public.profiles(id), request_id uuid not null, thread_id uuid not null references public.chat_threads(id),
 action text not null, item_ids uuid[] not null, reason text not null, created_at timestamptz not null default clock_timestamp(), primary key(actor_id,request_id)
);
alter table public.order_chat_attachments add column thread_id uuid references public.chat_threads(id),
 add column thread_message_id uuid references public.chat_thread_messages(id);
alter table public.order_chat_attachments drop constraint chat_attachment_parent;
alter table public.order_chat_attachments add constraint chat_attachment_parent check(
 (item_id is not null and product_chat_id is null and product_message_id is null and thread_id is null and thread_message_id is null)
 or (item_id is null and product_chat_id is not null and message_id is null and thread_id is null and thread_message_id is null)
 or (item_id is null and product_chat_id is null and message_id is null and product_message_id is null and thread_id is not null));
create index on public.order_chat_attachments(thread_id,thread_message_id);

create function public.chat_thread_access(p_actor uuid,p_thread uuid) returns public.chat_threads
language plpgsql stable security definer set search_path='' as $$
declare t public.chat_threads; actor_role text;
begin
 select role into actor_role from public.profiles where id=p_actor;
 select * into t from public.chat_threads where id=p_thread;
 if actor_role is null or t.id is null or exists(select 1 from public.account_controls where user_id=p_actor and suspended)
  or (p_actor not in(t.buyer_id,t.seller_id) and actor_role<>'admin') then raise exception 'Không có quyền truy cập cuộc trò chuyện'; end if;
 return t;
end $$;

create function public.ensure_chat_thread(p_buyer uuid,p_seller uuid,p_at timestamptz default clock_timestamp()) returns uuid
language plpgsql security definer set search_path='' as $$
declare tid uuid;
begin
 insert into public.chat_threads(buyer_id,seller_id,created_at,updated_at) values(p_buyer,p_seller,p_at,p_at)
 on conflict(buyer_id,seller_id) do update set updated_at=greatest(chat_threads.updated_at,excluded.updated_at)
 returning id into tid;
 return tid;
end $$;

-- Existing product and order chats become one history without copying secrets.
insert into public.chat_threads(buyer_id,seller_id,created_at,updated_at)
 select buyer_id,seller_id,min(first_at),max(last_at) from (
  select buyer_id,seller_id,created_at first_at,updated_at last_at from public.product_chats
  union all select o.user_id,i.seller_id,o.created_at,coalesce(o.paid_at,o.created_at)
   from public.order_items i join public.orders o on o.id=i.order_id join public.profiles s on s.id=i.seller_id
   where s.role<>'admin' and o.user_id<>i.seller_id
 ) sources group by buyer_id,seller_id;

create function public.open_chat_thread(p_actor uuid,p_product uuid default null,p_item uuid default null,p_legacy uuid default null) returns uuid
language plpgsql security definer set search_path='' as $$
declare buyer uuid; seller uuid; tid uuid; p public.products;
begin
 if not exists(select 1 from public.profiles where id=p_actor) or exists(select 1 from public.account_controls where user_id=p_actor and suspended)
 then raise exception 'Không có quyền truy cập'; end if;
 if num_nonnulls(p_product,p_item,p_legacy)<>1 then raise exception 'Nguồn cuộc trò chuyện không hợp lệ'; end if;
 if p_product is not null then
  select * into p from public.products where id=p_product;
  if p.id is null or not p.active or p.review_status<>'approved' then raise exception 'Sản phẩm không còn bán'; end if;
  buyer:=p_actor; seller:=p.seller_id;
 elsif p_item is not null then
  select o.user_id,i.seller_id into buyer,seller from public.order_items i join public.orders o on o.id=i.order_id where i.id=p_item;
 else select buyer_id,seller_id into buyer,seller from public.product_chats where id=p_legacy;
 end if;
 if buyer is null or seller is null or buyer=seller or not exists(select 1 from public.profiles where id=seller and role='seller')
  or p_actor not in(buyer,seller) or exists(select 1 from public.account_controls where user_id in(buyer,seller) and suspended)
 then raise exception 'Không có quyền truy cập cuộc trò chuyện'; end if;
 select id into tid from public.chat_threads where buyer_id=buyer and seller_id=seller;
 if tid is not null then return tid; end if;
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('chat-open:'||buyer::text,0));
 if (select count(*) from public.chat_threads where buyer_id=buyer and created_at>clock_timestamp()-interval '24 hours')>=20
 then raise exception 'Đã đạt giới hạn cuộc trò chuyện mới trong 24 giờ'; end if;
 return public.ensure_chat_thread(buyer,seller);
end $$;

create function public.chat_thread_history(p_thread uuid)
returns table(id uuid,body text,created_at timestamptz,author_id uuid,kind text,payload jsonb,notice_id text)
language sql stable security definer set search_path='' as $$
 select m.id,m.body,m.created_at,m.author_id,m.kind,m.payload,'thread-chat:'||m.id from public.chat_thread_messages m join public.chat_threads t on t.id=m.thread_id where m.thread_id=p_thread and (m.kind<>'message' or m.author_id in(t.buyer_id,t.seller_id))
 union all
 select m.id,m.body,m.created_at,m.author_id,'message','{}'::jsonb,'product-chat:'||m.id
 from public.product_chat_messages m join public.product_chats c on c.id=m.chat_id join public.chat_threads t on t.buyer_id=c.buyer_id and t.seller_id=c.seller_id where t.id=p_thread and m.author_id in(t.buyer_id,t.seller_id)
 union all
 select m.id,m.body,m.created_at,m.author_id,'message','{}'::jsonb,'seller-chat:'||m.id
 from public.seller_chat_messages m join public.order_items i on i.id=m.item_id join public.orders o on o.id=i.order_id
 join public.chat_threads t on t.buyer_id=o.user_id and t.seller_id=i.seller_id where t.id=p_thread and m.author_id in(t.buyer_id,t.seller_id)
$$;

create function public.thread_item_status(p_item uuid) returns jsonb language sql stable security definer set search_path='' as $$
 select jsonb_build_object('id',i.id,'order_id',o.id,'order_number',o.number,'name',i.name,'variant_name',i.variant_name,'quantity',i.quantity,
 'amount',public.item_paid_amount(i.id),'warranty_days',i.warranty_days,'delivered_at',i.delivered_at,
 'warranty_expires_at',case when i.warranty_days>0 then i.delivered_at+make_interval(days=>i.warranty_days) end,
 'warranty_status',case when i.refunded_at is not null then 'refunded' when coalesce(i.warranty_days,0)=0 then 'none'
  when i.delivered_at is null then 'waiting' when i.delivered_at+make_interval(days=>i.warranty_days)<=clock_timestamp() then 'expired' else 'active' end,
 'can_request',o.paid_at is not null and o.status in('processing','completed') and i.refunded_at is null and i.seller_reversed_at is null
  and i.warranty_days>0 and (i.delivered_at is null or i.delivered_at+make_interval(days=>i.warranty_days)>clock_timestamp()) and d.item_id is null,
 'can_refund',o.paid_at is not null and o.status in('processing','completed') and i.refunded_at is null and i.seller_reversed_at is null
  and i.warranty_days>0 and (i.delivered_at is null or i.delivered_at+make_interval(days=>i.warranty_days)>clock_timestamp()) and (d.item_id is null or d.status in('open','agreed')),
 'dispute',case when d.item_id is null then null else jsonb_build_object('status',d.status,'reason',d.reason,'resolution',d.resolution) end)
 from public.order_items i join public.orders o on o.id=i.order_id left join public.seller_disputes d on d.item_id=i.id where i.id=p_item
$$;

create function public.thread_conversation(p_actor uuid,p_thread uuid,p_action text default 'read',p_body text default '',p_request uuid default null,p_attachments uuid[] default '{}') returns jsonb
language plpgsql security definer set search_path='' as $$
declare t public.chat_threads; previous public.chat_thread_messages; mid uuid; writable boolean; buyer jsonb; seller jsonb;
begin
 t:=public.chat_thread_access(p_actor,p_thread);
 writable:=p_actor in(t.buyer_id,t.seller_id) and exists(select 1 from public.profiles where id=t.seller_id and role='seller')
  and not exists(select 1 from public.account_controls where user_id in(t.buyer_id,t.seller_id) and suspended);
 if p_action='message' then
  if not writable then raise exception 'Không có quyền gửi tin nhắn'; end if;
  if p_body is null or char_length(btrim(p_body))>3000 or p_request is null or p_attachments is null or cardinality(p_attachments)>4
   or cardinality(p_attachments)<>(select count(distinct x) from unnest(p_attachments) x) or (btrim(p_body)='' and cardinality(p_attachments)=0) then raise exception 'Tin nhắn không hợp lệ'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('thread-message:'||p_actor::text||':'||p_request::text,0));
  select * into previous from public.chat_thread_messages where author_id=p_actor and request_id=p_request;
  if found and (previous.thread_id<>p_thread or previous.body<>btrim(p_body) or previous.attachment_ids<>p_attachments) then raise exception 'Mã gửi đã được sử dụng'; end if;
  perform 1 from public.order_chat_attachments where id=any(p_attachments) order by id for update;
  if (select count(*) from public.order_chat_attachments a where a.id=any(p_attachments) and a.thread_id=p_thread and a.author_id=p_actor and a.ready
   and (a.thread_message_id=previous.id or (a.thread_message_id is null and a.created_at>clock_timestamp()-interval '24 hours')))<>cardinality(p_attachments)
  then raise exception 'Tệp chưa sẵn sàng, đã dùng hoặc không thuộc cuộc trò chuyện'; end if;
  if previous.id is null then
   insert into public.chat_thread_messages(thread_id,author_id,body,request_id,attachment_ids) values(p_thread,p_actor,btrim(p_body),p_request,p_attachments) returning id into mid;
   update public.order_chat_attachments set thread_message_id=mid where id=any(p_attachments);
   update public.chat_threads set updated_at=clock_timestamp() where id=p_thread;
   insert into public.notifications(id,user_id,title,body,href) values('thread-chat:'||mid,case when p_actor=t.buyer_id then t.seller_id else t.buyer_id end,'Tin nhắn mới',left(btrim(p_body),160),'/messages?thread='||p_thread);
  end if;
 elsif p_action<>'read' then raise exception 'Thao tác không hợp lệ'; end if;
 select jsonb_build_object('name',name,'avatar_url',avatar_url) into buyer from public.profiles where id=t.buyer_id;
 select jsonb_build_object('name',coalesce(nullif(seller_name,''),name),'avatar_url',avatar_url) into seller from public.profiles where id=t.seller_id;
 return jsonb_build_object('id',t.id,'name','Tư vấn & hỗ trợ đơn hàng','seller_name',seller->>'name','participants',jsonb_build_object('customer',buyer,'seller',seller),
 'viewer_role',case when p_actor=t.buyer_id then 'customer' when p_actor=t.seller_id then 'seller' else 'admin' end,'can_message',writable,
 'can_request',false,'can_seller_refund',false,'dispute',null,
 'items',coalesce((select jsonb_agg(public.thread_item_status(i.id) order by o.created_at desc,i.id) from public.order_items i join public.orders o on o.id=i.order_id
  where o.user_id=t.buyer_id and i.seller_id=t.seller_id and o.paid_at is not null),'[]'::jsonb),
 'messages',coalesce((select jsonb_agg(to_jsonb(m) order by m.created_at,m.id) from (
  select h.id,h.body,h.created_at,h.kind,h.payload,case when h.kind<>'message' then 'system' when h.author_id=t.buyer_id then 'customer' else 'seller' end role,
   coalesce((select jsonb_agg(jsonb_build_object('id',a.id,'name',a.name,'mime',a.mime,'bytes',a.bytes,'width',a.width,'height',a.height))
    from public.order_chat_attachments a where (a.message_id=h.id or a.product_message_id=h.id or a.thread_message_id=h.id) and a.ready),'[]'::jsonb) attachments
  from public.chat_thread_history(t.id) h order by h.created_at desc,h.id desc limit 200
 ) m),'[]'::jsonb));
end $$;

create function public.list_chat_threads(p_actor uuid,p_page integer default 1) returns jsonb language plpgsql stable security definer set search_path='' as $$
declare admin boolean; total bigint; result jsonb;
begin
 select role='admin' into admin from public.profiles where id=p_actor;
 if admin is null or exists(select 1 from public.account_controls where user_id=p_actor and suspended) then raise exception 'Không có quyền truy cập'; end if;
 if p_page is null or p_page not between 1 and 10000 then raise exception 'Bộ lọc không hợp lệ'; end if;
 select count(*) into total from public.chat_threads where p_actor in(buyer_id,seller_id) or admin;
 select coalesce(jsonb_agg(to_jsonb(row)),'[]'::jsonb) into result from (
  select t.id,'Tư vấn & hỗ trợ đơn hàng' name,coalesce(h.created_at,t.updated_at) updated_at,
   case when p_actor=t.seller_id then b.name else coalesce(nullif(s.seller_name,''),s.name) end peer_name,
   case when p_actor=t.seller_id then b.avatar_url else s.avatar_url end avatar_url,left(h.body,120) preview
  from public.chat_threads t join public.profiles b on b.id=t.buyer_id join public.profiles s on s.id=t.seller_id
  left join lateral (select * from public.chat_thread_history(t.id) order by created_at desc,id desc limit 1) h on true
  where p_actor in(t.buyer_id,t.seller_id) or admin order by coalesce(h.created_at,t.updated_at) desc,t.id limit 20 offset (p_page-1)*20
 ) row;
 return jsonb_build_object('items',result,'total',total,'page',p_page,'pages',ceil(total/20.0));
end $$;

create function public.thread_unread_counts(p_actor uuid) returns jsonb language plpgsql stable security definer set search_path='' as $$
begin
 if not exists(select 1 from public.profiles where id=p_actor) or exists(select 1 from public.account_controls where user_id=p_actor and suspended) then raise exception 'Không có quyền truy cập'; end if;
 return coalesce((select jsonb_object_agg(id::text,n) from (
  select t.id,count(*) n from public.chat_threads t cross join lateral public.chat_thread_history(t.id) h
  join public.notifications n on n.id=h.notice_id and n.user_id=p_actor and n.read_at is null
  where p_actor in(t.buyer_id,t.seller_id) group by t.id
 ) counts),'{}'::jsonb);
end $$;

create function public.read_thread_messages(p_actor uuid,p_thread uuid,p_messages uuid[]) returns jsonb language plpgsql security definer set search_path='' as $$
declare t public.chat_threads; n integer;
begin
 t:=public.chat_thread_access(p_actor,p_thread);
 if p_actor not in(t.buyer_id,t.seller_id) then raise exception 'Không có quyền xác nhận đã đọc'; end if;
 if p_messages is null or cardinality(p_messages) not between 1 and 200 or cardinality(p_messages)<>(select count(distinct x) from unnest(p_messages) x)
  or (select count(*) from public.chat_thread_history(t.id) h where h.id=any(p_messages) and (h.author_id<>p_actor or h.kind<>'message'))<>cardinality(p_messages)
 then raise exception 'Tin nhắn không hợp lệ'; end if;
 update public.notifications n set read_at=clock_timestamp() where user_id=p_actor and read_at is null
  and exists(select 1 from public.chat_thread_history(t.id) h where h.id=any(p_messages) and n.id=h.notice_id);
 get diagnostics n=row_count; return jsonb_build_object('ok',true,'updated',n);
end $$;

create function public.thread_attachment(p_actor uuid,p_thread uuid,p_file uuid) returns public.order_chat_attachments language plpgsql stable security definer set search_path='' as $$
declare t public.chat_threads; a public.order_chat_attachments;
begin
 t:=public.chat_thread_access(p_actor,p_thread);
 select * into a from public.order_chat_attachments where id=p_file;
 if a.id is null or (
  (a.thread_id=t.id and (a.thread_message_id is not null or (a.author_id=p_actor and a.created_at>clock_timestamp()-interval '24 hours')))
  or exists(select 1 from public.chat_thread_history(t.id) h where h.id in(a.message_id,a.product_message_id))
 ) is not true then raise exception 'Không tìm thấy tệp đính kèm'; end if;
 return a;
end $$;

create function public.reserve_thread_attachment(p_actor uuid,p_item uuid,p_id uuid,p_meta jsonb) returns jsonb language plpgsql security definer set search_path='' as $$
declare a public.order_chat_attachments; conversation jsonb; total_bytes bigint; total_files integer;
begin
 conversation:=public.thread_conversation(p_actor,p_item);
 if not coalesce((conversation->>'can_message')::boolean,false) then raise exception 'Không có quyền gửi tệp'; end if;
 if p_id is null or p_meta is null then raise exception 'Tệp đính kèm không hợp lệ'; end if;
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('chat-upload:'||p_actor::text,0));
 select * into a from public.order_chat_attachments where id=p_id for update;
 if found then
  if a.author_id<>p_actor or a.thread_id is distinct from p_item or a.sha256<>p_meta->>'sha256' or a.name<>p_meta->>'name'
   or a.mime<>p_meta->>'mime' or a.bytes<>(p_meta->>'bytes')::integer or (a.thread_message_id is null and a.created_at<clock_timestamp()-interval '24 hours')
  then raise exception 'Mã gửi tệp đã được sử dụng'; end if;
  return to_jsonb(a);
 end if;
 select coalesce(sum(bytes),0),count(*) into total_bytes,total_files from public.order_chat_attachments where author_id=p_actor and created_at>clock_timestamp()-interval '24 hours';
 if total_files>=40 or total_bytes+(p_meta->>'bytes')::integer>104857600 then raise exception 'Đã đạt giới hạn gửi tệp trong 24 giờ'; end if;
 insert into public.order_chat_attachments(id,thread_id,author_id,name,mime,bytes,sha256,width,height)
 values(p_id,p_item,p_actor,p_meta->>'name',p_meta->>'mime',(p_meta->>'bytes')::integer,p_meta->>'sha256',(p_meta->>'width')::integer,(p_meta->>'height')::integer) returning * into a;
 return to_jsonb(a);
end $$;

-- A paid order creates one event per seller, not one conversation per product.
create function public.thread_purchase_event(p_order uuid,p_notify boolean default true) returns void language plpgsql security definer set search_path='' as $$
declare o public.orders; sid uuid; tid uuid; mid uuid; detail jsonb;
begin
 select * into o from public.orders where id=p_order;
 if o.paid_at is null then return; end if;
 for sid in select distinct i.seller_id from public.order_items i join public.profiles s on s.id=i.seller_id where i.order_id=o.id and s.role<>'admin' and i.seller_id<>o.user_id loop
  tid:=public.ensure_chat_thread(o.user_id,sid,o.paid_at);
  select jsonb_build_object('order_id',o.id,'order_number',o.number,'items',jsonb_agg(jsonb_build_object('id',i.id,'name',i.name,'quantity',i.quantity,'amount',public.item_paid_amount(i.id)))) into detail
   from public.order_items i where i.order_id=o.id and i.seller_id=sid;
  insert into public.chat_thread_messages(thread_id,author_id,kind,order_id,body,payload,created_at) values(tid,o.user_id,'purchase',o.id,'Đã mua hàng · '||o.number,detail,o.paid_at)
  on conflict(thread_id,order_id) where kind='purchase' do nothing returning id into mid;
  if mid is not null and p_notify and public.chat_thread_schema_version()=2 then insert into public.notifications(id,user_id,title,body,href) values('thread-chat:'||mid,sid,'Đơn hàng mới · '||o.number,'Người mua đã thanh toán. Mở cuộc trò chuyện để xem đơn hàng và hỗ trợ.','/messages?thread='||tid) on conflict(id) do nothing; end if;
 end loop;
end $$;
create function public.notify_thread_purchase() returns trigger language plpgsql security definer set search_path='' as $$
begin perform public.thread_purchase_event(new.id); return null; end $$;
create constraint trigger thread_paid_order after insert or update on public.orders deferrable initially deferred for each row execute function public.notify_thread_purchase();
do $$ declare oid uuid; begin for oid in select id from public.orders where paid_at is not null loop perform public.thread_purchase_event(oid,false); end loop; end $$;

create function public.thread_chat_alerts(p_actor uuid,p_ids text[]) returns jsonb language plpgsql stable security definer set search_path='' as $$
begin
 if not exists(select 1 from public.profiles where id=p_actor) or exists(select 1 from public.account_controls where user_id=p_actor and suspended) then raise exception 'Không có quyền truy cập'; end if;
 return coalesce((select jsonb_agg(jsonb_build_object('id',n.id,'kind','thread','conversation_id',t.id,'context','Tư vấn & hỗ trợ đơn hàng',
  'sender_name',case when h.author_id=t.seller_id then coalesce(nullif(s.seller_name,''),s.name) when h.author_id=t.buyer_id then b.name else 'KEYNEST hỗ trợ' end,
  'sender_avatar',case when h.author_id=t.seller_id then s.avatar_url when h.author_id=t.buyer_id then b.avatar_url else null end,
  'preview',coalesce(nullif(left(h.body,160),''),'Đã gửi ảnh hoặc tệp đính kèm'),'created_at',n.created_at) order by n.created_at desc)
  from public.chat_threads t cross join lateral public.chat_thread_history(t.id) h join public.notifications n on n.id=h.notice_id
  join public.profiles b on b.id=t.buyer_id join public.profiles s on s.id=t.seller_id
  where n.user_id=p_actor and n.read_at is null and n.id=any(p_ids) and p_actor in(t.buyer_id,t.seller_id)),'[]'::jsonb);
end $$;

create function public.thread_source_counts(p_actor uuid) returns jsonb language plpgsql stable security definer set search_path='' as $$
declare counts jsonb; orders jsonb; products jsonb;
begin
 counts:=public.thread_unread_counts(p_actor);
 select coalesce(jsonb_object_agg(i.id::text,coalesce((counts->>t.id::text)::integer,0)),'{}'::jsonb) into orders
 from public.chat_threads t join public.orders o on o.user_id=t.buyer_id join public.order_items i on i.order_id=o.id and i.seller_id=t.seller_id where p_actor in(t.buyer_id,t.seller_id);
 select coalesce(jsonb_object_agg(c.id::text,coalesce((counts->>t.id::text)::integer,0)),'{}'::jsonb) into products
 from public.chat_threads t join public.product_chats c on c.buyer_id=t.buyer_id and c.seller_id=t.seller_id where p_actor in(t.buyer_id,t.seller_id);
 return jsonb_build_object('orders',orders,'products',products,'threads',counts);
end $$;
revoke all on function public.thread_source_counts(uuid) from public,anon,authenticated;
grant execute on function public.thread_source_counts(uuid) to service_role;
alter function public.thread_source_counts(uuid) owner to postgres;

revoke all on function public.chat_thread_schema_version() from public,anon,authenticated;
grant execute on function public.chat_thread_schema_version() to service_role;
alter function public.chat_thread_schema_version() owner to postgres;

create function public.bridge_legacy_chat_thread() returns trigger language plpgsql security definer set search_path='' as $$
declare buyer uuid; seller uuid;
begin
 if tg_table_name='product_chats' then buyer:=new.buyer_id; seller:=new.seller_id;
 else select o.user_id,new.seller_id into buyer,seller from public.orders o where o.id=new.order_id; end if;
 if buyer is not null and seller is not null and buyer<>seller and exists(select 1 from public.profiles where id=seller and role<>'admin') then
  perform public.ensure_chat_thread(buyer,seller,clock_timestamp());
 end if;
 return null;
end $$;
create trigger thread_legacy_product after insert on public.product_chats for each row execute function public.bridge_legacy_chat_thread();
create trigger thread_legacy_order after insert on public.order_items for each row execute function public.bridge_legacy_chat_thread();
revoke all on function public.bridge_legacy_chat_thread() from public,anon,authenticated,service_role;
alter function public.bridge_legacy_chat_thread() owner to postgres;

do $$ declare obj text; begin
 foreach obj in array array['chat_threads','chat_thread_messages','chat_refund_batches'] loop
  execute format('alter table public.%I enable row level security',obj);
  execute format('revoke all on public.%I from public,anon,authenticated',obj);
  execute format('grant select,insert,update,delete on public.%I to service_role',obj);
  execute format('alter table public.%I owner to postgres',obj);
 end loop;
 foreach obj in array array['chat_thread_access(uuid,uuid)','ensure_chat_thread(uuid,uuid,timestamptz)','open_chat_thread(uuid,uuid,uuid,uuid)','chat_thread_history(uuid)','thread_item_status(uuid)',
  'thread_conversation(uuid,uuid,text,text,uuid,uuid[])','list_chat_threads(uuid,integer)','thread_unread_counts(uuid)','read_thread_messages(uuid,uuid,uuid[])','thread_attachment(uuid,uuid,uuid)',
  'reserve_thread_attachment(uuid,uuid,uuid,jsonb)','thread_purchase_event(uuid,boolean)','notify_thread_purchase()','thread_chat_alerts(uuid,text[])'] loop
  execute 'revoke all on function public.'||obj||' from public,anon,authenticated,service_role';
  execute 'alter function public.'||obj||' owner to postgres';
 end loop;
end $$;
grant execute on function public.open_chat_thread(uuid,uuid,uuid,uuid),public.thread_conversation(uuid,uuid,text,text,uuid,uuid[]),public.list_chat_threads(uuid,integer),public.thread_unread_counts(uuid),public.read_thread_messages(uuid,uuid,uuid[]),public.thread_attachment(uuid,uuid,uuid),public.reserve_thread_attachment(uuid,uuid,uuid,jsonb),public.thread_chat_alerts(uuid,text[]) to service_role;
notify pgrst,'reload schema';
commit;
-- KEYNEST STEP 076_buyer_seller_threads END

-- KEYNEST STEP 077_thread_warranty_refunds BEGIN
begin;

-- All selected items succeed together. Refunds keep the original per-item
-- discount allocation and recover already released seller revenue/debt.
create function public.refund_thread_items(p_actor uuid,p_thread uuid,p_action text,p_items uuid[],p_reason text,p_request uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare t public.chat_threads; previous public.chat_refund_batches; i public.order_items; o public.orders; d public.seller_disputes;
 seller public.profiles; w public.seller_withdrawals; tid uuid; mid uuid; amount bigint; recovered bigint; total bigint:=0; at timestamptz:=clock_timestamp();
 ids uuid[]; result jsonb:='[]'; actor_role text; administrator boolean;
begin
 t:=public.chat_thread_access(p_actor,p_thread);
 select role into actor_role from public.profiles where id=p_actor;
 administrator:=p_action='admin_refund' and actor_role='admin' and p_actor not in(t.buyer_id,t.seller_id);
 if (p_action='request' and p_actor<>t.buyer_id) or (p_action='refund' and (p_actor<>t.seller_id or actor_role<>'seller'))
  or p_action is null or p_action not in('request','refund','admin_refund') or (p_action='admin_refund' and not administrator)
  or (not administrator and exists(select 1 from public.account_controls where user_id in(t.buyer_id,t.seller_id) and suspended))
 then raise exception 'Không có quyền hoàn tiền sản phẩm'; end if;
 if p_items is null or cardinality(p_items) not between 1 and 50 or cardinality(p_items)<>(select count(distinct x) from unnest(p_items) x)
  or p_request is null or p_reason is null or char_length(btrim(p_reason)) not between 10 and 2000 then raise exception 'Chọn sản phẩm và nhập lý do từ 10 đến 2000 ký tự'; end if;
 select array_agg(x order by x) into ids from unnest(p_items) x;
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('thread-refund:'||p_actor::text||':'||p_request::text,0));
 select * into previous from public.chat_refund_batches where actor_id=p_actor and request_id=p_request;
 if found then
  if previous.thread_id<>p_thread or previous.action<>p_action or previous.item_ids<>ids or previous.reason<>btrim(p_reason) then raise exception 'Mã xác nhận đã được sử dụng'; end if;
  return public.thread_conversation(p_actor,p_thread);
 end if;
 -- Same lock order as the existing buyer/order/item financial operations.
 perform 1 from public.profiles where id=t.buyer_id for update;
 perform 1 from public.orders where id in(select order_id from public.order_items where id=any(ids)) order by id for update;
 perform 1 from public.order_items where id=any(ids) order by id for update;
 perform 1 from public.seller_disputes where item_id=any(ids) order by item_id for update;
 if (select count(*) from public.order_items oi join public.orders ord on ord.id=oi.order_id
  where oi.id=any(ids) and ord.user_id=t.buyer_id and oi.seller_id=t.seller_id and ord.paid_at is not null and ord.status in('processing','completed')
   and oi.refunded_at is null and oi.seller_reversed_at is null and oi.warranty_days>0
   and ((not administrator and (oi.delivered_at is null or oi.delivered_at+make_interval(days=>oi.warranty_days)>clock_timestamp()))
    or (administrator and exists(select 1 from public.seller_disputes sd where sd.item_id=oi.id and sd.status in('open','agreed')
      and (oi.delivered_at is null or sd.created_at<oi.delivered_at+make_interval(days=>oi.warranty_days)))))
   and not exists(select 1 from public.seller_disputes sd where sd.item_id=oi.id and (p_action='request' or sd.status not in('open','agreed') or sd.requested_by not in(t.buyer_id,t.seller_id))))<>cardinality(ids)
 then raise exception 'Có sản phẩm đã hết bảo hành, đã hoàn, đang có yêu cầu hoặc không thuộc cuộc trò chuyện. Chưa hoàn sản phẩm nào'; end if;
 -- A single batch is locked by buyer and orders; no partial state survives an
 -- invalid item, expiry, a concurrent payout/refund, or a failed ledger write.
 for i in select * from public.order_items where id=any(ids) order by id loop
  select * into o from public.orders where id=i.order_id;
  amount:=public.item_paid_amount(i.id); total:=total+amount;
  select * into d from public.seller_disputes where item_id=i.id;
  if d.item_id is null then
   insert into public.tickets(user_id,order_id,refund_item_id,kind,subject,message) values(t.buyer_id,o.id,i.id,'warranty',
    case when p_action='refund' then 'Người bán hoàn tiền · ' else 'Hoàn tiền sản phẩm · ' end||i.name||' · '||o.number,btrim(p_reason)) returning id into tid;
   insert into public.seller_disputes(order_id,item_id,requested_by,seller_id,ticket_id,reason,amount)
    values(o.id,i.id,p_actor,t.seller_id,tid,btrim(p_reason),amount) returning * into d;
  end if;
  if d.amount<>amount then raise exception 'Số tiền hoàn không khớp. Chưa hoàn sản phẩm nào'; end if;
  if p_action<>'request' then
   if i.seller_settled_at is not null then
    select * into seller from public.profiles where id=t.seller_id for update;
    for w in select * from public.seller_withdrawals where user_id=t.seller_id and status='pending' order by id for update loop
     update public.seller_withdrawals set status='cancelled',reason='Hủy để đối soát hoàn tiền bảo hành',resolved_at=at where id=w.id;
     update public.profiles set balance=balance+w.amount where id=t.seller_id;
     insert into public.wallet_ledger(user_id,amount,description) values(t.seller_id,w.amount,'Hủy yêu cầu rút '||w.id||' để đối soát');
    end loop;
    select * into seller from public.profiles where id=t.seller_id;
    recovered:=least(seller.balance,i.seller_net);
    update public.profiles set balance=balance-recovered,seller_debt=seller_debt+i.seller_net-recovered where id=t.seller_id;
    insert into public.wallet_ledger(user_id,amount,description) values(t.seller_id,-recovered,'Thu hồi doanh thu '||o.number||' · '||i.name);
   end if;
   update public.profiles set balance=balance+amount where id=t.buyer_id;
   insert into public.wallet_ledger(user_id,amount,description) values(t.buyer_id,amount,'Hoàn sản phẩm '||o.number||' · '||i.name||' · '||i.id);
   update public.order_items set refund_amount=amount,refunded_at=at,seller_reversed_at=at where id=i.id;
   update public.seller_disputes set status='refunded',resolution=btrim(p_reason),resolved_at=at where item_id=i.id;
   update public.tickets set status='closed',reply=btrim(p_reason),updated_at=at where id=d.ticket_id;
   if not exists(select 1 from public.order_items where order_id=o.id and refunded_at is null) then
    update public.orders set status='refunded',refunded_at=at,refund_method='wallet',refund_reason=btrim(p_reason),refund_ticket_id=d.ticket_id,refunded_by=p_actor where id=o.id;
   elsif o.status='processing' and not exists(select 1 from public.order_items where order_id=o.id and refunded_at is null and delivered_at is null) then update public.orders set status='completed' where id=o.id;
   end if;
   insert into public.audit_logs(user_id,action,target) values(p_actor,'refund_item_wallet',i.id::text);
   update public.notifications set read_at=coalesce(read_at,at) where id in('seller-refund:'||i.id,'seller-refund:'||o.id);
  end if;
  result:=result||jsonb_build_array(jsonb_build_object('id',i.id,'order_id',o.id,'order_number',o.number,'name',i.name,'quantity',i.quantity,'amount',amount));
 end loop;
 insert into public.chat_refund_batches(actor_id,request_id,thread_id,action,item_ids,reason) values(p_actor,p_request,t.id,p_action,ids,btrim(p_reason));
 insert into public.chat_thread_messages(thread_id,author_id,kind,body,payload) values(t.id,p_actor,
  case when p_action<>'request' then 'refund' else 'request' end,
  case when p_action<>'request' then 'Đã hoàn tiền vào ví người mua' else 'Yêu cầu hoàn tiền sản phẩm' end,
  jsonb_build_object('items',result,'amount',total,'reason',btrim(p_reason))) returning id into mid;
 insert into public.notifications(id,user_id,title,body,href) values('thread-chat:'||mid,case when p_action<>'request' then t.buyer_id else t.seller_id end,
  case when p_action<>'request' then 'Đã hoàn tiền sản phẩm' else 'Yêu cầu hoàn tiền' end,cardinality(ids)||' sản phẩm · '||total||' ₫','/messages?thread='||t.id);
 update public.chat_threads set updated_at=at where id=t.id;
 return public.thread_conversation(p_actor,t.id);
end $$;
revoke all on function public.refund_thread_items(uuid,uuid,text,uuid[],text,uuid) from public,anon,authenticated;
grant execute on function public.refund_thread_items(uuid,uuid,text,uuid[],text,uuid) to service_role;
alter function public.refund_thread_items(uuid,uuid,text,uuid[],text,uuid) owner to postgres;

-- Existing admin review continues to resolve warranty requests after payout.
-- Old requests keep their original behavior; only the new warranty workflow
-- enters the recovery path. Neither helper is callable directly by a service.
do $$ declare definition text; header text:='CREATE OR REPLACE FUNCTION public.complete_item_refund('; begin
 select pg_get_functiondef('public.complete_item_refund(uuid,uuid,text)'::regprocedure) into definition;
 if strpos(definition,header)<>1 then raise exception 'Item refund function header missing'; end if;
 execute replace(definition,header,'CREATE OR REPLACE FUNCTION public.complete_item_refund_before_threads(');
end $$;
revoke all on function public.complete_item_refund_before_threads(uuid,uuid,text) from public,anon,authenticated,service_role;
create or replace function public.complete_item_refund(p_item uuid,p_actor uuid,p_reason text) returns void language plpgsql security definer set search_path='' as $$
declare tid uuid;
begin
 select t.id into tid from public.chat_threads t join public.order_items oi on oi.seller_id=t.seller_id join public.orders o on o.id=oi.order_id and o.user_id=t.buyer_id
 where oi.id=p_item and oi.seller_settled_at is not null and p_actor not in(t.buyer_id,t.seller_id)
  and exists(select 1 from public.profiles where id=p_actor and role='admin')
  and exists(select 1 from public.chat_refund_batches b where b.thread_id=t.id and b.action='request' and p_item=any(b.item_ids));
 if tid is null then perform public.complete_item_refund_before_threads(p_item,p_actor,p_reason);
 else perform public.refund_thread_items(p_actor,tid,'admin_refund',array[p_item],p_reason,gen_random_uuid()); end if;
end $$;
revoke all on function public.complete_item_refund(uuid,uuid,text) from public,anon,authenticated,service_role;
alter function public.complete_item_refund(uuid,uuid,text) owner to postgres;
-- Activate the unified UI only once both schema and money operations exist.
-- Old notification links change with activation, retaining read receipts.
update public.notifications n set href='/messages?thread='||t.id from public.product_chat_messages m join public.product_chats c on c.id=m.chat_id join public.chat_threads t on t.buyer_id=c.buyer_id and t.seller_id=c.seller_id where n.id='product-chat:'||m.id;
update public.notifications n set href='/messages?thread='||t.id from public.seller_chat_messages m join public.order_items i on i.id=m.item_id join public.orders o on o.id=i.order_id join public.chat_threads t on t.buyer_id=o.user_id and t.seller_id=i.seller_id where n.id='seller-chat:'||m.id;
create or replace function public.chat_thread_schema_version() returns integer language sql stable security definer set search_path='' as $$ select 2 $$;
notify pgrst,'reload schema';
commit;
-- KEYNEST STEP 077_thread_warranty_refunds END
