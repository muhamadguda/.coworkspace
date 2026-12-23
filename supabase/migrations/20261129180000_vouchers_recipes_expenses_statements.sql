-- Vouchers, recipes (stock by ingredient), expenses, station monthly statements.
-- Additive. The client calls staff_op8, which handles a checkout with a voucher and passes everything else to staff_op7.

-- ---------------------------------------------------------------------------
-- Expenses (owner). Production already has this table from an earlier branch; same shape here.
-- ---------------------------------------------------------------------------
create table if not exists public.expenses (
  id uuid primary key default gen_random_uuid(),
  business_day date not null,
  category text not null check (category in ('rent', 'salaries', 'utilities', 'internet', 'supplies', 'maintenance', 'marketing', 'other')),
  amount numeric(10,2) not null check (amount > 0 and amount < 100000000),
  method text not null default 'cash' check (method in ('cash', 'instapay', 'vodafone', 'bank', 'other')),
  note text not null default '' check (length(note) <= 200),
  created_at timestamptz not null default now(),
  created_by uuid default auth.uid()
);
create index if not exists expenses_business_day_idx on public.expenses (business_day);
alter table public.expenses enable row level security;
drop policy if exists owner_all on public.expenses;
create policy owner_all on public.expenses for all to authenticated using (public.is_owner()) with check (public.is_owner());

create or replace function public.trg_expense_audit() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'DELETE' then
    perform public.audit('expense_delete', 'expenses', old.id::text, to_jsonb(old));
    return old;
  end if;
  perform public.audit(case when tg_op = 'INSERT' then 'expense_add' else 'expense_edit' end, 'expenses', new.id::text, to_jsonb(new));
  return new;
end $$;
drop trigger if exists expense_audit on public.expenses;
create trigger expense_audit after insert or update or delete on public.expenses
  for each row execute function public.trg_expense_audit();
revoke execute on function public.trg_expense_audit() from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Vouchers: the owner makes codes; staff type one at checkout and it becomes the bill's discount.
-- ---------------------------------------------------------------------------
create table public.vouchers (
  id uuid primary key default gen_random_uuid(),
  code text not null unique check (code ~ '^[A-Z0-9-]{3,24}$'),
  kind text not null check (kind in ('amount', 'percent')),
  value numeric(10,2) not null check (value > 0),
  min_bill numeric(10,2) not null default 0 check (min_bill >= 0),
  max_uses int check (max_uses is null or max_uses > 0),
  uses int not null default 0,
  expires_on date,
  active boolean not null default true,
  note text not null default '' check (length(note) <= 200),
  created_at timestamptz not null default now(),
  created_by uuid default auth.uid(),
  check (kind <> 'percent' or value <= 100)
);
create table public.voucher_uses (
  id bigserial primary key,
  voucher_id uuid not null references public.vouchers(id) on delete cascade,
  bill_id uuid not null unique references public.bills(id) on delete cascade,
  amount numeric(10,2) not null,
  at timestamptz not null default now(),
  by uuid default auth.uid()
);
create index on public.voucher_uses (voucher_id);
alter table public.vouchers enable row level security;
alter table public.voucher_uses enable row level security;
create policy owner_all on public.vouchers for all to authenticated using (public.is_owner()) with check (public.is_owner());
create policy owner_read on public.voucher_uses for select to authenticated using (public.is_owner());

