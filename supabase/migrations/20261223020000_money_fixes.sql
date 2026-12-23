-- Money fixes (Dec 23 logic audit, items 1, 2 and 4).
--
-- 1. Reopening a bill no longer voids what was paid. The payments stay on the day they were taken,
--    and the next checkout only asks for the difference. If the bill now comes to less than was paid,
--    the difference goes back to the guest from today's drawer (logged as a cash out).
-- 2. A cash day closed early (before the rollover hour) ends at its close: anything after that
--    belongs to the next business day, so late cash never lands in a day that was already counted.
-- 4. Work queued offline for more than 12 hours is no longer refused. It is applied at the time it
--    arrives (so nothing can be dated back), logged as late, and the owner is told.

-- 2. Business day: a day closed early ends at its close.
create or replace function public.business_day(ts timestamptz) returns date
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

-- 1. Reopen keeps the payments.
create or replace function public.owner_reopen_bill(p_bill uuid, p_reason text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare b public.bills; v_pays jsonb;
begin
  if not public.is_owner() then raise exception 'not_owner'; end if;
  if coalesce(trim(p_reason), '') = '' then raise exception 'reason_required'; end if;
  select * into b from public.bills where id = p_bill for update;
  if not found or b.status <> 'closed' then raise exception 'bill_not_closed'; end if;
  if exists (select 1 from public.payments where bill_id = b.id and kind = 'debt' and voided_at is null) then raise exception 'has_debt_payments'; end if;
  if exists (select 1 from public.bills where customer_id = b.customer_id and status = 'open') then raise exception 'customer_has_open_bill'; end if;
  select coalesce(jsonb_agg(to_jsonb(x)), '[]'::jsonb) into v_pays from public.payments x where x.bill_id = b.id and x.voided_at is null;
  update public.bills set status = 'open', closed_at = null, closed_by = null, business_day = null, items_total = null, subtotal = null,
    discount_kind = null, discount_value = null, discount_amount = 0, discount_reason = null, discount_by = null, total = null, pay_later = 0
  where id = b.id;
  perform public.audit('reopen_bill', 'bills', b.id::text, jsonb_build_object('reason', trim(p_reason), 'total', b.total, 'pay_later', b.pay_later, 'discount', b.discount_amount, 'payments_kept', v_pays));
  return jsonb_build_object('ok', true);
end $$;

-- 1. Checkout counts what is already paid on the bill (a reopened bill), and refunds any excess.
do $$
declare d text;
begin
  d := pg_get_functiondef('public.staff_op(jsonb)'::regprocedure);
  if position('v_share jsonb; v_sum numeric; r record;' in d) = 0
     or position('    if abs(v_paid + v_pay_later - v_total) > 0.009 then' in d) = 0 then
    raise exception 'patch staff_op checkout (paid before) failed';
  end if;
  d := replace(d, 'v_share jsonb; v_sum numeric; r record;', 'v_share jsonb; v_sum numeric; r record; v_prior numeric;');
  d := replace(d, '    if abs(v_paid + v_pay_later - v_total) > 0.009 then',
'    -- Already paid on this bill (it was closed, then reopened): only the difference is due now.
    v_prior := coalesce((select sum(amount) from public.payments where bill_id = v_bill.id and voided_at is null), 0);
    if v_prior > v_total + 0.009 and v_paid = 0 and v_pay_later = 0 then
      insert into public.cash_outs (id, business_day, amount, reason, created_at, created_by)
      values (gen_random_uuid(), public.business_day(v_at), public.money(v_prior - v_total),
        ''Refund · bill '' || left(v_bill.id::text, 8), v_at, v_uid);
      perform public.audit(''refund'', ''bills'', v_bill.id::text, jsonb_build_object(''paid_before'', v_prior, ''total'', v_total));
      v_paid := v_total;
    else
      v_paid := v_paid + v_prior;
    end if;
    if abs(v_paid + v_pay_later - v_total) > 0.009 then');
  execute d;
end $$;

-- 4. Late offline work is applied now instead of refused.
create or replace function public.staff_op9(op jsonb)
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare
  v_uid uuid := auth.uid();
  v_type text := op->>'type';
  p jsonb := coalesce(op->'payload', '{}'::jsonb);
  v_at timestamptz := coalesce((op->>'at')::timestamptz, now());
  v_late interval;
  v_key text; v_cid uuid; v_day date; v_res jsonb; v_moved boolean := false; v_clamped boolean := false; pl text[];
begin
  if not exists (select 1 from public.staff_profiles where user_id = v_uid and active) then raise exception 'not_staff'; end if;
  if (op->>'id') is null then raise exception 'bad_op'; end if;
  -- Already applied (retry): let the chain answer "duplicate".
  if exists (select 1 from public.applied_ops where op_id = (op->>'id')::uuid) then return public.staff_op8(op); end if;

  -- Queued by another staff member: never apply it under whoever signed in next.
  if nullif(op->>'by', '') is not null and (op->>'by')::uuid is distinct from v_uid then raise exception 'op_other_user'; end if;

  -- Owner override: wrong passwords are counted per staff member.
  if op ? 'override' and jsonb_typeof(op->'override') = 'object' then
    v_key := 'override:' || v_uid;
    if not public.throttle_check(v_key) then return jsonb_build_object('error', 'too_many_attempts'); end if;
    if public.verify_owner_credentials(public.normalize_phone(op->'override'->>'phone'), op->'override'->>'password') is null then
      insert into public.lookup_attempts (key, ok) values (v_key, false);
      return jsonb_build_object('error', 'bad_owner_credentials');
    end if;
  end if;

  -- Time: nothing can be dated more than 12 hours back. Work that sat offline longer is applied now
  -- (logged and flagged below) instead of being thrown away.
  v_late := now() - v_at;
  if v_late > interval '12 hours' then
    op := jsonb_set(op, '{at}', to_jsonb(now()));
    v_clamped := true;
  end if;
  if not v_clamped and v_type in ('checkout', 'pay_debt', 'cash_out') then
    v_day := public.business_day(v_at);
    if v_day <> public.business_day(now())
       and exists (select 1 from public.cash_days where business_day = v_day and closed_at is not null) then
      -- That day's cash is counted and closed: the money lands in today's drawer instead.
      op := jsonb_set(op, '{at}', to_jsonb(now()));
      v_moved := true;
    end if;
  end if;

  -- A running room's booker can't be pulled into another room: that left the first room stuck.
  if v_type in ('start_session', 'add_member') then
    v_cid := public.resolve_customer((p->>'customer_id')::uuid);
    if exists (select 1 from public.bills b join public.room_sessions s on s.id = b.session_id
               where b.customer_id = v_cid and b.status = 'open' and s.status = 'active' and s.booker_customer_id = v_cid
                 and s.id is distinct from case when v_type = 'add_member' then (p->>'session_id')::uuid end) then
      raise exception 'customer_in_other_room';
    end if;
  end if;

  v_res := public.staff_op8(op);
  if coalesce((v_res->>'duplicate')::boolean, false) then return v_res; end if;

  if v_late > interval '10 minutes' or v_moved then
    perform public.audit('late_op', 'applied_ops', op->>'id',
      jsonb_build_object('type', v_type, 'at', v_at, 'minutes_late', floor(extract(epoch from v_late) / 60), 'moved_to_today', v_moved, 'applied_now', v_clamped));
    if v_type = 'end_session' then
      pl := public.place_label((select place_id from public.room_sessions where id = (p->>'session_id')::uuid));
      perform public.push_send(public.staff_push_messages(array['إنهاء متأخر في ' || pl[1], 'Late room end: ' || pl[2]],
        array['اتسجل الإنهاء قبل ' || floor(extract(epoch from v_late) / 60) || ' دقيقة', 'Ended ' || floor(extract(epoch from v_late) / 60) || ' minutes in the past'],
        '/staff#reports', 'late-' || (p->>'session_id'), true));
    elsif v_clamped then
      perform public.push_send(public.staff_push_messages(array['شغل متأخر اتسجل دلوقتي', 'Late offline work applied now'],
        array['اتعمل من غير نت من ' || floor(extract(epoch from v_late) / 3600) || ' ساعة', 'Queued offline ' || floor(extract(epoch from v_late) / 3600) || ' hours ago'],
        '/staff#reports', 'late-old', true));
    end if;
  end if;
  return v_res;
end $$;

revoke all on function public.staff_op9(jsonb) from public, anon;
grant execute on function public.staff_op9(jsonb) to authenticated;

-- 1. The counter needs the payments already on a reopened bill, whatever day they were taken.
create or replace function public.staff_snapshot2() returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  return public.staff_snapshot() || jsonb_build_object(
    'payments', coalesce((select jsonb_agg(to_jsonb(p)) from public.payments p
        where p.business_day >= public.business_day(now()) - 1
           or p.bill_id in (select id from public.bills where status = 'open' or closed_at > now() - interval '36 hours')), '[]'::jsonb),
    'customers', coalesce((select jsonb_agg(jsonb_build_object('id', c.id, 'phone', c.phone, 'name', c.name, 'code', c.code,
        'debt_limit', c.debt_limit, 'outstanding', public.customer_outstanding(c.id), 'created_at', c.created_at, 'offers_opt_in', c.offers_opt_in))
      from public.customers c where c.id in (select public.snapshot_customer_ids())), '[]'::jsonb),
    'bundle_plans', coalesce((select jsonb_agg(to_jsonb(b) order by b.sort, b.hours) from public.bundle_plans b), '[]'::jsonb),
    'customer_bundles', coalesce((select jsonb_agg(to_jsonb(c) order by c.created_at) from public.customer_bundles c
        where c.voided_at is null and (c.expires_at > now() - interval '14 days' or c.created_at > now() - interval '14 days')), '[]'::jsonb),
    'bundle_uses', coalesce((select jsonb_agg(to_jsonb(u) order by u.at) from public.bundle_uses u where u.at > now() - interval '35 days'), '[]'::jsonb),
    'stock_moves', coalesce((select jsonb_agg(to_jsonb(m) order by m.at desc) from (select * from public.stock_moves order by at desc limit 150) m), '[]'::jsonb),
    'visits', coalesce((select jsonb_object_agg(customer_id, n) from (
        select customer_id, count(distinct business_day)::int as n from public.bills
        where status = 'closed' and business_day is not null and customer_id in (select public.snapshot_customer_ids())
        group by customer_id) v), '{}'::jsonb),
    'happy_hours', coalesce((select jsonb_agg(to_jsonb(h) order by h.sort, h.start_time) from public.happy_hours h), '[]'::jsonb),
    'staff_calls', coalesce((select jsonb_agg(to_jsonb(k) order by k.created_at) from public.staff_calls k
        where k.created_at > now() - interval '12 hours'), '[]'::jsonb)
  );
end $$;
