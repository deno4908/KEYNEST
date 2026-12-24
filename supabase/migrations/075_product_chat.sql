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
