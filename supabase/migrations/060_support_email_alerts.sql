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
