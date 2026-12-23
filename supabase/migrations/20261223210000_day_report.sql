-- Owner: every bill and every room session of one business day, for review. Closed bills of that day, bills
-- still open that were opened in it, and sessions started in it, with who did what and how each bill was paid.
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
        'opened_by', b.opened_by, 'closed_by', b.closed_by,
        'items_total', coalesce(b.items_total, public.bill_items_total(b.id)), 'room_fee', b.room_fee_share,
        'discount', b.discount_amount, 'discount_reason', b.discount_reason, 'total', b.total, 'pay_later', b.pay_later,
        'payments', coalesce((select jsonb_agg(jsonb_build_object('method', p.method, 'amount', p.amount, 'kind', p.kind, 'by', p.created_by, 'at', p.paid_at, 'voided', p.voided_at is not null) order by p.paid_at)
            from public.payments p where p.bill_id = b.id), '[]'::jsonb),
        'items', coalesce((select jsonb_agg(jsonb_build_object('name_ar', oi.name_ar, 'name_en', oi.name_en, 'qty', oi.qty, 'price', oi.unit_price, 'voided', oi.voided_at is not null, 'void_reason', oi.void_reason) order by o.created_at)
            from public.orders o join public.order_items oi on oi.order_id = o.id where o.bill_id = b.id and o.status <> 'cancelled'), '[]'::jsonb)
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
    'staff', coalesce((select jsonb_agg(jsonb_build_object('user_id', user_id, 'name', name)) from public.staff_profiles), '[]'::jsonb)
  );
end $$;
revoke all on function public.owner_day_detail(date) from public, anon;
grant execute on function public.owner_day_detail(date) to authenticated;
