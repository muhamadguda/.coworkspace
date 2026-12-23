-- Orders (Dec 23 logic audit, items 7, 8, 10, 12 and 13; the offline price gap is in the counter app).
--
-- 7. Moving a bill to another customer or place re-prices its custom-menu items for the new one
--    (only items that were at the old customer's custom price; regular items keep their price).
-- 8. A guest who just checked out at a place can't open a new bill there from its QR code.
-- 10. Two counters opening a bill for the same customer offline end up with one bill, not refused orders.
-- 12. A customer's order is accepted only while every item in it is still on and available.
-- 13. The event sign-up limit is per event and much higher, so a busy event doesn't block real guests.

create table if not exists public.bill_aliases (
  alias_id uuid primary key,
  bill_id uuid not null references public.bills(id) on delete cascade,
  created_at timestamptz not null default now()
);
alter table public.bill_aliases enable row level security;
revoke all on public.bill_aliases from anon, authenticated;

create or replace function public.reprice_orders(p_orders uuid[], p_old_customer uuid, p_old_place uuid) returns void
language plpgsql security definer set search_path = public as $$
declare r record; v_old numeric; v_new numeric;
begin
  for r in select oi.id, oi.menu_item_id, oi.unit_price, m.price as reg, b.customer_id, b.place_id
           from public.order_items oi join public.orders o on o.id = oi.order_id join public.bills b on b.id = o.bill_id
           join public.menu_items m on m.id = oi.menu_item_id
           where o.id = any(p_orders) and o.ordered_by is null and oi.voided_at is null and b.status = 'open'
             and o.status in ('new', 'accepted', 'served') loop
    v_old := coalesce(public.custom_price(r.menu_item_id, public.resolve_customer(p_old_customer), p_old_place), r.reg);
    v_new := coalesce(public.custom_price(r.menu_item_id, public.resolve_customer(r.customer_id), r.place_id), r.reg);
    if r.unit_price = v_old and v_new <> v_old then
      update public.order_items set unit_price = v_new where id = r.id;
    end if;
  end loop;
end $$;
revoke all on function public.reprice_orders(uuid[], uuid, uuid) from public, anon, authenticated;

create or replace function public.staff_op_guard(p_type text, p jsonb, p_uid uuid) returns void
language plpgsql stable security definer set search_path = public as $$
declare k public.bookings; v_owner boolean := exists (select 1 from public.staff_profiles where user_id = p_uid and active and role = 'owner');
begin
  -- 11. Start a room from a booking only while that booking is still waiting, and only in its room.
  if p_type = 'start_session' and nullif(p->>'booking_id', '') is not null then
    select * into k from public.bookings where id = (p->>'booking_id')::uuid;
    if not found or k.status not in ('pending', 'confirmed') or k.place_id is distinct from (p->>'place_id')::uuid then
      raise exception 'booking_not_startable';
    end if;
  end if;
  -- 12. A customer's order is accepted only while everything in it can still be made.
  if p_type = 'accept_order' and exists (
       select 1 from public.order_items oi join public.menu_items m on m.id = oi.menu_item_id
       where oi.order_id = (p->>'order_id')::uuid and oi.voided_at is null and (not m.active or not m.available)) then
    raise exception 'order_item_sold_out';
  end if;
  -- 9. Someone else's shift: owner only.
  if p_type = 'shift_end' and p ? 'shift_id' and not v_owner
     and exists (select 1 from public.staff_shifts where id = (p->>'shift_id')::uuid and user_id is distinct from p_uid) then
    raise exception 'not_your_shift';
  end if;
end $$;
revoke all on function public.staff_op_guard(text, jsonb, uuid) from public, anon, authenticated;

create or replace function public.staff_op9(op jsonb)
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare
  v_uid uuid := auth.uid();
  v_type text := op->>'type';
  p jsonb := coalesce(op->'payload', '{}'::jsonb);
  v_at timestamptz := coalesce((op->>'at')::timestamptz, now());
  v_late interval;
  v_key text; v_cid uuid; v_day date; v_res jsonb; v_moved boolean := false; v_clamped boolean := false; pl text[];
  v_bid uuid; v_src public.bills; v_orders uuid[]; v_shares jsonb;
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

  -- 10. Two counters opened a bill for the same customer while offline: the second one joins the first,
  -- and everything queued against it lands on the real bill.
  if v_type = 'open_bill' then
    select id into v_bid from public.bills where customer_id = public.resolve_customer((p->>'customer_id')::uuid) and status = 'open';
    if v_bid is not null and v_bid <> (p->>'id')::uuid then
      insert into public.bill_aliases (alias_id, bill_id) values ((p->>'id')::uuid, v_bid) on conflict (alias_id) do nothing;
      insert into public.applied_ops (op_id, type, actor) values ((op->>'id')::uuid, v_type, v_uid) on conflict (op_id) do nothing;
      return jsonb_build_object('ok', true, 'bill_id', v_bid, 'merged', true);
    end if;
  end if;
  if v_type in ('staff_order', 'checkout', 'move_bill', 'move_bill_to_customer') and nullif(p->>'bill_id', '') is not null then
    select bill_id into v_bid from public.bill_aliases where alias_id = (p->>'bill_id')::uuid;
    if v_bid is not null then p := jsonb_set(p, '{bill_id}', to_jsonb(v_bid)); end if;
  end if;
  if v_type = 'end_session' and jsonb_typeof(p->'shares') = 'array' then
    select coalesce(jsonb_agg(case when a.bill_id is null then x else jsonb_set(x, '{bill_id}', to_jsonb(a.bill_id)) end), '[]'::jsonb) into v_shares
    from jsonb_array_elements(p->'shares') x left join public.bill_aliases a on a.alias_id = (x->>'bill_id')::uuid;
    p := jsonb_set(p, '{shares}', v_shares);
  end if;
  op := jsonb_set(op, '{payload}', p);

  -- 7. Moving a bill: remember who and where its prices were for.
  if v_type in ('move_bill', 'move_bill_to_customer') then
    select * into v_src from public.bills where id = (p->>'bill_id')::uuid;
    select coalesce(array_agg(id), '{}') into v_orders from public.orders where bill_id = v_src.id;
  end if;

  -- Business rules checked before anything is written (staff_op_guard).
  perform public.staff_op_guard(v_type, p, v_uid);

  v_res := public.staff_op8(op);
  if coalesce((v_res->>'duplicate')::boolean, false) then return v_res; end if;

  -- 7. Custom-menu prices follow the bill to its new customer or place.
  if v_type in ('move_bill', 'move_bill_to_customer') and v_src.id is not null then
    perform public.reprice_orders(v_orders, v_src.customer_id, v_src.place_id);
    if v_type = 'move_bill_to_customer' and (v_res->>'bill_id')::uuid is distinct from v_src.id then
      -- The bill was merged away: anything still queued against it lands on the one it joined.
      insert into public.bill_aliases (alias_id, bill_id) values (v_src.id, (v_res->>'bill_id')::uuid) on conflict (alias_id) do nothing;
    end if;
  end if;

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

-- 8 and 13: small changes to the customer functions, made in place.
do $$
declare d text;
begin
  d := pg_get_functiondef('public.customer_place_order2(uuid,text,text,text,text,jsonb,text,boolean)'::regprocedure);
  if position('  if not coalesce(p_to_station, false) then' in d) = 0 then raise exception 'patch customer_place_order2 failed'; end if;
  d := replace(d, '  if not coalesce(p_to_station, false) then', '  -- Just checked out here and no open bill: a new order goes through the counter.
  if not coalesce(p_to_station, false) and coalesce(p_token, '''') <> ''''
     and not exists (select 1 from public.orders where id = p_order_id)
     and exists (select 1 from public.customers cu where cu.phone = public.normalize_phone(p_phone)
       and not exists (select 1 from public.bills b where b.customer_id = cu.id and b.status = ''open'')
       and exists (select 1 from public.bills b join public.places pl on pl.id = b.place_id
                   where b.customer_id = cu.id and b.status = ''closed'' and pl.qr_token = p_token and b.closed_at > now() - interval ''3 hours'')) then
    raise exception ''checked_out'';
  end if;
  if not coalesce(p_to_station, false) then');
  execute d;

  d := pg_get_functiondef('public.customer_event_signup2(uuid,text,text,text,integer,text,boolean)'::regprocedure);
  if position('if (select count(*) from public.event_signups where updated_at > now() - interval ''1 minute'') >= 30 then' in d) = 0 then raise exception 'patch customer_event_signup2 failed'; end if;
  d := replace(d, 'if (select count(*) from public.event_signups where updated_at > now() - interval ''1 minute'') >= 30 then',
                  'if (select count(*) from public.event_signups where event_id = e.id and updated_at > now() - interval ''1 minute'') >= 120 then');
  execute d;
end $$;
