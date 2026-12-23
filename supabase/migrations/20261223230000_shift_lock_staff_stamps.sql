-- Shift lock, and a name on every counter action.
--
-- 1. The lock. Until now the server only checked that the caller was active staff, so while one person's
--    till was open anyone else signed in (on their own phone or on the counter tablet) could take orders,
--    cancel, discount, check out and move bills on that shift. staff_op9 could also be called directly,
--    which skipped the "handoff waiting" check of staff_op10.
--    Now, while a till is open, only the person who opened it, or an owner, can change anything at the
--    counter. Anyone signed in can still serve a ready order, answer a call button and dismiss a room alert
--    (all stamped with their name). To work the counter, the person on shift hands the till over to them
--    (close + confirm), as before. Once someone has handed their till over, their own shift is over too.
--    The till that counts is the one open when the change was made (offline work keeps its time), or the
--    one open now when the change falls in a gap.
--
-- 2. Names. Every counter change lands in staff_actions with who, when, the till it was made on and what
--    it touched. The records themselves keep who did each step: order taken / accepted / served /
--    cancelled, item cancelled, bill opened / closed / reopened, discount (VIP too), payment taken / voided,
--    booking made / decided, room started / ended. Older records keep what they had; nothing is guessed.

-- ---------------------------------------------------------------------------
-- Per-record stamps that were missing
-- ---------------------------------------------------------------------------
alter table public.orders add column if not exists created_by uuid;
alter table public.orders add column if not exists served_by uuid;
alter table public.payments add column if not exists voided_by uuid;
alter table public.bookings add column if not exists created_by uuid;
alter table public.bills add column if not exists reopened_by uuid;
alter table public.bills add column if not exists reopened_at timestamptz;

-- The signed-in staff member, or null (a customer, the server, a scheduled job).
create or replace function public.acting_staff() returns uuid
language sql stable security definer set search_path = public as $$
  select user_id from public.staff_profiles where user_id = auth.uid();
$$;
revoke all on function public.acting_staff() from public, anon, authenticated;

create or replace function public.trg_stamp_orders() returns trigger
language plpgsql security definer set search_path = public as $$
declare v uuid := public.acting_staff();
begin
  if v is null then return new; end if;
  if tg_op = 'INSERT' then
    new.created_by := coalesce(new.created_by, v);
    if new.accepted_at is not null then new.accepted_by := coalesce(new.accepted_by, v); end if;
    if new.served_at is not null then new.served_by := coalesce(new.served_by, v); end if;
    return new;
  end if;
  if new.accepted_at is not null and old.accepted_at is null then new.accepted_by := v; end if;
  if new.served_at is not null and old.served_at is null then new.served_by := v; end if;
  if new.status in ('cancelled', 'rejected') and new.status is distinct from old.status then new.cancelled_by := v; end if;
  return new;
end $$;
revoke all on function public.trg_stamp_orders() from public, anon, authenticated;
drop trigger if exists zz_stamp_orders on public.orders;
create trigger zz_stamp_orders before insert or update on public.orders for each row execute function public.trg_stamp_orders();

create or replace function public.trg_stamp_order_items() returns trigger
language plpgsql security definer set search_path = public as $$
declare v uuid := public.acting_staff();
begin
  if v is null then return new; end if;
  if new.voided_at is not null and (tg_op = 'INSERT' or old.voided_at is null) then new.voided_by := coalesce(new.voided_by, v); end if;
  return new;
end $$;
revoke all on function public.trg_stamp_order_items() from public, anon, authenticated;
drop trigger if exists zz_stamp_order_items on public.order_items;
create trigger zz_stamp_order_items before insert or update on public.order_items for each row execute function public.trg_stamp_order_items();

