-- Shift tills. Each staff member's turn at the counter is its own till: opened with a count (cash and the
-- items the owner picked), closed with a count, then handed to the next person, who confirms it, or confirms
-- with a note for the owner. While a handoff waits, staff can't take money or sell.
--
-- The business day now follows the till: a shift belongs to the day it started on, so 6 PM Dec 22 to
-- 6 AM Dec 23 is all Dec 22. Without a till (before anyone uses them, or after a long gap) the day is worked
-- out by the clock as before. Past rows keep the day they were saved with.

alter table public.menu_items add column if not exists count_at_handoff boolean not null default false;

create table public.tills (
  id uuid primary key,
  business_day date not null,
  opened_by uuid not null references public.staff_profiles(user_id),
  opened_at timestamptz not null,
  opening_cash numeric(10,2) not null check (opening_cash >= 0),
  opening_counts jsonb not null default '{}'::jsonb,
  from_till uuid references public.tills(id),
  shift_id uuid references public.staff_shifts(id) on delete set null,
  closed_at timestamptz,
  closed_by uuid references public.staff_profiles(user_id),
  closing_cash numeric(10,2) check (closing_cash >= 0),
  closing_counts jsonb,
  system_counts jsonb,
  expected_cash numeric(10,2),
  totals jsonb,
  close_note text not null default '' check (length(close_note) <= 300),
  handed_to uuid references public.staff_profiles(user_id), -- null once closed: handed to the owner
  received_at timestamptz,
  received_by uuid references public.staff_profiles(user_id),
  received_cash numeric(10,2),
  received_counts jsonb,
  receive_note text not null default '' check (length(receive_note) <= 300),
  mismatch boolean not null default false,
  check (closed_at is null or closed_at >= opened_at)
);
create unique index tills_one_open on public.tills ((true)) where closed_at is null;
create unique index tills_one_waiting on public.tills ((true)) where closed_at is not null and received_at is null;
create index tills_opened_at_idx on public.tills (opened_at);
create index tills_day_idx on public.tills (business_day);
create index tills_from_idx on public.tills (from_till);
create index tills_shift_idx on public.tills (shift_id);
create index tills_opened_by_idx on public.tills (opened_by);
create index tills_closed_by_idx on public.tills (closed_by);
create index tills_handed_to_idx on public.tills (handed_to);
create index tills_received_by_idx on public.tills (received_by);

alter table public.tills enable row level security;
create policy staff_read on public.tills for select to authenticated using (public.is_staff());
revoke all on public.tills from anon;
revoke insert, update, delete on public.tills from authenticated;
alter publication supabase_realtime add table public.tills;

-- ---------------------------------------------------------------------------
-- Business day
-- ---------------------------------------------------------------------------

-- The day by the clock (rollover hour; a day closed early ends at its close). This was business_day() before tills.
create or replace function public.business_day_by_clock(ts timestamptz) returns date
language plpgsql stable set search_path = public as $$
declare
  d date := ((ts at time zone 'Africa/Cairo') - make_interval(hours => (select day_rollover_hour from public.settings where id = 1)))::date;
  c timestamptz;
  i int := 0;
begin
  loop
    select closed_at into c from public.cash_days where business_day = d;
    exit when c is null or ts <= c or i >= 3;
    d := d + 1;
    i := i + 1;
  end loop;
  return d;
end $$;

create or replace function public.business_day(ts timestamptz) returns date
language plpgsql stable set search_path = public as $$
declare d date;
begin
  -- Inside a till: the day that till started on.
  select t.business_day into d from public.tills t
  where t.opened_at <= ts and (t.closed_at is null or ts < t.closed_at)
  order by t.opened_at desc limit 1;
  if found then return d; end if;
  -- Between a handoff and its confirmation (up to 12 hours): still the day of the till handed over.
  select t.business_day into d from public.tills t
  where t.closed_at <= ts and ts < t.closed_at + interval '12 hours'
    and not exists (select 1 from public.tills n where n.opened_at > t.closed_at and n.opened_at <= ts)
  order by t.closed_at desc limit 1;
  if found then return d; end if;
  return public.business_day_by_clock(ts);
