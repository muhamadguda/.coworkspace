-- Partial cancel and changing an item's choices.
--
-- 1. cancel_part: cancel some of a line (1 of 3 teas), with a reason. The line keeps the rest,
--    and a removed line with the cancelled count is added beside it, so the cancellations list,
--    stock and the bill all see exactly what went.
-- 2. edit_options: staff change an item's choices (sugar, spicy...) until the order is served.
--    customer_edit_item does the same for the customer's own order, from their bill page.
-- Choices carry no price, so neither changes what the line costs.

-- Chosen options checked against the menu item's groups; names come from the menu.
create or replace function public.item_options(p_groups jsonb, p_sel jsonb) returns jsonb
language plpgsql immutable set search_path = public as $$
declare sel jsonb; grp jsonb; ch jsonb; opts jsonb := '[]'::jsonb;
begin
  if jsonb_typeof(coalesce(p_sel, '[]'::jsonb)) <> 'array' then raise exception 'bad_option'; end if;
  for sel in select * from jsonb_array_elements(coalesce(p_sel, '[]'::jsonb)) loop
    select g into grp from jsonb_array_elements(coalesce(p_groups, '[]'::jsonb)) g where g->>'id' = sel->>'group_id';
    if grp is null then raise exception 'bad_option'; end if;
    if exists (select 1 from jsonb_array_elements(opts) x where x->>'group_id' = grp->>'id') then raise exception 'bad_option'; end if;
    select c into ch from jsonb_array_elements(grp->'choices') c where c->>'id' = sel->>'choice_id';
    if ch is null then raise exception 'bad_option'; end if;
    opts := opts || jsonb_build_array(jsonb_build_object(
      'group_id', grp->>'id', 'choice_id', ch->>'id',
      'group_ar', grp->>'name_ar', 'group_en', grp->>'name_en',
      'choice_ar', ch->>'name_ar', 'choice_en', ch->>'name_en'));
  end loop;
  return opts;
end $$;
revoke all on function public.item_options(jsonb, jsonb) from public, anon, authenticated;

-- One item's choices changed, if its order isn't served yet.
create or replace function public.set_item_options(p_item uuid, p_sel jsonb, p_customer uuid) returns void
language plpgsql volatile security definer set search_path = public as $$
declare r record; v_opts jsonb;
begin
  select oi.id, oi.options, oi.voided_at, oi.name_en, o.status as ostatus, o.bill_id, o.customer_id, m.options as groups into r
  from public.order_items oi join public.orders o on o.id = oi.order_id left join public.menu_items m on m.id = oi.menu_item_id
  where oi.id = p_item for update of oi;
  if not found then raise exception 'item_not_found'; end if;
  if p_customer is not null and public.resolve_customer(r.customer_id) is distinct from public.resolve_customer(p_customer) then raise exception 'item_not_found'; end if;
  if r.ostatus not in ('new', 'accepted') or r.voided_at is not null then raise exception 'order_already_served'; end if;
  if r.bill_id is not null and exists (select 1 from public.bills where id = r.bill_id and status = 'closed') then raise exception 'bill_closed'; end if;
  v_opts := public.item_options(r.groups, p_sel);
  if v_opts = r.options then return; end if;
  update public.order_items set options = v_opts where id = r.id;
  perform public.audit('edit_options', 'order_items', r.id::text,
    jsonb_build_object('item', r.name_en, 'from', r.options, 'to', v_opts, 'by_customer', p_customer is not null));
end $$;
revoke all on function public.set_item_options(uuid, jsonb, uuid) from public, anon, authenticated;

-- The edit_item layer of the op chain takes the two new op types.
create or replace function public.staff_op2(op jsonb)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public', 'extensions'
as $function$
declare
  v_type text := op->>'type';
  v_uid uuid := auth.uid();
  v_role text;
  p jsonb := coalesce(op->'payload', '{}'::jsonb);
  v_at timestamptz := least(coalesce((op->>'at')::timestamptz, now()), now() + interval '2 minutes');
  r record; q int; v_cid uuid; v_cut int; v_void uuid;