-- Staff: look a code up before checkout (needs internet).
create or replace function public.staff_check_voucher(p_code text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare v public.vouchers;
begin
  if not public.is_staff() then raise exception 'not_staff'; end if;
  select * into v from public.vouchers where code = upper(trim(p_code));
  if not found or not v.active then raise exception 'voucher_not_found'; end if;
  if v.expires_on is not null and v.expires_on < public.business_day(now()) then raise exception 'voucher_expired'; end if;
  if v.max_uses is not null and v.uses >= v.max_uses then raise exception 'voucher_used_up'; end if;
  return jsonb_build_object('code', v.code, 'kind', v.kind, 'value', v.value, 'min_bill', v.min_bill);
end $$;
revoke execute on function public.staff_check_voucher(text) from public, anon;
grant execute on function public.staff_check_voucher(text) to authenticated;

-- staff_op8: checkout with payload.voucher_code. The voucher replaces any typed discount and is
-- not held to the staff discount cap (the owner already approved it by making the code).
create or replace function public.staff_op8(op jsonb) returns jsonb
language plpgsql volatile security definer set search_path = public, extensions as $$
declare
  p jsonb := coalesce(op->'payload', '{}'::jsonb);
  v public.vouchers; v_bill public.bills; v_sub numeric; v_res jsonb;
  v_pct numeric; v_amt numeric;
begin
  if op->>'type' is distinct from 'checkout' or coalesce(trim(p->>'voucher_code'), '') = '' then
    return public.staff_op7(op);
  end if;
  if not exists (select 1 from public.staff_profiles where user_id = auth.uid() and active) then raise exception 'not_staff'; end if;
  -- Already applied (retry): let the chain answer "duplicate" without touching the voucher.
  if exists (select 1 from public.applied_ops where op_id = (op->>'id')::uuid) then return public.staff_op7(op); end if;

  select * into v from public.vouchers where code = upper(trim(p->>'voucher_code')) for update;
  if not found or not v.active then raise exception 'voucher_not_found'; end if;
  if v.expires_on is not null and v.expires_on < public.business_day(now()) then raise exception 'voucher_expired'; end if;
  if v.max_uses is not null and v.uses >= v.max_uses then raise exception 'voucher_used_up'; end if;
  select * into v_bill from public.bills where id = (p->>'bill_id')::uuid;
  if not found or v_bill.status <> 'open' then raise exception 'bill_not_open'; end if;
  v_sub := public.money(public.bill_items_total(v_bill.id) + v_bill.room_fee_share);
  if v_sub < v.min_bill then raise exception 'voucher_min_bill'; end if;

  p := p - 'voucher_code' || jsonb_build_object('discount_kind', v.kind, 'discount_value', v.value, 'discount_reason', 'Voucher ' || v.code);
  -- Lift the staff cap for this one call; same transaction, so nobody else sees it.
  select staff_discount_max_percent, staff_discount_max_amount into v_pct, v_amt from public.settings where id = 1 for update;
  update public.settings set staff_discount_max_percent = 100, staff_discount_max_amount = 99999999 where id = 1;
  v_res := public.staff_op7(jsonb_set(op, '{payload}', p));
  update public.settings set staff_discount_max_percent = v_pct, staff_discount_max_amount = v_amt where id = 1;

  select * into v_bill from public.bills where id = v_bill.id;
  insert into public.voucher_uses (voucher_id, bill_id, amount) values (v.id, v_bill.id, v_bill.discount_amount);
  update public.vouchers set uses = uses + 1 where id = v.id;
  return v_res;
end $$;
revoke execute on function public.staff_op8(jsonb) from public, anon;
grant execute on function public.staff_op8(jsonb) to authenticated;

-- A reopened bill gives its voucher back.
create or replace function public.trg_voucher_reopen() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_id uuid;
begin
  if old.status = 'closed' and new.status = 'open' then
    delete from public.voucher_uses where bill_id = new.id returning voucher_id into v_id;
    if v_id is not null then update public.vouchers set uses = greatest(uses - 1, 0) where id = v_id; end if;
  end if;
  return new;
end $$;
create trigger voucher_reopen after update of status on public.bills
  for each row execute function public.trg_voucher_reopen();
revoke execute on function public.trg_voucher_reopen() from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Recipes: ingredients (milk, beans…) with stock; a menu item uses some of each.
-- Selling the item takes its ingredients off. An item sells out when an ingredient runs out
-- and comes back when it is restocked (only if stock took it off, never a manual sold-out).
-- ---------------------------------------------------------------------------
create table public.ingredients (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(trim(name)) between 1 and 80),
  unit text not null default 'g' check (unit in ('g', 'kg', 'ml', 'l', 'pcs')),
  qty numeric(12,3) not null default 0,
  low_at numeric(12,3) not null default 0 check (low_at >= 0),
  cost numeric(10,4) not null default 0 check (cost >= 0), -- EGP per unit
  active boolean not null default true,
  created_at timestamptz not null default now()
);
create table public.recipe_lines (
  menu_item_id uuid not null references public.menu_items(id) on delete cascade,
  ingredient_id uuid not null references public.ingredients(id) on delete cascade,
  qty numeric(12,3) not null check (qty > 0),
  primary key (menu_item_id, ingredient_id)
);
create index on public.recipe_lines (ingredient_id);
create table public.ingredient_moves (
  id bigserial primary key,
  ingredient_id uuid not null references public.ingredients(id) on delete cascade,
  delta numeric(12,3) not null,
  qty_after numeric(12,3) not null,
  reason text not null check (reason in ('sale', 'void', 'cancel', 'restock', 'count', 'waste')),
  ref text,
  note text not null default '',
  at timestamptz not null default now(),
  by uuid default auth.uid()
);
create index on public.ingredient_moves (ingredient_id, at desc);
alter table public.ingredients enable row level security;
alter table public.recipe_lines enable row level security;
alter table public.ingredient_moves enable row level security;
create policy staff_read on public.ingredients for select to authenticated using (public.is_staff());
create policy owner_write on public.ingredients for all to authenticated using (public.is_owner()) with check (public.is_owner());
create policy staff_read on public.recipe_lines for select to authenticated using (public.is_staff());
create policy owner_write on public.recipe_lines for all to authenticated using (public.is_owner()) with check (public.is_owner());
create policy staff_read on public.ingredient_moves for select to authenticated using (public.is_staff());

