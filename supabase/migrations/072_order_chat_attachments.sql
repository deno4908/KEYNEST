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