create or replace function public.trg_stamp_bills() returns trigger
language plpgsql security definer set search_path = public as $$
declare v uuid := public.acting_staff();
begin
  if v is null then return new; end if;
  if tg_op = 'INSERT' then
    new.opened_by := coalesce(new.opened_by, v);
    if new.discount_amount > 0 then new.discount_by := coalesce(new.discount_by, v); end if;
    return new;
  end if;
  if new.status = 'closed' and old.status is distinct from 'closed' then new.closed_by := v; end if;
  if new.status = 'open' and old.status = 'closed' then
    new.reopened_by := v;
    new.reopened_at := now();
  end if;
  -- A discount (typed or VIP) set or changed: whoever did it.
  if coalesce(new.discount_amount, 0) > 0
     and (new.discount_amount is distinct from old.discount_amount or new.discount_kind is distinct from old.discount_kind) then
    new.discount_by := v;
  end if;
  return new;
end $$;
revoke all on function public.trg_stamp_bills() from public, anon, authenticated;
drop trigger if exists zz_stamp_bills on public.bills;
create trigger zz_stamp_bills before insert or update on public.bills for each row execute function public.trg_stamp_bills();

create or replace function public.trg_stamp_payments() returns trigger
language plpgsql security definer set search_path = public as $$
declare v uuid := public.acting_staff();
begin
  if v is null then return new; end if;
  if tg_op = 'INSERT' then new.created_by := coalesce(new.created_by, v); end if;
  if new.voided_at is not null and (tg_op = 'INSERT' or old.voided_at is null) then new.voided_by := coalesce(new.voided_by, v); end if;
  return new;
end $$;
revoke all on function public.trg_stamp_payments() from public, anon, authenticated;
drop trigger if exists zz_stamp_payments on public.payments;
create trigger zz_stamp_payments before insert or update on public.payments for each row execute function public.trg_stamp_payments();

create or replace function public.trg_stamp_bookings() returns trigger
language plpgsql security definer set search_path = public as $$
declare v uuid := public.acting_staff();
begin
  if v is null then return new; end if;
  if tg_op = 'INSERT' then
    new.created_by := coalesce(new.created_by, v);
    if new.status in ('confirmed', 'rejected', 'cancelled', 'no_show') then
      new.decided_by := coalesce(new.decided_by, v);
      new.decided_at := coalesce(new.decided_at, now());
    end if;
    return new;
  end if;
  -- Accepted, turned down, cancelled or marked no-show at the counter. Starting the room is the room's own stamp.
  if new.status in ('confirmed', 'rejected', 'cancelled', 'no_show') and new.status is distinct from old.status then
    new.decided_by := v;
    new.decided_at := coalesce(new.decided_at, now());
  end if;
  return new;
end $$;
revoke all on function public.trg_stamp_bookings() from public, anon, authenticated;
drop trigger if exists zz_stamp_bookings on public.bookings;
create trigger zz_stamp_bookings before insert or update on public.bookings for each row execute function public.trg_stamp_bookings();

create or replace function public.trg_stamp_sessions() returns trigger
language plpgsql security definer set search_path = public as $$
declare v uuid := public.acting_staff();
begin
  if v is null then return new; end if;
  if tg_op = 'INSERT' then
    new.started_by := coalesce(new.started_by, v);
    return new;
  end if;
  if new.ended_at is not null and old.ended_at is null then new.ended_by := coalesce(new.ended_by, v); end if;
  return new;
end $$;
revoke all on function public.trg_stamp_sessions() from public, anon, authenticated;
drop trigger if exists zz_stamp_sessions on public.room_sessions;
create trigger zz_stamp_sessions before insert or update on public.room_sessions for each row execute function public.trg_stamp_sessions();

-- ---------------------------------------------------------------------------
-- The action log: one row per counter change that went through
-- ---------------------------------------------------------------------------
create table if not exists public.staff_actions (
  id bigserial primary key,
  at timestamptz not null default now(),   -- when it was applied
  done_at timestamptz,                     -- when it was made on the device (offline work)
  op_id uuid unique,
  actor uuid,
  type text not null,
  till_id uuid,
  bill_id uuid,
  order_id uuid,
  booking_id uuid,
  session_id uuid,
  customer_id uuid,
  details jsonb not null default '{}'::jsonb
);
create index if not exists staff_actions_at_idx on public.staff_actions (at desc);
create index if not exists staff_actions_actor_idx on public.staff_actions (actor, at desc);
create index if not exists staff_actions_bill_idx on public.staff_actions (bill_id) where bill_id is not null;
create index if not exists staff_actions_order_idx on public.staff_actions (order_id) where order_id is not null;
create index if not exists staff_actions_booking_idx on public.staff_actions (booking_id) where booking_id is not null;
create index if not exists staff_actions_till_idx on public.staff_actions (till_id) where till_id is not null;
alter table public.staff_actions enable row level security;
drop policy if exists owner_read on public.staff_actions;
create policy owner_read on public.staff_actions for select to authenticated using (public.is_owner());
revoke all on public.staff_actions from anon;
revoke insert, update, delete on public.staff_actions from authenticated;
revoke all on sequence public.staff_actions_id_seq from anon, authenticated;

