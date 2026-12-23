-- Cancellations: one list of every cancelled item, with who, when and why.
--
-- An order cancel used to keep no time of its own (reports used the order's created time),
-- so orders get cancelled_at, set by a trigger on every path that cancels, and filled for
-- past cancels from the audit log.

alter table public.orders add column if not exists cancelled_at timestamptz;

create or replace function public.orders_cancelled_at() returns trigger
language plpgsql set search_path = public as $$
begin
  if new.status = 'cancelled' and old.status is distinct from 'cancelled' then
    new.cancelled_at := coalesce(new.cancelled_at, now());
  end if;
  return new;
end $$;

drop trigger if exists orders_cancelled_at on public.orders;
create trigger orders_cancelled_at before update of status on public.orders
  for each row execute function public.orders_cancelled_at();

update public.orders o set cancelled_at = a.at
from (select entity_id, min(at) as at from public.audit_log where action = 'cancel_order' and entity = 'orders' group by entity_id) a
where o.status = 'cancelled' and o.cancelled_at is null and a.entity_id = o.id::text;

-- Item by item: each item of a cancelled order (reason = the order's), and each item removed
-- on its own (its own reason). An item removed before its order was cancelled shows once, as removed.
-- Owners see any days; other staff (and a call with no dates) get the current business day.
create or replace function public.staff_cancellations(p_from date, p_to date) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare v_role text; v_from date := p_from; v_to date := p_to;
begin
  select role into v_role from public.staff_profiles where user_id = auth.uid() and active;
  if v_role is null then raise exception 'not_staff'; end if;
  if v_role <> 'owner' or p_from is null then
    v_from := public.business_day(now());
    v_to := v_from;
  end if;
  if v_from is null or v_to is null or v_to < v_from or v_to - v_from > 366 then raise exception 'bad_range'; end if;
  return jsonb_build_object('from', v_from, 'to', v_to, 'rows', coalesce((
    select jsonb_agg(x order by x->>'at' desc) from (
      select jsonb_build_object(
        'kind', 'order', 'item_id', oi.id, 'order_id', o.id, 'bill_id', o.bill_id, 'place_id', b.place_id,
        'customer', coalesce(nullif(c.name, ''), c.phone), 'phone', c.phone,
        'name_ar', oi.name_ar, 'name_en', oi.name_en, 'qty', oi.qty, 'amount', oi.qty * oi.unit_price,
        'reason', o.cancel_reason, 'by', sp.name, 'at', coalesce(o.cancelled_at, o.created_at),
        'order_items', (select count(*) from public.order_items x where x.order_id = o.id and x.voided_at is null)) as x
      from public.orders o
      join public.order_items oi on oi.order_id = o.id and oi.voided_at is null
      left join public.bills b on b.id = o.bill_id
      left join public.customers c on c.id = o.customer_id
      left join public.staff_profiles sp on sp.user_id = o.cancelled_by
      where o.status = 'cancelled' and public.business_day(coalesce(o.cancelled_at, o.created_at)) between v_from and v_to
      union all
      select jsonb_build_object(
        'kind', 'item', 'item_id', oi.id, 'order_id', o.id, 'bill_id', o.bill_id, 'place_id', b.place_id,
        'customer', coalesce(nullif(c.name, ''), c.phone), 'phone', c.phone,
        'name_ar', oi.name_ar, 'name_en', oi.name_en, 'qty', oi.qty, 'amount', oi.qty * oi.unit_price,
        'reason', oi.void_reason, 'by', sp.name, 'at', oi.voided_at, 'order_items', 1)
      from public.order_items oi
      join public.orders o on o.id = oi.order_id
      left join public.bills b on b.id = o.bill_id
      left join public.customers c on c.id = o.customer_id
      left join public.staff_profiles sp on sp.user_id = oi.voided_by
      where oi.voided_at is not null and public.business_day(oi.voided_at) between v_from and v_to
    ) q), '[]'::jsonb));
end $$;

revoke all on function public.staff_cancellations(date, date) from public, anon;
grant execute on function public.staff_cancellations(date, date) to authenticated;
revoke all on function public.orders_cancelled_at() from public, anon, authenticated;