begin
  if v_type not in ('edit_item', 'transfer_booker', 'cancel_part', 'edit_options') then
    return public.staff_op(op);
  end if;
  select role into v_role from public.staff_profiles where user_id = v_uid and active;
  if v_role is null then raise exception 'not_staff'; end if;
  insert into public.applied_ops (op_id, type, actor) values ((op->>'id')::uuid, v_type, v_uid) on conflict (op_id) do nothing;
  if not found then return jsonb_build_object('ok', true, 'duplicate', true); end if;

  if v_type = 'edit_item' then
    select oi.id, oi.qty, oi.voided_at, oi.name_en, oi.unit_price, o.status as ostatus, o.bill_id into r
    from public.order_items oi join public.orders o on o.id = oi.order_id where oi.id = (p->>'item_id')::uuid for update of oi;
    if not found then raise exception 'item_not_found'; end if;
    if r.ostatus not in ('accepted','served') or r.voided_at is not null then raise exception 'order_not_cancellable'; end if;
    if exists (select 1 from public.bills where id = r.bill_id and status = 'closed') then raise exception 'bill_closed'; end if;
    if coalesce(trim(p->>'reason'), '') = '' then raise exception 'reason_required'; end if;
    q := (p->>'qty')::int;
    if q = 0 then
      update public.order_items set voided_at = v_at, void_reason = left(trim(p->>'reason'), 200), voided_by = v_uid where id = r.id;
    elsif q between 1 and 50 then
      update public.order_items set qty = q where id = r.id;
    else
      raise exception 'bad_qty';
    end if;
    perform public.audit('edit_item', 'order_items', r.id::text, jsonb_build_object('item', r.name_en, 'from', r.qty, 'to', q, 'unit_price', r.unit_price, 'reason', p->>'reason'));
  elsif v_type = 'cancel_part' then
    select oi.*, o.status as ostatus, o.bill_id into r
    from public.order_items oi join public.orders o on o.id = oi.order_id where oi.id = (p->>'item_id')::uuid for update of oi;
    if not found then raise exception 'item_not_found'; end if;
    if r.ostatus not in ('accepted','served') or r.voided_at is not null then raise exception 'order_not_cancellable'; end if;
    if exists (select 1 from public.bills where id = r.bill_id and status = 'closed') then raise exception 'bill_closed'; end if;
    if coalesce(trim(p->>'reason'), '') = '' then raise exception 'reason_required'; end if;
    if exists (select 1 from public.customer_bundles where order_item_id = r.id) then raise exception 'bundle_qty_fixed'; end if;
    v_cut := (p->>'qty')::int;
    if v_cut is null or v_cut < 1 or v_cut > r.qty then raise exception 'bad_qty'; end if;
    if v_cut = r.qty then
      update public.order_items set voided_at = v_at, void_reason = left(trim(p->>'reason'), 200), voided_by = v_uid where id = r.id;
    else
      v_void := coalesce(nullif(p->>'void_id', '')::uuid, gen_random_uuid());
      -- Added with no menu link first: the insert trigger would re-check menus and re-price it.
      insert into public.order_items (id, order_id, menu_item_id, name_ar, name_en, unit_price, qty, options, note, voided_at, void_reason, voided_by)
      values (v_void, r.order_id, null, r.name_ar, r.name_en, r.unit_price, v_cut, r.options, r.note, v_at, left(trim(p->>'reason'), 200), v_uid);
      update public.order_items set menu_item_id = r.menu_item_id, unit_price = r.unit_price where id = v_void;
      update public.order_items set qty = r.qty - v_cut where id = r.id;
    end if;
    perform public.audit('cancel_part', 'order_items', r.id::text, jsonb_build_object('item', r.name_en, 'from', r.qty, 'cancelled', v_cut, 'unit_price', r.unit_price, 'reason', p->>'reason'));
  elsif v_type = 'edit_options' then
    perform public.set_item_options((p->>'item_id')::uuid, p->'options', null);
  elsif v_type = 'transfer_booker' then
    v_cid := public.resolve_customer((p->>'customer_id')::uuid);
    if not exists (select 1 from public.room_sessions where id = (p->>'session_id')::uuid and status = 'active') then raise exception 'session_not_active'; end if;
    if not exists (select 1 from public.bills where customer_id = v_cid and session_id = (p->>'session_id')::uuid and status = 'open') then raise exception 'not_in_session'; end if;
    update public.room_sessions set booker_customer_id = v_cid where id = (p->>'session_id')::uuid;
    perform public.audit('transfer_booker', 'room_sessions', p->>'session_id', p);
  end if;
  return jsonb_build_object('ok', true);