-- Write one log row for an op that was applied.
create or replace function public.log_staff_action(op jsonb, res jsonb, p_uid uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
  v_type text := op->>'type';
  p jsonb := coalesce(op->'payload', '{}'::jsonb);
  v_at timestamptz := least(coalesce((op->>'at')::timestamptz, now()), now());
  v_order uuid; v_bill uuid; v_booking uuid; v_session uuid; v_customer uuid; v_till uuid; v_details jsonb;
begin
  if coalesce((res->>'duplicate')::boolean, false) then return; end if;
  -- Ids in the payload (each op names its own keys).
  v_order := case
    when v_type in ('staff_order', 'accept_order', 'reject_order', 'serve_order', 'cancel_order') then nullif(p->>'order_id', '')::uuid
    when v_type in ('edit_item', 'cancel_part', 'edit_options') then (select order_id from public.order_items where id = nullif(p->>'item_id', '')::uuid)
  end;
  v_bill := coalesce(
    case when v_type in ('open_bill', 'open_takeaway') then nullif(p->>'id', '')::uuid end,
    nullif(res->>'bill_id', '')::uuid,
    nullif(p->>'bill_id', '')::uuid,
    (select bill_id from public.orders where id = v_order));
  v_bill := coalesce((select bill_id from public.bill_aliases where alias_id = v_bill), v_bill);
  v_booking := case
    when v_type = 'booking_create' then nullif(p->>'id', '')::uuid
    else nullif(p->>'booking_id', '')::uuid end;
  v_session := case
    when v_type = 'start_session' then nullif(p->>'id', '')::uuid
    else nullif(p->>'session_id', '')::uuid end;
  v_customer := coalesce(nullif(p->>'customer_id', '')::uuid, (select customer_id from public.bills where id = v_bill));
  select id into v_till from public.tills where opened_at <= v_at and (closed_at is null or v_at < closed_at) order by opened_at desc limit 1;
  if v_type in ('till_handoff') then v_till := nullif(p->>'till_id', '')::uuid; end if;
  if v_type in ('till_open', 'till_receive') then v_till := nullif(p->>'id', '')::uuid; end if;
  -- What was done, kept short. Counts and long item lists are summed up rather than copied.
  v_details := p - 'counts' - 'lines' - 'items' - 'shares';
  if jsonb_typeof(p->'items') = 'array' then v_details := v_details || jsonb_build_object('items', jsonb_array_length(p->'items')); end if;
  if jsonb_typeof(p->'lines') = 'array' then v_details := v_details || jsonb_build_object('lines', jsonb_array_length(p->'lines')); end if;
  if v_type = 'checkout' then
    v_details := v_details || coalesce((select jsonb_build_object('total', total, 'discount', discount_amount, 'discount_kind', discount_kind, 'pay_later', pay_later)
      from public.bills where id = v_bill), '{}'::jsonb);
  end if;
  if length(v_details::text) > 2000 then v_details := jsonb_build_object('truncated', true); end if;
  insert into public.staff_actions (done_at, op_id, actor, type, till_id, bill_id, order_id, booking_id, session_id, customer_id, details)
  values (v_at, nullif(op->>'id', '')::uuid, p_uid, v_type, v_till, v_bill, v_order, v_booking, v_session, v_customer, v_details)
  on conflict (op_id) do nothing;
end $$;
revoke all on function public.log_staff_action(jsonb, jsonb, uuid) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- The lock
-- ---------------------------------------------------------------------------
-- Changes anyone signed in may make on someone else's shift: no money, no order changes.
create or replace function public.shift_free_op(p_type text) returns boolean
language sql immutable as $$
  select p_type in ('serve_order', 'handle_call', 'ack_session_alert', 'till_open', 'till_handoff', 'till_receive');
$$;

-- Whose shift a change at p_at belongs to, if it isn't p_uid's: the till open then (or open now, when
-- p_at falls in a gap), or p_uid's own till already handed over. Null when p_uid may act.
create or replace function public.shift_lock_owner(p_uid uuid, p_at timestamptz) returns uuid
language plpgsql stable security definer set search_path = public as $$
declare t public.tills;
begin
  if exists (select 1 from public.staff_profiles where user_id = p_uid and active and role = 'owner') then return null; end if;
  select * into t from public.tills where opened_at <= p_at and (closed_at is null or p_at < closed_at) order by opened_at desc limit 1;
  if not found then select * into t from public.tills where closed_at is null; end if;
  if found then
    return case when t.opened_by = p_uid then null else t.opened_by end;
  end if;
  -- No till open: my till waiting for its confirm means my shift is over.
  if exists (select 1 from public.tills where closed_at is not null and received_at is null and opened_by = p_uid and closed_at <= p_at) then
    return p_uid;
  end if;
  return null;
end $$;
revoke all on function public.shift_lock_owner(uuid, timestamptz) from public, anon, authenticated;

-- Counter entry point (same name, so open tablets keep working): the lock, then the handoff check, then
-- the chain; every change that went through is logged with who made it.
create or replace function public.staff_op10(op jsonb) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare
  v_uid uuid := auth.uid();
  v_type text := op->>'type';
  v_at timestamptz := least(coalesce((op->>'at')::timestamptz, now()), now());
  v_new boolean;
  v_res jsonb;
begin
  if not exists (select 1 from public.staff_profiles where user_id = v_uid and active) then raise exception 'not_staff'; end if;
  if now() - v_at > interval '12 hours' then v_at := now(); end if;
  v_new := (op->>'id') is not null and not exists (select 1 from public.applied_ops where op_id = (op->>'id')::uuid);

  if v_new and not public.shift_free_op(v_type) and public.shift_lock_owner(v_uid, v_at) is not null then
    raise exception 'shift_locked';
  end if;

  perform public.attendance_sweep();
  if v_type in ('till_open', 'till_handoff', 'till_receive') then
    v_res := public.staff_till_op(op);
  else
    if v_new and v_type in ('checkout', 'pay_debt', 'cash_out', 'staff_order', 'sell_bundle', 'start_session', 'open_takeaway')
       and not exists (select 1 from public.staff_profiles where user_id = v_uid and role = 'owner') then
      if exists (select 1 from public.tills where closed_at <= v_at and (received_at is null or received_at > v_at)) then
        raise exception 'till_handoff_pending';
      end if;
    end if;
    v_res := public.staff_op9(op);
  end if;

  if v_new and coalesce(v_res->>'error', '') = '' then perform public.log_staff_action(op, v_res, v_uid); end if;
  return v_res;
end $$;
revoke all on function public.staff_op10(jsonb) from public, anon;
grant execute on function public.staff_op10(jsonb) to authenticated;

-- The older entry point is no longer callable from the app: it skipped the checks above.
revoke execute on function public.staff_op9(jsonb) from public, anon, authenticated;

-- Raw-ingredient stock counts follow the same lock.
create or replace function public.staff_ingredient_adjust(p_ingredient uuid, p_reason text, p_qty numeric, p_note text default '')
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_now numeric; v_delta numeric;
begin
  if not public.is_staff() then raise exception 'not_staff'; end if;
  if public.shift_lock_owner(auth.uid(), now()) is not null then raise exception 'shift_locked'; end if;
  if p_reason not in ('restock', 'count', 'waste') or p_qty is null or p_qty < 0 then raise exception 'bad_amount'; end if;
  select qty into v_now from public.ingredients where id = p_ingredient for update;
  if not found then raise exception 'not_found'; end if;
  v_delta := case p_reason when 'restock' then p_qty when 'waste' then -p_qty else p_qty - v_now end;
  perform public.ingredient_apply(p_ingredient, v_delta, p_reason, null, p_note);
  insert into public.staff_actions (done_at, actor, type, till_id, details)
  values (now(), auth.uid(), 'ingredient_adjust',
    (select id from public.tills where closed_at is null),
    jsonb_build_object('ingredient_id', p_ingredient, 'reason', p_reason, 'qty', p_qty, 'delta', v_delta, 'note', left(coalesce(p_note, ''), 200)));
  return jsonb_build_object('qty', v_now + v_delta);
end $$;
revoke execute on function public.staff_ingredient_adjust(uuid, text, numeric, text) from public, anon;
grant execute on function public.staff_ingredient_adjust(uuid, text, numeric, text) to authenticated;

-- The owner reopening a bill is logged too.
create or replace function public.trg_log_reopen() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.status = 'open' and old.status = 'closed' and public.acting_staff() is not null then
    insert into public.staff_actions (done_at, actor, type, till_id, bill_id, customer_id, details)
    values (now(), public.acting_staff(), 'reopen_bill', (select id from public.tills where closed_at is null), new.id, new.customer_id,
      jsonb_build_object('total', old.total));
  end if;
  return null;
end $$;
revoke all on function public.trg_log_reopen() from public, anon, authenticated;
drop trigger if exists zz_log_reopen on public.bills;
create trigger zz_log_reopen after update on public.bills for each row execute function public.trg_log_reopen();

-- ---------------------------------------------------------------------------
-- Snapshot: everyone's name (former staff too), so every stamp can show one.
-- ---------------------------------------------------------------------------
do $$
declare d text;
begin
  d := pg_get_functiondef('public.staff_snapshot3()'::regprocedure);
  if position('''names''' in d) > 0 then return; end if;
  if position(E'    ''team'', coalesce(' in d) = 0 then raise exception 'patch staff_snapshot3 failed'; end if;
  d := replace(d, E'    ''team'', coalesce(',
    E'    ''names'', coalesce((select jsonb_object_agg(user_id, name) from public.staff_profiles), ''{}''::jsonb),\n    ''team'', coalesce(');
  execute d;
end $$;

-- ---------------------------------------------------------------------------
-- Day report: who did each step on each bill, and the bill's history.
-- ---------------------------------------------------------------------------
create or replace function public.owner_day_detail(p_day date) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare v_from timestamptz := (p_day - 1)::timestamp at time zone 'Africa/Cairo';
        v_to timestamptz := (p_day + 3)::timestamp at time zone 'Africa/Cairo';
begin
  if not public.is_owner() then raise exception 'not_owner'; end if;
  return jsonb_build_object(
    'day', p_day,
    'bills', coalesce((select jsonb_agg(jsonb_build_object(
        'id', b.id, 'status', b.status, 'opened_at', b.opened_at, 'closed_at', b.closed_at,
        'customer', nullif(c.name, ''), 'phone', case when c.phone like 'takeaway-%' then null else c.phone end, 'takeaway', c.phone like 'takeaway-%',
        'place_ar', pl.name_ar, 'place_en', pl.name_en, 'session_id', b.session_id,
        'opened_by', b.opened_by, 'closed_by', b.closed_by, 'discount_by', b.discount_by, 'discount_kind', b.discount_kind,
        'reopened_by', b.reopened_by, 'reopened_at', b.reopened_at,
        'items_total', coalesce(b.items_total, public.bill_items_total(b.id)), 'room_fee', b.room_fee_share,
        'discount', b.discount_amount, 'discount_reason', b.discount_reason, 'total', b.total, 'pay_later', b.pay_later,
        'payments', coalesce((select jsonb_agg(jsonb_build_object('method', p.method, 'amount', p.amount, 'kind', p.kind, 'by', p.created_by, 'at', p.paid_at,
              'voided', p.voided_at is not null, 'voided_by', p.voided_by) order by p.paid_at)
            from public.payments p where p.bill_id = b.id), '[]'::jsonb),
        'items', coalesce((select jsonb_agg(jsonb_build_object('name_ar', oi.name_ar, 'name_en', oi.name_en, 'qty', oi.qty, 'price', oi.unit_price,
              'voided', oi.voided_at is not null, 'void_reason', oi.void_reason, 'voided_by', oi.voided_by,
              'order_by', coalesce(o.created_by, o.accepted_by), 'accepted_by', o.accepted_by, 'served_by', o.served_by, 'source', o.source) order by o.created_at)
            from public.orders o join public.order_items oi on oi.order_id = o.id where o.bill_id = b.id and o.status <> 'cancelled'), '[]'::jsonb),
        'cancelled', coalesce((select jsonb_agg(jsonb_build_object('at', coalesce(o.cancelled_at, o.created_at), 'by', o.cancelled_by, 'reason', o.cancel_reason, 'status', o.status,
              'items', (select string_agg(oi.qty || '× ' || oi.name_en || '|' || oi.qty || '× ' || oi.name_ar, ', ') from public.order_items oi where oi.order_id = o.id)) order by o.created_at)
            from public.orders o where o.bill_id = b.id and o.status in ('cancelled', 'rejected')), '[]'::jsonb),
        'history', coalesce((select jsonb_agg(jsonb_build_object('at', coalesce(a.done_at, a.at), 'by', a.actor, 'type', a.type) order by coalesce(a.done_at, a.at))
            from public.staff_actions a
            where a.bill_id = b.id or a.order_id in (select id from public.orders where bill_id = b.id)), '[]'::jsonb)
      ) order by coalesce(b.closed_at, b.opened_at))
      from public.bills b
      join public.customers c on c.id = b.customer_id
      left join public.places pl on pl.id = b.place_id
      where (b.status = 'closed' and b.business_day = p_day)
         or (b.status = 'open' and b.opened_at >= v_from and b.opened_at < v_to and public.business_day(b.opened_at) = p_day)), '[]'::jsonb),
    'sessions', coalesce((select jsonb_agg(jsonb_build_object(
        'id', s.id, 'status', s.status, 'started_at', s.started_at, 'ended_at', s.ended_at,
        'place_ar', pl.name_ar, 'place_en', pl.name_en, 'kind', s.kind, 'group_size', s.group_size,
        'booker', coalesce(nullif(c.name, ''), c.phone), 'minutes', s.billed_minutes, 'room_fee', s.room_fee,
        'started_by', s.started_by, 'ended_by', s.ended_by,
        'modes', (select string_agg(distinct m.name_en || '|' || m.name_ar, ', ') from public.session_segments g join public.room_modes m on m.id = g.mode_id where g.session_id = s.id)
      ) order by s.started_at)
      from public.room_sessions s
      join public.places pl on pl.id = s.place_id
      left join public.customers c on c.id = s.booker_customer_id
      where s.started_at >= v_from and s.started_at < v_to and public.business_day(s.started_at) = p_day), '[]'::jsonb),
    'bookings', coalesce((select jsonb_agg(jsonb_build_object(
        'id', k.id, 'status', k.status, 'starts_at', k.starts_at, 'place_ar', pl.name_ar, 'place_en', pl.name_en,
        'customer', coalesce(nullif(c.name, ''), c.phone), 'source', k.source, 'created_by', k.created_by,
        'decided_by', k.decided_by, 'decided_at', k.decided_at) order by k.starts_at)
      from public.bookings k
      join public.places pl on pl.id = k.place_id
      left join public.customers c on c.id = k.customer_id
      where k.starts_at >= v_from and k.starts_at < v_to and public.business_day(k.starts_at) = p_day), '[]'::jsonb),
    'staff', coalesce((select jsonb_agg(jsonb_build_object('user_id', user_id, 'name', name)) from public.staff_profiles), '[]'::jsonb)
  );
end $$;
revoke all on function public.owner_day_detail(date) from public, anon;
grant execute on function public.owner_day_detail(date) to authenticated;
