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