-- Turns items on/off from their ingredients.
create or replace function public.recipe_availability(p_ingredient uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  -- Out: any item using an ingredient that ran out.
  update public.menu_items m set available = false, stock_auto_off = true
  where m.available and exists (
    select 1 from public.recipe_lines r join public.ingredients i on i.id = r.ingredient_id
    where r.menu_item_id = m.id and i.active and i.qty < r.qty)
    and m.id in (select menu_item_id from public.recipe_lines where ingredient_id = p_ingredient);
  -- Back: stock took it off, every ingredient covers one more, and its own stock (if tracked) is there.
  update public.menu_items m set available = true, stock_auto_off = false
  where not m.available and m.stock_auto_off and (not m.track_stock or m.stock_qty > 0)
    and m.id in (select menu_item_id from public.recipe_lines where ingredient_id = p_ingredient)
    and not exists (
      select 1 from public.recipe_lines r join public.ingredients i on i.id = r.ingredient_id
      where r.menu_item_id = m.id and i.active and i.qty < r.qty);
end $$;

create or replace function public.ingredient_apply(p_ing uuid, p_delta numeric, p_reason text, p_ref text, p_note text default '')
returns void language plpgsql security definer set search_path = public as $$
declare v_after numeric;
begin
  if coalesce(p_delta, 0) = 0 then return; end if;
  update public.ingredients set qty = qty + p_delta where id = p_ing returning qty into v_after;
  if not found then return; end if;
  insert into public.ingredient_moves (ingredient_id, delta, qty_after, reason, ref, note) values (p_ing, p_delta, v_after, p_reason, p_ref, left(coalesce(p_note, ''), 200));
  perform public.recipe_availability(p_ing);
end $$;

-- stock_apply is called for every sale, void and cancel; it now moves the recipe too.
create or replace function public.stock_apply(p_item uuid, p_delta numeric, p_reason text, p_ref text, p_note text default '')
returns void language plpgsql security definer set search_path = public as $$
declare m public.menu_items; r record;
begin
  if p_item is null or coalesce(p_delta, 0) = 0 or not public.is_staff() then return; end if;
  if p_reason in ('sale', 'void', 'cancel') then
    for r in select ingredient_id, qty from public.recipe_lines where menu_item_id = p_item loop
      perform public.ingredient_apply(r.ingredient_id, p_delta * r.qty, p_reason, p_ref);
    end loop;
  end if;
  update public.menu_items set stock_qty = stock_qty + p_delta where id = p_item and track_stock returning * into m;
  if not found then return; end if;
  insert into public.stock_moves (menu_item_id, delta, qty_after, reason, ref, note) values (p_item, p_delta, m.stock_qty, p_reason, p_ref, left(coalesce(p_note, ''), 200));
  if m.stock_qty <= 0 and m.available then
    update public.menu_items set available = false, stock_auto_off = true where id = p_item;
  elsif m.stock_qty > 0 and not m.available and m.stock_auto_off
    and not exists (select 1 from public.recipe_lines rl join public.ingredients i on i.id = rl.ingredient_id
                    where rl.menu_item_id = p_item and i.active and i.qty < rl.qty) then
    update public.menu_items set available = true, stock_auto_off = false where id = p_item;
  end if;
end $$;

-- Staff: restock, count or waste an ingredient (needs internet). Count sets the amount on hand.
create or replace function public.staff_ingredient_adjust(p_ingredient uuid, p_reason text, p_qty numeric, p_note text default '')
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_now numeric; v_delta numeric;
begin
  if not public.is_staff() then raise exception 'not_staff'; end if;
  if p_reason not in ('restock', 'count', 'waste') or p_qty is null or p_qty < 0 then raise exception 'bad_amount'; end if;
  select qty into v_now from public.ingredients where id = p_ingredient for update;
  if not found then raise exception 'not_found'; end if;
  v_delta := case p_reason when 'restock' then p_qty when 'waste' then -p_qty else p_qty - v_now end;
  perform public.ingredient_apply(p_ingredient, v_delta, p_reason, null, p_note);
  return jsonb_build_object('qty', v_now + v_delta);
end $$;
revoke execute on function public.staff_ingredient_adjust(uuid, text, numeric, text) from public, anon;
grant execute on function public.staff_ingredient_adjust(uuid, text, numeric, text) to authenticated;
revoke execute on function public.ingredient_apply(uuid, numeric, text, text, text) from public, anon, authenticated;
revoke execute on function public.recipe_availability(uuid) from public, anon, authenticated;
revoke execute on function public.stock_apply(uuid, numeric, text, text, text) from public, anon, authenticated;

-- Owner saved a recipe: re-check that item right away.
create or replace function public.trg_recipe_changed() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  perform public.recipe_availability(case when tg_op = 'DELETE' then old.ingredient_id else new.ingredient_id end);
  return null;
end $$;
create trigger recipe_changed after insert or update or delete on public.recipe_lines
  for each row execute function public.trg_recipe_changed();
revoke execute on function public.trg_recipe_changed() from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Station monthly statement (owner): every line ordered on the station's account in a month,
-- the payments made in it, and what the station owes now.
-- ---------------------------------------------------------------------------
create or replace function public.owner_station_statement(p_station uuid, p_month date) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare s public.stations; c public.customers; v_from date := date_trunc('month', p_month)::date; v_to date;
begin
  if not public.is_owner() then raise exception 'not_owner'; end if;
  v_to := (v_from + interval '1 month')::date - 1;
  select * into s from public.stations where id = p_station;
  if not found then raise exception 'not_found'; end if;
  select * into c from public.customers where id = s.account_customer_id;
  return jsonb_build_object(
    'station', s.name, 'phone', c.phone, 'code', c.code, 'from', v_from, 'to', v_to,
    'outstanding', public.customer_outstanding(c.id),
    'lines', coalesce((
      select jsonb_agg(jsonb_build_object('at', o.created_at, 'day', public.business_day(o.created_at),
        'who', coalesce(nullif(m.name, ''), m.phone, ''),
        'name_ar', i.name_ar, 'name_en', i.name_en, 'qty', i.qty, 'unit_price', i.unit_price, 'amount', public.money(i.qty * i.unit_price)) order by o.created_at)
      from public.orders o join public.bills b on b.id = o.bill_id join public.order_items i on i.order_id = o.id
        left join public.customers m on m.id = o.ordered_by
      where b.customer_id = c.id and o.status in ('accepted', 'served') and i.voided_at is null
        and public.business_day(o.created_at) between v_from and v_to), '[]'::jsonb),
    'discounts', coalesce((
      select jsonb_agg(jsonb_build_object('day', b.business_day, 'reason', b.discount_reason, 'amount', b.discount_amount) order by b.closed_at)
      from public.bills b where b.customer_id = c.id and b.status = 'closed' and b.discount_amount > 0 and b.business_day between v_from and v_to), '[]'::jsonb),
    'payments', coalesce((
      select jsonb_agg(jsonb_build_object('day', p.business_day, 'method', p.method, 'kind', p.kind, 'amount', p.amount) order by p.paid_at)
      from public.payments p join public.bills b on b.id = p.bill_id
      where b.customer_id = c.id and p.business_day between v_from and v_to), '[]'::jsonb)
  );
end $$;
revoke execute on function public.owner_station_statement(uuid, date) from public, anon;
grant execute on function public.owner_station_statement(uuid, date) to authenticated;

alter publication supabase_realtime add table public.ingredients;