end $$;

-- ---------------------------------------------------------------------------
-- Shifts: a planned shift as a time range (Cairo). An end at or before the start ends the next day.
-- ---------------------------------------------------------------------------
create or replace function public.shift_range(p_day date, p_starts time, p_ends time) returns tstzrange
language sql stable set search_path = public as $$
  select tstzrange((p_day + p_starts) at time zone 'Africa/Cairo',
                   ((p_day + case when p_ends <= p_starts then 1 else 0 end) + p_ends) at time zone 'Africa/Cairo', '[)');
$$;

-- The shift a person is working at a moment: from 3 hours before its start to its end, nearest start first.
create or replace function public.shift_at(p_uid uuid, p_ts timestamptz) returns uuid
language sql stable set search_path = public as $$
  select s.id from public.staff_shifts s
  where s.user_id = p_uid and s.status not in ('absent', 'excused')
    and p_ts >= lower(public.shift_range(s.day, s.starts, s.ends)) - interval '3 hours'
    and p_ts < upper(public.shift_range(s.day, s.starts, s.ends))
  order by abs(extract(epoch from lower(public.shift_range(s.day, s.starts, s.ends)) - p_ts))
  limit 1;
$$;

-- ---------------------------------------------------------------------------
-- What went through a till, from its open to its close (or to p_until while it's open).
-- ---------------------------------------------------------------------------
create or replace function public.till_totals(p_till uuid, p_until timestamptz default now()) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare t public.tills; v_to timestamptz; r jsonb; v_cash numeric; v_out numeric;
begin
  select * into t from public.tills where id = p_till;
  if not found then return null; end if;
  v_to := coalesce(t.closed_at, p_until);
  select coalesce(sum(amount) filter (where method = 'cash'), 0) into v_cash
  from public.payments where voided_at is null and paid_at >= t.opened_at and paid_at < v_to;
  select coalesce(sum(amount), 0) into v_out from public.cash_outs where created_at >= t.opened_at and created_at < v_to;
  select jsonb_build_object(
    'cash', v_cash,
    'instapay', coalesce(sum(amount) filter (where method = 'instapay'), 0),
    'vf_cash', coalesce(sum(amount) filter (where method = 'vf_cash'), 0),
    'debt_in', coalesce(sum(amount) filter (where kind = 'debt'), 0))
  into r from public.payments where voided_at is null and paid_at >= t.opened_at and paid_at < v_to;
  return r || jsonb_build_object(
    'pay_later', (select coalesce(sum(pay_later), 0) from public.bills where status = 'closed' and closed_at >= t.opened_at and closed_at < v_to),
    'bills', (select count(*) from public.bills where status = 'closed' and closed_at >= t.opened_at and closed_at < v_to),
    'cash_out', v_out,
    'expected', public.money(t.opening_cash + v_cash - v_out));
end $$;
revoke all on function public.till_totals(uuid, timestamptz) from public, anon, authenticated;

-- A clean {item_id: qty} object: only items counted at handoff, whole non-negative numbers.
create or replace function public.till_counts(p jsonb) returns jsonb
language sql stable set search_path = public as $$
  select coalesce(jsonb_object_agg(m.id, greatest(0, trim_scale(round((p->>m.id::text)::numeric, 2)))), '{}'::jsonb)
  from public.menu_items m
  where m.count_at_handoff and jsonb_typeof(p) = 'object' and p ? m.id::text and jsonb_typeof(p->m.id::text) = 'number';
$$;

-- Cash a day should hold: its opening float, plus cash taken, minus cash taken out.
create or replace function public.day_expected_cash(p_day date) returns numeric
language sql stable set search_path = public as $$
  select public.money(coalesce((select opening_float from public.cash_days where business_day = p_day), 0)
    + coalesce((select sum(amount) from public.payments where business_day = p_day and method = 'cash' and voided_at is null), 0)
    - coalesce((select sum(amount) from public.cash_outs where business_day = p_day), 0));
$$;

-- Clock a person in on their shift when they open a till (keeps an earlier clock in).
create or replace function public.till_clock_in(p_shift uuid, p_at timestamptz) returns void
language plpgsql set search_path = public as $$
declare s public.staff_shifts; v_t time := (p_at at time zone 'Africa/Cairo')::time;
begin
  select * into s from public.staff_shifts where id = p_shift for update;
  if not found then return; end if;
  update public.staff_shifts set
    clock_in = coalesce(clock_in, v_t),
    status = case when status = 'planned' then
      case when p_at > lower(public.shift_range(day, starts, ends)) + interval '10 minutes' then 'late' else 'present' end
      else status end
  where id = p_shift;
end $$;

-- ---------------------------------------------------------------------------
-- Till operations, from the counter queue (idempotent by op id).
--   till_open    {id, cash, counts}                   first till, or after the last one was confirmed
--   till_handoff {till_id, cash, counts, note, to}    close my till and hand it to someone (to = null: the owner)
--   till_receive {id, from_till, cash, counts, note}  confirm a handoff; my count opens my till
-- ---------------------------------------------------------------------------
create or replace function public.staff_till_op(op jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_uid uuid := auth.uid();
  v_type text := op->>'type';
  p jsonb := coalesce(op->'payload', '{}'::jsonb);
  v_at timestamptz := least(coalesce((op->>'at')::timestamptz, now()), now());
  v_owner boolean;
  v_me public.staff_profiles;
  t public.tills; prev public.tills;
  v_cash numeric; v_counts jsonb; v_shift uuid; v_day date; v_last date; v_to uuid; v_tot jsonb; v_mismatch boolean;
  v_name text; v_to_name text;
begin
  select * into v_me from public.staff_profiles where user_id = v_uid and active;
  if not found then raise exception 'not_staff'; end if;
  v_owner := v_me.role = 'owner';
  if (op->>'id') is null then raise exception 'bad_op'; end if;
  if exists (select 1 from public.applied_ops where op_id = (op->>'id')::uuid) then return jsonb_build_object('ok', true, 'duplicate', true); end if;
  if nullif(op->>'by', '') is not null and (op->>'by')::uuid is distinct from v_uid then raise exception 'op_other_user'; end if;
  if now() - v_at > interval '12 hours' then v_at := now(); end if;

  if v_type in ('till_open', 'till_receive') then
    v_cash := public.money(coalesce((p->>'cash')::numeric, -1));
    if v_cash < 0 then raise exception 'bad_amount'; end if;
    v_counts := public.till_counts(p->'counts');
    if nullif(p->>'id', '') is null then raise exception 'bad_op'; end if;
    if exists (select 1 from public.tills where id = (p->>'id')::uuid) then
      insert into public.applied_ops (op_id, type, actor) values ((op->>'id')::uuid, v_type, v_uid) on conflict do nothing;
      return jsonb_build_object('ok', true, 'till_id', p->>'id', 'duplicate', true);
    end if;
    if exists (select 1 from public.tills where closed_at is null) then raise exception 'till_already_open'; end if;

    if v_type = 'till_open' then
      if exists (select 1 from public.tills where closed_at is not null and received_at is null) then raise exception 'till_handoff_pending'; end if;
    else
      select * into prev from public.tills where id = (p->>'from_till')::uuid for update;
      if not found or prev.closed_at is null then raise exception 'till_not_found'; end if;
      if prev.received_at is not null then raise exception 'till_already_received'; end if;
      if not (v_owner or prev.handed_to = v_uid or (prev.handed_to is null and prev.opened_by <> v_uid)) then
        raise exception 'not_your_handoff';
      end if;
      if v_at < prev.closed_at then v_at := prev.closed_at; end if;
      v_mismatch := v_cash <> prev.closing_cash
        or exists (select 1 from jsonb_each(coalesce(prev.closing_counts, '{}'::jsonb)) c
                   where v_counts ? c.key and (v_counts->>c.key)::numeric <> (c.value)::numeric);
      update public.tills set received_at = v_at, received_by = v_uid, received_cash = v_cash, received_counts = v_counts,
        receive_note = left(coalesce(trim(p->>'note'), ''), 300), mismatch = v_mismatch
      where id = prev.id;
    end if;

    v_shift := public.shift_at(v_uid, v_at);
    select max(business_day) into v_last from public.tills;
    v_day := greatest(coalesce((select day from public.staff_shifts where id = v_shift), public.business_day_by_clock(v_at)), v_last);

    -- A new day: close the earlier day's drawer with the last count, and open this day's with mine.
    if exists (select 1 from public.cash_days where business_day < v_day and closed_at is null) then
      update public.cash_days d set
        closing_counted = coalesce(prev.closing_cash, v_cash),
        expected_cash = public.day_expected_cash(d.business_day),
        closed_at = least(coalesce(prev.closed_at, v_at), v_at),
        closed_by = coalesce(prev.closed_by, v_uid),
        note = case when d.note = '' then 'till' else d.note end
      where d.business_day < v_day and d.closed_at is null;
    end if;
    insert into public.cash_days (business_day, opening_float, opened_at, opened_by)
    values (v_day, v_cash, v_at, v_uid) on conflict (business_day) do nothing;

    insert into public.tills (id, business_day, opened_by, opened_at, opening_cash, opening_counts, from_till, shift_id)
    values ((p->>'id')::uuid, v_day, v_uid, v_at, v_cash, v_counts, prev.id, v_shift);
    if v_shift is not null then perform public.till_clock_in(v_shift, v_at); end if;

    insert into public.applied_ops (op_id, type, actor) values ((op->>'id')::uuid, v_type, v_uid);
    perform public.audit(v_type, 'tills', p->>'id', p || jsonb_build_object('business_day', v_day, 'mismatch', coalesce(v_mismatch, false)));
    if v_type = 'till_receive' and (v_mismatch or coalesce(trim(p->>'note'), '') <> '') then
      select name into v_name from public.staff_profiles where user_id = prev.opened_by;
      perform public.push_send(public.staff_push_messages(
        array[case when v_mismatch then 'فرق في التسليم: ' else 'ملاحظة على التسليم: ' end || v_me.name,
              case when v_mismatch then 'Handoff count differs: ' else 'Handoff note: ' end || v_me.name],
        array['استلم من ' || coalesce(v_name, '') || ': ' || left(coalesce(nullif(trim(p->>'note'), ''), 'العد مختلف'), 120),
              'Received from ' || coalesce(v_name, '') || ': ' || left(coalesce(nullif(trim(p->>'note'), ''), 'the count differs'), 120)],
        '/staff#day', 'till-' || prev.id, true));
    end if;
    return jsonb_build_object('ok', true, 'till_id', p->>'id', 'business_day', v_day, 'mismatch', coalesce(v_mismatch, false));
  end if;

  if v_type = 'till_handoff' then
    select * into t from public.tills where id = (p->>'till_id')::uuid for update;
    if not found then raise exception 'till_not_found'; end if;
    if t.closed_at is not null then raise exception 'till_already_closed'; end if;
    if t.opened_by <> v_uid and not v_owner then raise exception 'not_your_till'; end if;
    v_cash := public.money(coalesce((p->>'cash')::numeric, -1));
    if v_cash < 0 then raise exception 'bad_amount'; end if;
    v_to := nullif(p->>'to', '')::uuid;
    if v_to is not null and (v_to = t.opened_by or not exists (select 1 from public.staff_profiles where user_id = v_to and active)) then
      raise exception 'bad_handoff';
    end if;
    if v_at < t.opened_at then v_at := t.opened_at; end if;
    update public.tills set closed_at = v_at where id = t.id; -- fixes the window for the totals
    v_tot := public.till_totals(t.id);
    update public.tills set
      closed_by = v_uid,
      closing_cash = v_cash,
      closing_counts = public.till_counts(p->'counts'),
      system_counts = (select coalesce(jsonb_object_agg(id, coalesce(stock_qty, 0)), '{}'::jsonb) from public.menu_items where count_at_handoff),
      expected_cash = (v_tot->>'expected')::numeric,
      totals = v_tot,
      close_note = left(coalesce(trim(p->>'note'), ''), 300),
      handed_to = v_to
    where id = t.id;
    if t.shift_id is not null then
      update public.staff_shifts set clock_out = coalesce(clock_out, (v_at at time zone 'Africa/Cairo')::time) where id = t.shift_id;
    end if;
    insert into public.applied_ops (op_id, type, actor) values ((op->>'id')::uuid, v_type, v_uid);
    perform public.audit('till_handoff', 'tills', t.id::text, p || jsonb_build_object('expected', v_tot->'expected'));
    select name into v_name from public.staff_profiles where user_id = t.opened_by;
    select name into v_to_name from public.staff_profiles where user_id = v_to;
    perform public.push_send(public.staff_push_messages(
      array[case when v_to is null then 'الدرج اتسلم للمالك' else 'تسليم الدرج لـ ' || v_to_name end,
            case when v_to is null then 'Till handed to the owner' else 'Till handed to ' || v_to_name end],
      array[coalesce(v_name, '') || ' قفل الدرج. ' || case when v_to is null then 'مفيش حد يستلم.' else 'محتاج تأكيد الاستلام.' end,
            coalesce(v_name, '') || ' closed the till. ' || case when v_to is null then 'No one to hand to.' else 'Waiting for the confirm.' end],
      '/staff#day', 'till-' || t.id, v_to is null));
    return jsonb_build_object('ok', true, 'till_id', t.id, 'expected', v_tot->'expected', 'difference', public.money(v_cash - (v_tot->>'expected')::numeric));
  end if;

  raise exception 'bad_op';
end $$;
revoke all on function public.staff_till_op(jsonb) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Counter entry point: till ops, and no selling while a handoff waits for its confirm.
-- ---------------------------------------------------------------------------
create or replace function public.staff_op10(op jsonb) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare
  v_uid uuid := auth.uid();
  v_type text := op->>'type';
  v_at timestamptz := least(coalesce((op->>'at')::timestamptz, now()), now());
begin
  if not exists (select 1 from public.staff_profiles where user_id = v_uid and active) then raise exception 'not_staff'; end if;
  if v_type in ('till_open', 'till_handoff', 'till_receive') then return public.staff_till_op(op); end if;
  if v_type in ('checkout', 'pay_debt', 'cash_out', 'staff_order', 'sell_bundle', 'start_session', 'open_takeaway')
     and (op->>'id') is not null
     and not exists (select 1 from public.applied_ops where op_id = (op->>'id')::uuid)
     and not exists (select 1 from public.staff_profiles where user_id = v_uid and role = 'owner') then
    if now() - v_at > interval '12 hours' then v_at := now(); end if;
    if exists (select 1 from public.tills where closed_at <= v_at and (received_at is null or received_at > v_at)) then
      raise exception 'till_handoff_pending';
    end if;
  end if;
  return public.staff_op9(op);
end $$;
revoke all on function public.staff_op10(jsonb) from public, anon;
grant execute on function public.staff_op10(jsonb) to authenticated;

-- ---------------------------------------------------------------------------
-- Snapshot: recent tills, and who's on the team (names only), so anyone can pick who takes over.
-- ---------------------------------------------------------------------------
create or replace function public.staff_snapshot3() returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare v_open uuid;
begin
  select id into v_open from public.tills where closed_at is null;
  return public.staff_snapshot2() || jsonb_build_object(
    'tills', coalesce((select jsonb_agg(to_jsonb(t) order by t.opened_at) from public.tills t
        where t.closed_at is null or t.received_at is null or t.opened_at > now() - interval '36 hours'), '[]'::jsonb),
    'till_totals', case when v_open is null then null else public.till_totals(v_open) end,
    'team', coalesce((select jsonb_agg(jsonb_build_object('user_id', user_id, 'name', name, 'role', role) order by created_at)
        from public.staff_profiles where active), '[]'::jsonb)
  );
end $$;
revoke all on function public.staff_snapshot3() from public, anon;
grant execute on function public.staff_snapshot3() to authenticated;
