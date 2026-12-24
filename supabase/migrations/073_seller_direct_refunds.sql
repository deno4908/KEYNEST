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
