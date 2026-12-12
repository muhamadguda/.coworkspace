-- Security fixes from the Dec 6 logic audit (the six critical and high findings).
--
-- Apply AFTER the app from the same change is live: the new counter app calls staff_op9 and falls back to
-- staff_op8 until this runs. The last block locks the older staff_op* entry points, so counter tablets
-- still running the old app need a reload once this is applied.
--
-- 1. Customer codes: new codes are 6 digits; wrong codes are counted and limited everywhere,
--    including "cancel booking"; a code only works together with its own phone number.
-- 2. Ordering: a phone that already belongs to a customer needs that customer's code.
-- 3. Backdating: counter actions can't be dated more than 12 hours back; anything over 10 minutes back
--    is logged, and a late room end alerts the owner. Cash can't be pushed into an earlier closed day.
-- 4. Stuck rooms: a room's booker can't be started in, or added to, another room while theirs runs.
-- 5. Owner override: wrong owner passwords are counted and limited per staff member.
-- 6. Queue: an action queued by one staff member is refused if someone else sends it.

-- ------------------------------------------------------------------ 1. codes and limits

create or replace function public.gen_customer_code()
 returns text
 language plpgsql
 set search_path to 'public', 'extensions'
as $function$
declare c text;
begin
  -- 6 digits, no leading zero: 900,000 possible codes. Older 4-digit codes keep working.
  loop
    c := (100000 + floor(random() * 900000))::bigint::text;
    if not exists (select 1 from public.customers where code = c) then
      return c;
    end if;
  end loop;
end $function$;

-- 8 wrong tries in 15 minutes, and 20 in a day, per key.
create or replace function public.throttle_check(p_key text)
 returns boolean
 language sql
 stable
 set search_path to 'public'
as $function$
  select (select count(*) from public.lookup_attempts where key = p_key and not ok and at > now() - interval '15 minutes') < 8
     and (select count(*) from public.lookup_attempts where key = p_key and not ok and at > now() - interval '24 hours') < 20;
$function$;

-- Errors that must also record a wrong try are returned as {"error": ...}, not raised:
-- raising would roll the record back. The app treats both the same.
create or replace function public.customer_cancel_booking(p_phone text, p_code text, p_booking_id uuid)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare c public.customers; v_phone text := public.normalize_phone(p_phone); v_key text := 'bill:' || public.normalize_phone(p_phone);
begin
  if not public.throttle_check(v_key) then return jsonb_build_object('error', 'too_many_attempts'); end if;
  select * into c from public.customers where phone = v_phone and code = trim(coalesce(p_code, '')) and not is_account;
  if not found then
    insert into public.lookup_attempts (key, ok) values (v_key, false);
    return jsonb_build_object('error', 'customer_not_found');
  end if;
  update public.bookings set status = 'cancelled', decided_at = now()
  where id = p_booking_id and customer_id = c.id and status in ('pending','confirmed');
  if not found then raise exception 'booking_not_found'; end if;
  return jsonb_build_object('ok', true);
end $function$;

-- A code is only ever checked together with its phone number.
create or replace function public.find_or_create_customer(p_phone text, p_code text, p_name text, p_create boolean)
 returns jsonb
 language plpgsql
 set search_path to 'public'
as $function$
declare c public.customers; v_phone text := public.normalize_phone(p_phone); v_code text := nullif(trim(coalesce(p_code, '')), ''); v_new boolean := false;
begin
  if v_code is not null then
    select * into c from public.customers where phone = v_phone and code = v_code and not is_account;
    if not found then raise exception 'customer_not_found'; end if;
  else
    if v_phone !~ '^[0-9]{8,15}$' then raise exception 'bad_phone'; end if;
    select * into c from public.customers where phone = v_phone;
    if not found then
      if not p_create then raise exception 'customer_not_found'; end if;
      insert into public.customers (phone, name, code) values (v_phone, left(coalesce(trim(p_name), ''), 80), public.gen_customer_code())
      returning * into c;
      v_new := true;
    end if;
  end if;
  if c.name = '' and coalesce(trim(p_name), '') <> '' then
    update public.customers set name = left(trim(p_name), 80) where id = c.id returning * into c;
  end if;
  return jsonb_build_object('id', c.id, 'is_new', v_new, 'code', case when v_new then c.code end, 'name', c.name);
end $function$;

-- ------------------------------------------------------------------ 2. ordering needs the code

create or replace function public.customer_place_order(p_order_id uuid, p_token text, p_phone text, p_code text, p_name text, p_items jsonb, p_note text)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare v_place uuid; v_cust jsonb; v_cid uuid; v_pending int;
  v_phone text := public.normalize_phone(p_phone); v_code text := nullif(trim(coalesce(p_code, '')), '');
  v_key text := 'bill:' || public.normalize_phone(p_phone);
