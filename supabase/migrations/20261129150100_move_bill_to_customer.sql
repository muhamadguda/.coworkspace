-- Move an open bill from one customer to another.
-- Target has no open bill: the bill changes hands as is (place, room and all).
-- Target has an open bill: orders and payments join it and the old bill is removed.
-- A running room follows the bill: if the old customer was the booker, the new one becomes the booker.
-- Refused when that would put one customer in two running rooms.
-- Entry point is now staff_op7.

create or replace function public.staff_op7(op jsonb) returns jsonb
language plpgsql volatile security definer set search_path = public, extensions as $$
declare
  v_type text := op->>'type';
  v_uid uuid := auth.uid();
  p jsonb := coalesce(op->'payload', '{}'::jsonb);
  v_src public.bills; v_dst public.bills; v_to uuid; v_from uuid;
  v_res jsonb; v_src_live boolean; v_dst_live boolean; v_booker boolean;
begin
  if v_type is distinct from 'move_bill_to_customer' then
    -- staff_op6 (shifts) may land before or after this; use it when it is there.
    if to_regprocedure('public.staff_op6(jsonb)') is not null then
      execute 'select public.staff_op6($1)' into v_res using op;
      return v_res;
    end if;
    return public.staff_op5(op);
  end if;
  if not exists (select 1 from public.staff_profiles where user_id = v_uid and active) then raise exception 'not_staff'; end if;
  if (op->>'id') is null then raise exception 'bad_op'; end if;
  insert into public.applied_ops (op_id, type, actor) values ((op->>'id')::uuid, v_type, v_uid) on conflict (op_id) do nothing;
  if not found then return jsonb_build_object('ok', true, 'duplicate', true); end if;

  select * into v_src from public.bills where id = (p->>'bill_id')::uuid and status = 'open' for update;
  if not found then raise exception 'bill_not_open'; end if;
  v_from := v_src.customer_id;
  v_to := public.resolve_customer((p->>'customer_id')::uuid);
  if v_to is null or not exists (select 1 from public.customers where id = v_to) then raise exception 'bad_customer'; end if;
  if v_to = v_from then raise exception 'same_customer'; end if;

  v_src_live := v_src.session_id is not null and exists (select 1 from public.room_sessions where id = v_src.session_id and status = 'active');
  v_booker := v_src_live and exists (select 1 from public.room_sessions where id = v_src.session_id and booker_customer_id = v_from);

  select * into v_dst from public.bills where customer_id = v_to and status = 'open' for update;

  if not found then
    update public.bills set customer_id = v_to where id = v_src.id;
  else
    v_dst_live := v_dst.session_id is not null and exists (select 1 from public.room_sessions where id = v_dst.session_id and status = 'active');
    if v_booker and v_dst_live and v_dst.session_id <> v_src.session_id then raise exception 'target_in_other_room'; end if;
    update public.orders set bill_id = v_dst.id where bill_id = v_src.id;
    update public.payments set bill_id = v_dst.id where bill_id = v_src.id;
    update public.bills set room_fee_share = room_fee_share + v_src.room_fee_share,
      place_id = case when v_booker then v_src.place_id else place_id end,
      session_id = case when v_booker then v_src.session_id else session_id end
    where id = v_dst.id;
    delete from public.bills where id = v_src.id;
  end if;

  update public.orders set customer_id = v_to
  where bill_id = coalesce(v_dst.id, v_src.id) and customer_id = v_from;
  if v_booker then
    update public.room_sessions set booker_customer_id = v_to where id = v_src.session_id;
  end if;

  perform public.audit('move_bill_to_customer', 'bills', v_src.id::text,
    p || jsonb_build_object('from', v_from, 'to', v_to, 'merged_into', v_dst.id, 'booker', v_booker));
  return jsonb_build_object('ok', true, 'bill_id', coalesce(v_dst.id, v_src.id));
end $$;
revoke execute on function public.staff_op7(jsonb) from public, anon;
grant execute on function public.staff_op7(jsonb) to authenticated;