end $function$;

-- Customer changes the choices on their own order, from their bill page (phone + code, like every customer call).
create or replace function public.customer_edit_item(p_phone text, p_code text, p_item_id uuid, p_options jsonb)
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
  perform public.set_item_options(p_item_id, p_options, c.id);
  return jsonb_build_object('ok', true);
end $function$;
revoke all on function public.customer_edit_item(text, text, uuid, jsonb) from public;
grant execute on function public.customer_edit_item(text, text, uuid, jsonb) to anon, authenticated;

-- The customer's bill gives each item its id and, while it can still change, the item's choice groups.
create or replace function public.customer_bill(p_phone text, p_code text)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare v_phone text := public.normalize_phone(p_phone); c public.customers; b public.bills; s public.room_sessions; v_key text;
begin
  v_key := 'bill:' || v_phone;
  if not public.throttle_check(v_key) then return jsonb_build_object('error', 'too_many_attempts'); end if;
  select * into c from public.customers where phone = v_phone and code = trim(coalesce(p_code, ''));
  if not found then
    insert into public.lookup_attempts (key, ok) values (v_key, false);
    return jsonb_build_object('error', 'customer_not_found');
  end if;
  select * into b from public.bills where customer_id = c.id and status = 'open';
  if b.id is not null and b.session_id is not null then select * into s from public.room_sessions where id = b.session_id; end if;
  return jsonb_build_object(
    'customer', jsonb_build_object('name', c.name, 'phone', c.phone, 'code', c.code),
    'outstanding', public.customer_outstanding(c.id),
    'settings', (select jsonb_build_object('min_session_minutes', min_session_minutes, 'billing_step_minutes', billing_step_minutes, 'grace_minutes', grace_minutes) from public.settings where id = 1),
    'bill', case when b.id is null then null else jsonb_build_object(
      'id', b.id, 'opened_at', b.opened_at, 'room_fee_share', b.room_fee_share,
      'place', (select jsonb_build_object('kind', kind, 'name_ar', name_ar, 'name_en', name_en) from public.places where id = b.place_id),
      'orders', coalesce((select jsonb_agg(jsonb_build_object('id', o.id, 'status', o.status, 'created_at', o.created_at,
          'items', (select coalesce(jsonb_agg(jsonb_build_object('id', oi.id, 'name_ar', oi.name_ar, 'name_en', oi.name_en, 'qty', oi.qty, 'unit_price', oi.unit_price, 'options', oi.options,
                      'groups', case when o.status in ('new', 'accepted') then coalesce(m.options, '[]'::jsonb) else '[]'::jsonb end)), '[]'::jsonb)
                    from public.order_items oi left join public.menu_items m on m.id = oi.menu_item_id
                    where oi.order_id = o.id and oi.voided_at is null)) order by o.created_at)
        from public.orders o where o.bill_id = b.id or (o.customer_id = c.id and o.status = 'new')), '[]'::jsonb),
      'session', case when s.id is null then null else jsonb_build_object(
        'id', s.id, 'kind', s.kind, 'planned_end', s.planned_end, 'status', s.status, 'started_at', s.started_at, 'ended_at', s.ended_at,
        'room_fee', s.room_fee, 'is_booker', s.booker_customer_id = c.id,
        'members', (select count(*) from public.bills where session_id = s.id),
        'segments', coalesce((select jsonb_agg(jsonb_build_object('mode_id', g.mode_id, 'rate', g.rate, 'started_at', g.started_at, 'ended_at', g.ended_at,
            'name_ar', m.name_ar, 'name_en', m.name_en) order by g.started_at)
          from public.session_segments g join public.room_modes m on m.id = g.mode_id where g.session_id = s.id), '[]'::jsonb)) end
    ) end,
    'bookings', coalesce((select jsonb_agg(jsonb_build_object('id', k.id, 'status', k.status, 'starts_at', k.starts_at, 'duration_minutes', k.duration_minutes,
        'place_ar', p.name_ar, 'place_en', p.name_en, 'mode_ar', m.name_ar, 'mode_en', m.name_en) order by k.starts_at)
      from public.bookings k join public.places p on p.id = k.place_id join public.room_modes m on m.id = k.mode_id
      where k.customer_id = c.id and k.status in ('pending','confirmed') and k.starts_at > now() - interval '1 day'), '[]'::jsonb)
  );
end $function$;
