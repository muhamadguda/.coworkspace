-- A bill with no phone (takeaway, wherever it was moved) can never go on pay later: the debt would
-- belong to nobody. Not even with the owner's OK. To pay later, staff first move the bill to a
-- customer with a phone (Move > Customer), which makes it that customer's normal bill.
--
-- Enforced on the bills table itself, so every path is covered: checkout, partial payment, a
-- reopened bill closed again, a queued offline checkout, and any bill moved onto a takeaway row.
-- Rows already written are left as they are; only a new or changed pay-later amount is checked.

create or replace function public.bill_no_phone_no_debt() returns trigger
language plpgsql set search_path = public as $$
begin
  if new.pay_later > 0
     and (tg_op = 'INSERT' or new.pay_later is distinct from old.pay_later or new.customer_id is distinct from old.customer_id)
     and exists (select 1 from public.customers c where c.id = new.customer_id and c.phone like 'takeaway-%') then
    raise exception 'no_phone_pay_later';
  end if;
  return new;
end $$;
revoke all on function public.bill_no_phone_no_debt() from public, anon, authenticated;

drop trigger if exists no_phone_pay_later on public.bills;
create trigger no_phone_pay_later before insert or update of pay_later, customer_id on public.bills
  for each row execute function public.bill_no_phone_no_debt();

-- A customer's bill can't be handed to a takeaway row (it would lose its phone, and with it pay later).
do $$
declare d text; anchor text := E'  if p_type = ''shift_end''';
begin
  d := pg_get_functiondef('public.staff_op_guard(text,jsonb,uuid)'::regprocedure);
  if position('takeaway_target' in d) > 0 then return; end if;
  if position(anchor in d) = 0 then raise exception 'patch staff_op_guard failed'; end if;
  d := replace(d, anchor, $blk$  if p_type = 'move_bill_to_customer' and exists (
       select 1 from public.customers where id = public.resolve_customer((p->>'customer_id')::uuid) and phone like 'takeaway-%') then
    raise exception 'takeaway_target';
  end if;
$blk$ || anchor);
  execute d;
end $$;
revoke all on function public.staff_op_guard(text, jsonb, uuid) from public, anon, authenticated;