begin
  if p_order_id is null then raise exception 'bad_request'; end if;
  if exists (select 1 from public.orders where id = p_order_id) then
    return jsonb_build_object('order_id', p_order_id, 'duplicate', true);
  end if;
  if coalesce(p_token, '') <> '' then
    select id into v_place from public.places where qr_token = p_token and active;
    if v_place is null then raise exception 'bad_place'; end if;
  end if;
  -- A known phone (or any code) must prove who it is: phone and code together, with wrong tries limited.
  if v_code is not null or exists (select 1 from public.customers where phone = v_phone) then
    if v_phone !~ '^[0-9]{8,15}$' then return jsonb_build_object('error', 'customer_not_found'); end if;
    if not public.throttle_check(v_key) then return jsonb_build_object('error', 'too_many_attempts'); end if;
    if v_code is null then return jsonb_build_object('error', 'code_required'); end if;
    if not exists (select 1 from public.customers where phone = v_phone and code = v_code and not is_account) then
      insert into public.lookup_attempts (key, ok) values (v_key, false);
      return jsonb_build_object('error', 'customer_not_found');
    end if;
  end if;
  v_cust := public.find_or_create_customer(v_phone, v_code, p_name, true);
  v_cid := (v_cust->>'id')::uuid;
  select count(*) into v_pending from public.orders where customer_id = v_cid and status = 'new';
  if v_pending >= 5 then raise exception 'too_many_pending'; end if;
  insert into public.orders (id, customer_id, place_id, source, status, note)
  values (p_order_id, v_cid, v_place, case when v_place is null then 'menu' else 'qr' end, 'new', left(coalesce(p_note, ''), 300));
  perform public.insert_order_items(p_order_id, p_items, false);
  return jsonb_build_object('order_id', p_order_id, 'is_new_customer', (v_cust->>'is_new')::boolean, 'customer_code', v_cust->>'code', 'name', v_cust->>'name');
end $function$;

-- Same as before, but wrong codes on the station path are now really counted (they used to be rolled back).
create or replace function public.customer_place_order2(p_order_id uuid, p_token text, p_phone text, p_code text, p_name text, p_items jsonb, p_note text, p_to_station boolean)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare v_phone text := public.normalize_phone(p_phone); v_key text := 'bill:' || public.normalize_phone(p_phone);
  c public.customers; o public.stations; v_place uuid; v_pending int; v_who text;
begin
  if not coalesce(p_to_station, false) then
    return public.customer_place_order(p_order_id, p_token, p_phone, p_code, p_name, p_items, p_note);
  end if;
  if p_order_id is null then raise exception 'bad_request'; end if;
  if exists (select 1 from public.orders where id = p_order_id) then
    return jsonb_build_object('order_id', p_order_id, 'duplicate', true);
  end if;
  if not public.throttle_check(v_key) then return jsonb_build_object('error', 'too_many_attempts'); end if;
  select * into c from public.customers where phone = v_phone and code = trim(coalesce(p_code, '')) and not is_account;
  if not found then
    insert into public.lookup_attempts (key, ok) values (v_key, false);
    return jsonb_build_object('error', 'customer_not_found');
  end if;
  select o2.* into o from public.station_members x join public.stations o2 on o2.id = x.station_id
  where x.customer_id = c.id and o2.active;
  if o.id is null then raise exception 'not_station_member'; end if;
  if coalesce(p_token, '') <> '' then
    select id into v_place from public.places where qr_token = p_token and active;
    if v_place is null then raise exception 'bad_place'; end if;
  end if;
  select count(*) into v_pending from public.orders where customer_id = o.account_customer_id and status = 'new';
  if v_pending >= 15 then raise exception 'too_many_pending'; end if;
  -- The station's running bill: never tied to a room, so no session is needed and room fees never land on it.
  if not exists (select 1 from public.bills where customer_id = o.account_customer_id and status = 'open') then
    insert into public.bills (id, customer_id, place_id, session_id, status, opened_at)
    values (gen_random_uuid(), o.account_customer_id, null, null, 'open', now());
  end if;
  v_who := coalesce(nullif(c.name, ''), c.phone);
  insert into public.orders (id, customer_id, place_id, source, status, note, ordered_by)
  values (p_order_id, o.account_customer_id, v_place, case when v_place is null then 'menu' else 'qr' end, 'new',
    left('🖥 ' || v_who || ' · ' || c.phone || case when coalesce(trim(p_note), '') <> '' then ' · ' || trim(p_note) else '' end, 300), c.id);
  perform public.insert_order_items(p_order_id, p_items, false);
  if (select debt_limit from public.customers where id = o.account_customer_id) > 0
     and public.customer_outstanding(o.account_customer_id)
       + coalesce((select public.bill_items_total(b.id) from public.bills b where b.customer_id = o.account_customer_id and b.status = 'open'), 0)
       + coalesce((select sum(oi.qty * oi.unit_price) from public.orders x join public.order_items oi on oi.order_id = x.id
                   where x.customer_id = o.account_customer_id and x.status = 'new' and oi.voided_at is null), 0)
       > (select debt_limit from public.customers where id = o.account_customer_id) + 0.009 then
    raise exception 'station_limit';
  end if;
  return jsonb_build_object('order_id', p_order_id, 'station', o.name, 'name', c.name, 'customer_code', null, 'is_new_customer', false);
