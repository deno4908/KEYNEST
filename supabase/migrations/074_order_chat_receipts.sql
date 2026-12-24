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
