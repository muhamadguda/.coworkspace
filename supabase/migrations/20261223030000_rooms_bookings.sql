-- Rooms, bookings and shifts (Dec 23 logic audit, items 3, 9 and 11; item 5 is in the counter app).
--
-- 3. A room can't be booked over a booking that has already started and is still running, or over a
--    walk-in session that is running: a fixed one until its planned end, an open one for the next hour.
-- 11. A booking can only start a room when it is still pending or confirmed, for that room.
-- 9. Only the owner can end someone else's shift.

create or replace function public.booking_overlaps(p_place uuid, p_start timestamptz, p_minutes integer, p_ignore uuid)
returns boolean language sql stable set search_path = public as $$
  select exists (
      select 1 from public.bookings b
      where b.place_id = p_place and b.id is distinct from p_ignore
        and (b.status = 'confirmed'
             or (b.status = 'started' and exists (select 1 from public.room_sessions s where s.id = b.session_id and s.status = 'active')))
        and tstzrange(b.starts_at, b.starts_at + make_interval(mins => b.duration_minutes)) && tstzrange(p_start, p_start + make_interval(mins => p_minutes)))
    or exists (
      select 1 from public.room_sessions s join public.places pl on pl.id = s.place_id
      where s.place_id = p_place and s.status = 'active' and pl.kind = 'room'
        and (p_ignore is null or s.booking_id is distinct from p_ignore)
        and case when s.planned_end is not null then s.planned_end > p_start
                 else p_start < now() + interval '1 hour' end);
$$;

-- Checks that run before an op is applied. One place for them, so the entry point stays the same.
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

  -- Business rules checked before anything is written (staff_op_guard).
  perform public.staff_op_guard(v_type, p, v_uid);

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
