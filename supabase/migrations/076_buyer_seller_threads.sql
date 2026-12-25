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