end $function$;

-- ------------------------------------------------------------------ 3-6. counter entry point

create or replace function public.staff_op9(op jsonb)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public', 'extensions'
as $function$
declare
  v_uid uuid := auth.uid();
  v_type text := op->>'type';
  p jsonb := coalesce(op->'payload', '{}'::jsonb);
  v_at timestamptz := coalesce((op->>'at')::timestamptz, now());
  v_late interval;
  v_key text; v_cid uuid; v_day date; v_res jsonb; v_moved boolean := false; pl text[];
begin
  if not exists (select 1 from public.staff_profiles where user_id = v_uid and active) then raise exception 'not_staff'; end if;
  if (op->>'id') is null then raise exception 'bad_op'; end if;
  -- Already applied (retry): let the chain answer "duplicate".
  if exists (select 1 from public.applied_ops where op_id = (op->>'id')::uuid) then return public.staff_op8(op); end if;

  -- 6. Queued by another staff member: never apply it under whoever signed in next.
  if nullif(op->>'by', '') is not null and (op->>'by')::uuid is distinct from v_uid then raise exception 'op_other_user'; end if;

  -- 5. Owner override: wrong passwords are counted per staff member.
  if op ? 'override' and jsonb_typeof(op->'override') = 'object' then
    v_key := 'override:' || v_uid;
    if not public.throttle_check(v_key) then return jsonb_build_object('error', 'too_many_attempts'); end if;
    if public.verify_owner_credentials(public.normalize_phone(op->'override'->>'phone'), op->'override'->>'password') is null then
      insert into public.lookup_attempts (key, ok) values (v_key, false);
      return jsonb_build_object('error', 'bad_owner_credentials');
    end if;
  end if;

  -- 3. Time: offline work can arrive late, but not more than 12 hours late.
  v_late := now() - v_at;
  if v_late > interval '12 hours' then raise exception 'op_too_old'; end if;
  if v_type in ('checkout', 'pay_debt', 'cash_out') then
    v_day := public.business_day(v_at);
    if v_day <> public.business_day(now())
       and exists (select 1 from public.cash_days where business_day = v_day and closed_at is not null) then
      -- That day's cash is counted and closed: the money lands in today's drawer instead.
      op := jsonb_set(op, '{at}', to_jsonb(now()));
      v_moved := true;
    end if;
  end if;

  -- 4. A running room's booker can't be pulled into another room: that left the first room stuck.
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
      jsonb_build_object('type', v_type, 'at', v_at, 'minutes_late', floor(extract(epoch from v_late) / 60), 'moved_to_today', v_moved));
    if v_type = 'end_session' then
      pl := public.place_label((select place_id from public.room_sessions where id = (p->>'session_id')::uuid));
      perform public.push_send(public.staff_push_messages(array['إنهاء متأخر في ' || pl[1], 'Late room end: ' || pl[2]],
        array['اتسجل الإنهاء قبل ' || floor(extract(epoch from v_late) / 60) || ' دقيقة', 'Ended ' || floor(extract(epoch from v_late) / 60) || ' minutes in the past'],
        '/staff#reports', 'late-' || (p->>'session_id'), true));
    end if;
  end if;
  return v_res;
end $function$;

revoke all on function public.staff_op9(jsonb) from public, anon;
grant execute on function public.staff_op9(jsonb) to authenticated;

-- The older entry points skip the checks above. Lock them; staff_op9 still calls staff_op8 inside.
-- staff_op6 (shifts) is optional: staff_op7 uses it only when it exists.
do $lock$
declare f text;
begin
  foreach f in array array['staff_op', 'staff_op2', 'staff_op3', 'staff_op4', 'staff_op5', 'staff_op6', 'staff_op7', 'staff_op8'] loop
    if to_regprocedure('public.' || f || '(jsonb)') is not null then
      execute format('revoke execute on function public.%I(jsonb) from public, anon, authenticated', f);
    end if;
  end loop;
end $lock$;
