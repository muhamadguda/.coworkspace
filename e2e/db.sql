-- Business rules, checked straight against the database. Runs in one transaction and rolls back.
\set ON_ERROR_STOP on
begin;

do $t$
declare uid uuid; plan uuid := gen_random_uuid(); cust uuid := gen_random_uuid(); bund uuid := gen_random_uuid();
  room uuid; mode uuid; sess uuid := gen_random_uuid(); bill uuid; item uuid; ord uuid := gen_random_uuid(); oi uuid := gen_random_uuid();
  r jsonb; v numeric; ok boolean;
  area uuid := gen_random_uuid(); amode uuid := gen_random_uuid(); c1 uuid := gen_random_uuid(); c2 uuid := gen_random_uuid(); tok text; call uuid; ev uuid := gen_random_uuid();
begin
  select user_id into uid from staff_profiles where role = 'owner' and active limit 1;
  perform set_config('request.jwt.claims', json_build_object('sub', uid, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);
  select id into room from places p where kind = 'room' and active and not exists (select 1 from room_sessions s where s.place_id = p.id and s.status = 'active') order by sort limit 1;
  select id into mode from room_modes where active order by sort limit 1;

  -- Bundle sold on a bill, used when the room ends.
  insert into bundle_plans (id, name_ar, name_en, hours, price, valid_days) values (plan, 'باقة', '10h pack', 10, 1000, 30);
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'ensure_customer', 'payload', jsonb_build_object('id', cust, 'phone', '01099998888')));
  r := staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'sell_bundle', 'payload', jsonb_build_object('id', bund, 'plan_id', plan, 'customer_id', cust, 'bill_id', gen_random_uuid(), 'order_id', gen_random_uuid(), 'item_id', gen_random_uuid())));
  bill := (r->>'bill_id')::uuid;
  assert (select sum(oi2.unit_price) from order_items oi2 join orders o on o.id = oi2.order_id where o.bill_id = bill) = 1000, 'bundle line on bill';
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'start_session', 'at', now() - interval '2 hours', 'payload', jsonb_build_object('id', sess, 'place_id', room, 'customer_id', cust, 'bill_id', bill, 'mode_id', mode, 'kind', 'open', 'segment_id', gen_random_uuid())));
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'end_session', 'payload', jsonb_build_object('session_id', sess, 'billed_minutes', 120, 'room_fee', 0, 'split_mode', 'booker',
    'shares', jsonb_build_array(jsonb_build_object('bill_id', bill, 'amount', 0)),
    'bundle', jsonb_build_object('bundle_id', bund, 'minutes', 120, 'amount', (select rate * 2 from session_segments where session_id = sess)))));
  assert (select minutes_used from customer_bundles where id = bund) = 120, 'bundle minutes used';
  begin
    perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'edit_item', 'payload', jsonb_build_object('item_id', (select order_item_id from customer_bundles where id = bund), 'qty', 0, 'reason', 'x')));
    ok := false;
  exception when others then ok := sqlerrm = 'bundle_in_use'; end;
  assert ok, 'a used bundle cannot be voided';

  -- Bundle worth more than the room is refused.
  begin
    perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'end_session', 'payload', jsonb_build_object('session_id', gen_random_uuid())));
    ok := false;
  exception when others then ok := true; end;
  assert ok, 'ending an unknown session fails';

  -- Stock.
  select id into item from menu_items where active and options = '[]'::jsonb order by sort limit 1;
  update menu_items set track_stock = true, stock_qty = 0, low_stock_at = 2 where id = item;
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'stock_adjust', 'payload', jsonb_build_object('menu_item_id', item, 'reason', 'restock', 'qty', 3)));
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'staff_order', 'payload', jsonb_build_object('bill_id', bill, 'order_id', ord, 'items', jsonb_build_array(jsonb_build_object('id', oi, 'menu_item_id', item, 'qty', 3, 'options', '[]'::jsonb)))));
  assert (select stock_qty = 0 and not available from menu_items where id = item), 'sold out at zero';
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'edit_item', 'payload', jsonb_build_object('item_id', oi, 'qty', 1, 'reason', 'wrong')));
  assert (select stock_qty = 2 and available from menu_items where id = item), 'back on after a return';
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'cancel_order', 'payload', jsonb_build_object('order_id', ord, 'reason', 'test')));
  assert (select stock_qty from menu_items where id = item) = 3, 'cancel returns stock';
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'stock_adjust', 'payload', jsonb_build_object('menu_item_id', item, 'reason', 'count', 'qty', 10)));
  assert (select stock_qty from menu_items where id = item) = 10, 'count sets stock';

  -- Idempotent ops: the same op id twice changes nothing the second time.
  r := jsonb_build_object('id', gen_random_uuid(), 'type', 'stock_adjust', 'payload', jsonb_build_object('menu_item_id', item, 'reason', 'restock', 'qty', 5));
  perform staff_op10(r);
  perform staff_op10(r);
  assert (select stock_qty from menu_items where id = item) = 15, 'retried op applied once';

  -- Loyalty: every visit earns a reward when set to 1.
  update settings set loyalty_every = 1, loyalty_reward_minutes = 60 where id = 1;
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'checkout', 'payload', jsonb_build_object('bill_id', bill, 'payments', jsonb_build_array(jsonb_build_object('id', gen_random_uuid(), 'method', 'cash', 'amount', 1000)), 'pay_later', 0)));
  assert (select status from bills where id = bill) = 'closed', 'bill closed';
  assert (select count(*) from customer_bundles where customer_id = cust and source = 'loyalty') = 1, 'loyalty reward issued';

  -- Reopen keeps the payment on its day (the next checkout only asks for the difference).
  r := owner_reopen_bill(bill, 'e2e');
  assert (select status from bills where id = bill) = 'open', 'reopened';
  assert (select count(*) from payments where bill_id = bill and voided_at is null) = 1, 'payment kept';

  -- Shared area: one timer per person, up to the seats.
  insert into places (id, kind, name_ar, name_en, capacity) values (area, 'area', 'مساحة', 'Area e2e', 1);
  insert into room_modes (id, name_ar, name_en, hourly_rate, place_scope) values (amode, 'كرسي', 'Seat', 30, 'area');
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'ensure_customer', 'payload', jsonb_build_object('id', c1, 'phone', '01099990001')));
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'ensure_customer', 'payload', jsonb_build_object('id', c2, 'phone', '01099990002')));
  begin
    perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'start_session', 'payload', jsonb_build_object('id', gen_random_uuid(), 'place_id', area, 'customer_id', c2, 'bill_id', gen_random_uuid(), 'mode_id', mode, 'kind', 'open', 'segment_id', gen_random_uuid())));
    ok := false;
  exception when others then ok := sqlerrm = 'mode_not_here'; end;
  assert ok, 'a room mode (PlayStation...) is refused in a shared area';
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'start_session', 'payload', jsonb_build_object('id', gen_random_uuid(), 'place_id', area, 'customer_id', c1, 'bill_id', gen_random_uuid(), 'mode_id', amode, 'kind', 'open', 'segment_id', gen_random_uuid())));
  begin
    perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'start_session', 'payload', jsonb_build_object('id', gen_random_uuid(), 'place_id', area, 'customer_id', c2, 'bill_id', gen_random_uuid(), 'mode_id', amode, 'kind', 'open', 'segment_id', gen_random_uuid())));
    ok := false;
  exception when others then ok := sqlerrm = 'area_full'; end;
  assert ok, 'a full shared area refuses another person';
  update places set capacity = 2 where id = area;
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'start_session', 'payload', jsonb_build_object('id', gen_random_uuid(), 'place_id', area, 'customer_id', c2, 'bill_id', gen_random_uuid(), 'mode_id', amode, 'kind', 'open', 'segment_id', gen_random_uuid())));
  assert (select count(*) from room_sessions where place_id = area and status = 'active') = 2, 'two people, two timers, one area';
  update places set capacity = 5 where id = area;
  begin
    perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'start_session', 'payload', jsonb_build_object('id', gen_random_uuid(), 'place_id', area, 'customer_id', c2, 'bill_id', gen_random_uuid(), 'mode_id', amode, 'kind', 'open', 'segment_id', gen_random_uuid())));
    ok := false;
  exception when others then ok := sqlstate = '23505' or sqlerrm = 'customer_in_other_room'; end;
  assert ok, 'one person cannot run two timers in the same area';

  -- Server re-checks room fees: a right fee is recorded quietly, a wrong one is flagged.
  update settings set min_session_minutes = 60, billing_step_minutes = 15 where id = 1;
  r := staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'end_session', 'payload', jsonb_build_object(
    'session_id', (select id from room_sessions where place_id = area and booker_customer_id = c1 and status = 'active'),
    'billed_minutes', 60, 'room_fee', 30, 'split_mode', 'booker',
    'shares', jsonb_build_array(jsonb_build_object('bill_id', (select id from bills where customer_id = c1 and status = 'open'), 'amount', 30)))));
  assert (select abs(diff) < 1 from fee_checks f join room_sessions s on s.id = f.session_id where s.booker_customer_id = c1 and s.place_id = area), 'correct fee passes the check';
  r := staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'end_session', 'payload', jsonb_build_object(
    'session_id', (select id from room_sessions where place_id = area and booker_customer_id = c2 and status = 'active'),
    'billed_minutes', 60, 'room_fee', 1, 'split_mode', 'booker',
    'shares', jsonb_build_array(jsonb_build_object('bill_id', (select id from bills where customer_id = c2 and status = 'open'), 'amount', 1)))));
  assert exists (select 1 from audit_log where action = 'fee_mismatch'), 'a wrong fee is flagged to the owner';
  assert jsonb_array_length(owner_fee_checks(current_date - 1, current_date + 1)) >= 1, 'owner sees the mismatch';

  -- Open-ended booking holds the room and says so.
  r := customer_book3('01099990009', (select code from customers where phone = '01099990009'), 'Open', room, (select id from room_modes where active and not staff_only and place_scope <> 'area' order by sort limit 1), now() + interval '3 days', 60, true, null, '');
  assert (select open_ended and duration_minutes = 720 from bookings where id = (r->>'booking_id')::uuid), 'open-ended booking stored';
  -- Staff-only modes (PlayStation) can't be booked by customers. (Seed runs after migrations, so mark it here.)
  update room_modes set staff_only = true where name_en ilike '%playstation%';
  ok := false;
  begin
    perform customer_book3('01099990010', (select code from customers where phone = '01099990010'), 'PS', room, (select id from room_modes where staff_only limit 1), now() + interval '4 days', 60, false, null, '');
  exception when others then ok := sqlerrm = 'staff_only_mode';
  end;
  assert ok, 'customer cannot book a staff-only mode';

  -- Call staff from a table QR: one ring per reason until handled.
  select qr_token into tok from places where kind = 'table' and active limit 1;
  r := customer_call_staff2(tok, 'water', null);
  call := (r->>'id')::uuid;
  assert (customer_call_staff2(tok, 'water', null)->>'duplicate')::boolean, 'pressing again does not ring twice';
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'handle_call', 'payload', jsonb_build_object('call_id', call)));
  assert (select handled_at is not null from staff_calls where id = call), 'call handled';
  assert jsonb_array_length(staff_snapshot2()->'staff_calls') >= 1, 'calls in the snapshot';

  -- Events: seats are capped; signing up again changes the seats instead of adding.
  insert into events (id, title_ar, title_en, starts_at, capacity) values (ev, 'تجربة', 'E2E', now() + interval '1 day', 3);
  r := customer_event_signup2(ev, '01099990003', (select code from customers where phone = '01099990003'), 'Guest', 2, '', true);
  assert (r->>'seats_left')::int = 1, 'seats left after sign-up';
  r := customer_event_signup2(ev, '01099990003', (select code from customers where phone = '01099990003'), 'Guest', 3, '', false);
  assert (r->>'seats_left')::int = 0 and (r->>'updated')::boolean, 'same person updates their seats';
  begin
    perform customer_event_signup2(ev, '01099990004', (select code from customers where phone = '01099990004'), 'Other', 1, '', false);
    ok := false;
  exception when others then ok := sqlerrm = 'event_full'; end;
  assert ok, 'a full event refuses';
  assert (select offers_opt_in from customers where phone = '01099990003'), 'sign-up opted in to offers';
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'set_offers', 'payload', jsonb_build_object('customer_id', (select id from customers where phone = '01099990003'), 'on', false)));
  assert not (select offers_opt_in from customers where phone = '01099990003'), 'counter can opt a customer out';
  assert exists (select 1 from jsonb_array_elements(public_catalog2()->'events') x where x->>'id' = ev::text), 'event on the public catalog';
  perform customer_events_watch('{"endpoint":"https://push.example.com/e2e","keys":{"p256dh":"k","auth":"a"}}'::jsonb, 'en', true);
  assert owner_event_audience() >= 1, 'event followers counted';
  r := owner_announce_event(ev);
  assert (r->>'sent')::int >= 1, 'announcement sent to followers';
  begin
    perform owner_announce_event(ev);
    ok := false;
  exception when others then ok := sqlerrm = 'already_announced'; end;
  assert ok, 'no double announcement';
  perform customer_event_cancel(ev, '01099990003', (select code from customers where phone = '01099990003'));
  assert (select status from event_signups s join customers c on c.id = s.customer_id where c.phone = '01099990003' and s.event_id = ev) = 'cancelled', 'guest cancels own seat';
  assert (public_events()->0->>'id') is not null, 'events still listed';

  -- Anonymous callers cannot touch stock or staff ops.
  perform set_config('role', 'anon', true);
  perform set_config('request.jwt.claims', '{"role":"anon"}', true);
  begin
    perform stock_apply(item, -100, 'hack', null);
    ok := false;
  exception when insufficient_privilege then ok := true; end;
  assert ok, 'anon cannot call stock_apply at all';
  begin
    perform push_send('[{"endpoint":"https://example.com","title":"x"}]'::jsonb);
    ok := false;
  exception when insufficient_privilege then ok := true; end;
  assert ok, 'anon cannot send pushes';
  begin
    perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'handle_call', 'payload', '{}'::jsonb));
    ok := false;
  exception when others then ok := true; end;
  assert ok, 'anon cannot handle calls';
  begin
    perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'open_day', 'payload', '{}'::jsonb));
    ok := false;
  exception when others then ok := true; end;
  assert ok, 'anon staff_op refused';
  perform set_config('role', 'postgres', true);
  assert (select stock_qty from menu_items where id = item) = 15, 'anon stock change ignored';
  raise notice 'db tests: all passed';
end $t$;

-- Custom menus and stations.
do $s$
declare uid uuid; hid uuid; pub uuid; st jsonb; st2 jsonb; m jsonb; r jsonb; ok boolean; mcode text; acct uuid; ord uuid := gen_random_uuid(); menu uuid; n int;
begin
  select user_id into uid from staff_profiles where role = 'owner' and active limit 1;
  perform set_config('request.jwt.claims', json_build_object('sub', uid, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);
  select id into hid from menu_items where active and options = '[]'::jsonb order by sort desc limit 1;
  select id into pub from menu_items where active and options = '[]'::jsonb and id <> hid order by sort limit 1;
  update menu_items set public = false, available = true where id = hid;
  assert not exists (select 1 from jsonb_array_elements(public_catalog2()->'items') x where x->>'id' = hid::text), 'hidden item not on public menu';

  st := owner_create_station('');
  assert (select name like 'Station %' from stations where id = (st->>'id')::uuid), 'default station name';
  acct := (st->>'account_customer_id')::uuid;
  m := owner_add_member('station', (st->>'id')::uuid, '01055550001', 'Sara');
  mcode := m->>'code';
  assert st->'menu_id' = 'null'::jsonb, 'new station has no menu of its own';
  insert into custom_menus (name_ar, name_en) values ('ستيشن', 'Station menu') returning id into menu;
  insert into custom_menu_items (menu_id, menu_item_id) values (menu, hid);
  perform owner_set_station_menu((st->>'id')::uuid, menu);

  r := customer_my_menus('01055550001', '0000');
  assert r->>'error' = 'customer_not_found', 'my menus needs the right code';
  r := customer_my_menus('01055550001', mcode);
  assert r->'station'->>'name' like 'Station %', 'member sees their station';
  assert exists (select 1 from jsonb_array_elements(r->'items') x where x->>'id' = hid::text), 'member sees the hidden item';

  -- Strangers can't order a hidden item; members can.
  begin
    perform customer_place_order(gen_random_uuid(), null, '01055550009', null, 'X', jsonb_build_array(jsonb_build_object('menu_item_id', hid, 'qty', 1)), '');
    ok := false;
  exception when others then ok := sqlerrm = 'item_not_found'; end;
  assert ok, 'stranger cannot order a hidden item';
  perform customer_place_order(gen_random_uuid(), null, '01055550001', mcode, '', jsonb_build_array(jsonb_build_object('menu_item_id', hid, 'qty', 1)), '');
  perform customer_place_order(gen_random_uuid(), null, '01055550009', null, 'X', jsonb_build_array(jsonb_build_object('menu_item_id', pub, 'qty', 1)), '');

  -- Ordering on the station account needs phone and code, and lands on the station's own bill.
  r := customer_place_order2(gen_random_uuid(), null, '01055550001', '0000', '', jsonb_build_array(jsonb_build_object('menu_item_id', pub, 'qty', 1)), '', true);
  assert r->>'error' = 'customer_not_found', 'station order needs the code';
  begin
    perform customer_place_order2(gen_random_uuid(), null, '01055550009', (select code from customers where phone = '01055550009'), '', jsonb_build_array(jsonb_build_object('menu_item_id', pub, 'qty', 1)), '', true);
    ok := false;
  exception when others then ok := sqlerrm = 'not_station_member'; end;
  assert ok, 'non-member cannot charge a station';
  r := customer_place_order2(ord, null, '01055550001', mcode, '', jsonb_build_array(jsonb_build_object('menu_item_id', hid, 'qty', 2)), 'desk 3', true);
  assert (select customer_id = acct and ordered_by = (m->>'customer_id')::uuid and note like '%Sara%desk 3' from orders where id = ord), 'order on the station account';
  assert exists (select 1 from bills where customer_id = acct and status = 'open' and place_id is null and session_id is null), 'station bill open, no room';
  r := staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'accept_order', 'payload', jsonb_build_object('order_id', ord)));
  assert (r->>'bill_id')::uuid = (select id from bills where customer_id = acct and status = 'open'), 'accepted onto the station bill';
  assert (owner_stations_menus()->'stations'->0->>'open_bill')::numeric > 0, 'owner sees the open tab';

  -- The account's code alone never orders.
  r := customer_place_order(gen_random_uuid(), null, '', (select code from customers where id = acct), '', jsonb_build_array(jsonb_build_object('menu_item_id', pub, 'qty', 1)), '');
  assert r->>'error' = 'customer_not_found', 'station account code is refused';

  -- One station per person.
  st2 := owner_create_station('Station B');
  begin
    perform owner_add_member('station', (st2->>'id')::uuid, '01055550001', '');
    ok := false;
  exception when others then ok := sqlerrm = 'already_in_station'; end;
  assert ok, 'one station per person';

  -- A plain custom menu by phone.
  insert into custom_menus (name_ar, name_en) values ('خاص', 'VIP') returning id into menu;
  insert into custom_menu_items (menu_id, menu_item_id) values (menu, hid);
  m := owner_add_member('menu', menu, '01055550002', '');
  r := customer_my_menus('01055550002', m->>'code');
  assert r->'station' = 'null'::jsonb and jsonb_array_length(r->'menus') = 1, 'custom menu member sees it, no station';
  update custom_menus set active = false where id = menu;
  r := customer_my_menus('01055550002', m->>'code');
  assert jsonb_array_length(r->'menus') = 0, 'inactive menu hidden';

  -- Anonymous callers.
  perform set_config('role', 'anon', true);
  perform set_config('request.jwt.claims', '{"role":"anon"}', true);
  select count(*) into n from menu_items where id = hid;
  assert n = 0, 'anon cannot read hidden items';
  begin
    perform owner_create_station('x');
    ok := false;
  exception when others then ok := true; end;
  assert ok, 'anon cannot create stations';
  begin
    insert into station_members (station_id, customer_id) values ((st->>'id')::uuid, (m->>'customer_id')::uuid);
    ok := false;
  exception when others then ok := true; end;
  assert ok, 'anon cannot add station members';
  perform set_config('role', 'postgres', true);
  raise notice 'station tests: all passed';
end $s$;

-- Custom menus applied to places, stations and events.
do $m$
declare uid uuid; hid uuid; pub uuid; menu uuid; tbl uuid; ttok text; rm uuid; rtok text; st jsonb; mem jsonb; r jsonb; ok boolean; ev uuid := gen_random_uuid(); ev2 uuid := gen_random_uuid(); g jsonb;
begin
  select user_id into uid from staff_profiles where role = 'owner' and active limit 1;
  perform set_config('request.jwt.claims', json_build_object('sub', uid, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);
  select id into hid from menu_items where active and options = '[]'::jsonb order by sort desc limit 1;
  select id into pub from menu_items where active and options = '[]'::jsonb and id <> hid order by sort limit 1;
  update menu_items set public = false, available = true where id = hid;
  select id, qr_token into tbl, ttok from places where kind = 'table' and active order by sort limit 1;
  select id, qr_token into rm, rtok from places where kind = 'room' and active order by sort limit 1;
  insert into custom_menus (name_ar, name_en) values ('ترابيزات', 'Tables menu') returning id into menu;
  insert into custom_menu_items (menu_id, menu_item_id) values (menu, hid);
  insert into custom_menu_targets (menu_id, kind) values (menu, 'all_tables');

  r := customer_menus2('', '', ttok);
  assert exists (select 1 from jsonb_array_elements(r->'menus') x where x->>'id' = menu::text), 'table QR shows the tables menu';
  r := customer_menus2('', '', rtok);
  assert not exists (select 1 from jsonb_array_elements(r->'menus') x where x->>'id' = menu::text), 'room QR does not';
  perform customer_place_order(gen_random_uuid(), ttok, '01066660001', null, '', jsonb_build_array(jsonb_build_object('menu_item_id', hid, 'qty', 1)), '');
  begin
    perform customer_place_order(gen_random_uuid(), rtok, '01066660001', (select code from customers where phone = '01066660001'), '', jsonb_build_array(jsonb_build_object('menu_item_id', hid, 'qty', 1)), '');
    ok := false;
  exception when others then ok := sqlerrm = 'item_not_found'; end;
  assert ok, 'tables-only item refused from a room';
  insert into custom_menu_targets (menu_id, kind, ref_id) values (menu, 'place', rm);
  perform customer_place_order(gen_random_uuid(), rtok, '01066660002', null, '', jsonb_build_array(jsonb_build_object('menu_item_id', hid, 'qty', 1)), '');
  begin
    insert into custom_menu_targets (menu_id, kind) values (menu, 'all_tables');
    ok := false;
  exception when unique_violation then ok := true; end;
  assert ok, 'same target twice refused';
  delete from custom_menu_targets where menu_id = menu;

  -- All stations: every station member sees it, without a QR.
  insert into custom_menu_targets (menu_id, kind) values (menu, 'all_stations');
  st := owner_create_station('Targets test');
  mem := owner_add_member('station', (st->>'id')::uuid, '01066660003', '');
  r := customer_menus2('01066660003', mem->>'code', null);
  assert (r->>'known')::boolean and exists (select 1 from jsonb_array_elements(r->'menus') x where x->>'id' = menu::text), 'station member sees the all-stations menu';
  r := customer_menus2('01066660001', (select code from customers where phone = '01066660001'), null);
  assert not exists (select 1 from jsonb_array_elements(r->'menus') x where x->>'id' = menu::text), 'non-member does not';
  delete from custom_menu_targets where menu_id = menu;

  -- Event: signed-up guests, from 2 hours before the start.
  insert into events (id, title_ar, title_en, starts_at, place_id) values (ev, 'ليلة', 'Night', now() + interval '1 hour', null);
  insert into events (id, title_ar, title_en, starts_at) values (ev2, 'بكرة', 'Tomorrow', now() + interval '2 days');
  g := customer_event_signup2(ev, '01066660004', (select code from customers where phone = '01066660004'), 'Guest', 1, '', false);
  perform customer_event_signup2(ev2, '01066660004', (select code from customers where phone = '01066660004'), 'Guest', 1, '', false);
  insert into custom_menu_targets (menu_id, kind, ref_id) values (menu, 'event', ev);
  r := customer_menus2('01066660004', (select code from customers where phone = '01066660004'), null);
  assert exists (select 1 from jsonb_array_elements(r->'menus') x where x->>'id' = menu::text), 'event guest sees the event menu';
  update custom_menu_targets set ref_id = ev2 where menu_id = menu;
  r := customer_menus2('01066660004', (select code from customers where phone = '01066660004'), null);
  assert not exists (select 1 from jsonb_array_elements(r->'menus') x where x->>'id' = menu::text), 'not before the event window';
  assert jsonb_array_length(owner_stations_menus()->'events') >= 2, 'owner sees events to target';
  assert exists (select 1 from jsonb_array_elements(owner_stations_menus()->'menus') x where x->>'id' = menu::text and jsonb_array_length(x->'targets') = 1), 'owner sees targets';

  perform set_config('role', 'anon', true);
  perform set_config('request.jwt.claims', '{"role":"anon"}', true);
  begin
    insert into custom_menu_targets (menu_id, kind) values (menu, 'all_rooms');
    ok := false;
  exception when others then ok := true; end;
  assert ok, 'anon cannot add targets';
  r := customer_menus2('', '', ttok);
  assert r ? 'menus', 'anon can read menus for a QR';
  perform set_config('role', 'postgres', true);
  raise notice 'menu target tests: all passed';
end $m$;

-- Moving a bill to another customer.
do $mv$
declare uid uuid; room uuid; mode uuid; sess uuid := gen_random_uuid();
  a uuid := gen_random_uuid(); b uuid := gen_random_uuid(); c uuid := gen_random_uuid();
  ba uuid := gen_random_uuid(); bb uuid := gen_random_uuid(); bc uuid := gen_random_uuid(); ok boolean;
begin
  select user_id into uid from staff_profiles where role = 'owner' and active limit 1;
  perform set_config('request.jwt.claims', json_build_object('sub', uid, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);
  select id into room from places p where kind = 'room' and active and not exists (select 1 from room_sessions s where s.place_id = p.id and s.status = 'active') order by sort limit 1;
  select id into mode from room_modes where active and place_scope in ('all', 'room') order by sort limit 1;
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'ensure_customer', 'payload', jsonb_build_object('id', a, 'phone', '01077770001')));
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'ensure_customer', 'payload', jsonb_build_object('id', b, 'phone', '01077770002')));
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'ensure_customer', 'payload', jsonb_build_object('id', c, 'phone', '01077770003')));

  -- A books a running room; the bill (and the booking) goes to B, who has no bill.
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'start_session', 'payload', jsonb_build_object('id', sess, 'place_id', room, 'customer_id', a, 'bill_id', ba, 'mode_id', mode, 'kind', 'open', 'segment_id', gen_random_uuid())));
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'move_bill_to_customer', 'payload', jsonb_build_object('bill_id', ba, 'customer_id', b)));
  assert (select customer_id from bills where id = ba) = b, 'bill changed hands';
  assert (select booker_customer_id from room_sessions where id = sess) = b, 'booker follows the bill';
  assert (select session_id from bills where id = ba) = sess, 'bill stays in the room';

  -- C has a counter bill; moving C's bill to B merges it into B's room bill.
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'open_bill', 'payload', jsonb_build_object('id', bc, 'customer_id', c)));
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'move_bill_to_customer', 'payload', jsonb_build_object('bill_id', bc, 'customer_id', b)));
  assert not exists (select 1 from bills where id = bc), 'merged bill is gone';
  assert (select count(*) from bills where customer_id = b and status = 'open') = 1, 'one open bill for B';

  -- A (no longer the booker) opens a new bill; it merges into B's room bill.
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'open_bill', 'payload', jsonb_build_object('id', bb, 'customer_id', a)));
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'move_bill_to_customer', 'payload', jsonb_build_object('bill_id', bb, 'customer_id', b)));
  assert (select count(*) from bills where customer_id = b and status = 'open') = 1, 'non-booker merges fine';
  begin
    perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'move_bill_to_customer', 'payload', jsonb_build_object('bill_id', ba, 'customer_id', b)));
    ok := false;
  exception when others then ok := sqlerrm = 'same_customer'; end;
  assert ok, 'same customer refused';
  perform set_config('role', 'postgres', true);
  raise notice 'move bill to customer tests: all passed';
end $mv$;

-- Staff pay and shifts: owner only.
do $p$
declare uid uuid; n int; ok boolean;
begin
  select user_id into uid from staff_profiles where role = 'owner' and active limit 1;
  perform set_config('request.jwt.claims', json_build_object('sub', uid, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);
  insert into staff_pay (user_id, monthly_salary) values (uid, 6000);
  insert into staff_shifts (user_id, day, starts, ends, status) values (uid, '2026-11-29', '22:00', '06:00', 'absent');
  insert into staff_money (user_id, kind, amount, month) values (uid, 'advance', 500, '2026-11-01'), (uid, 'loan', 2000, '2026-11-01');
  begin
    insert into staff_money (user_id, kind, amount, month) values (uid, 'advance', 10, '2026-11-15');
    ok := false;
  exception when others then ok := true; end;
  assert ok, 'pay month must be the 1st';
  -- Someone signed in who is not an owner sees nothing and can't write.
  perform set_config('request.jwt.claims', json_build_object('sub', gen_random_uuid(), 'role', 'authenticated')::text, true);
  select count(*) into n from staff_money;
  assert n = 0, 'non-owner cannot read staff money';
  select count(*) into n from staff_shifts;
  assert n = 0, 'non-owner cannot read shifts';
  begin
    insert into staff_money (user_id, kind, amount, month) values (uid, 'bonus', 1, '2026-11-01');
    ok := false;
  exception when others then ok := true; end;
  assert ok, 'non-owner cannot write staff money';
  perform set_config('role', 'anon', true);
  perform set_config('request.jwt.claims', '{"role":"anon"}', true);
  begin
    perform 1 from staff_pay;
    ok := false;
  exception when others then ok := true; end;
  assert ok, 'anon cannot read staff pay';
  perform set_config('role', 'postgres', true);
  raise notice 'staff pay tests: all passed';
end $p$;

-- Custom prices, exclusive custom menus, stations choosing a menu.
do $cp$
declare uid uuid; pub uuid; reg numeric; menu uuid; smenu uuid; m jsonb; st jsonb; r jsonb; ord uuid := gen_random_uuid(); ord2 uuid := gen_random_uuid(); ord3 uuid := gen_random_uuid(); ttok text; ok boolean;
begin
  select user_id into uid from staff_profiles where role = 'owner' and active limit 1;
  perform set_config('request.jwt.claims', json_build_object('sub', uid, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);
  select id, price into pub, reg from menu_items where active and public and available and options = '[]'::jsonb and price > 5 order by sort limit 1;

  insert into custom_menus (name_ar, name_en) values ('خصم', 'Discount') returning id into menu;
  insert into custom_menu_items (menu_id, menu_item_id, price) values (menu, pub, 1);
  m := owner_add_member('menu', menu, '01077770001', 'Mona');
  assert exists (select 1 from jsonb_array_elements(owner_stations_menus()->'menus') x where x->>'id' = menu::text and (x->'prices'->>pub::text)::numeric = 1), 'owner sees the custom price';
  assert exists (select 1 from jsonb_array_elements(owner_stations_menus()->'menus') x, jsonb_array_elements(x->'members') y where y->>'code' = m->>'code'), 'owner sees the member code';

  r := customer_menus2('01077770001', m->>'code', null);
  assert (r->>'exclusive')::boolean, 'person with a custom menu sees only it';
  assert exists (select 1 from jsonb_array_elements(r->'items') x where x->>'id' = pub::text and (x->>'price')::numeric = 1 and (x->>'regular_price')::numeric = reg), 'custom price shown';
  r := customer_menus2('01077770009', '', null);
  assert not coalesce((r->>'exclusive')::boolean, false), 'stranger sees the regular menu';

  perform customer_place_order(ord, null, '01077770001', m->>'code', '', jsonb_build_array(jsonb_build_object('menu_item_id', pub, 'qty', 2)), '');
  assert (select unit_price from order_items where order_id = ord) = 1, 'member pays the custom price';
  perform customer_place_order(ord2, null, '01077770009', null, 'X', jsonb_build_array(jsonb_build_object('menu_item_id', pub, 'qty', 1)), '');
  assert (select unit_price from order_items where order_id = ord2) = reg, 'stranger pays the regular price';

  -- A place menu adds to the regular menu (not exclusive) and its price applies at that place.
  select qr_token into ttok from places where kind = 'table' and active limit 1;
  insert into custom_menu_targets (menu_id, kind) values (menu, 'all_tables');
  r := customer_menus2('', '', ttok);
  assert not (r->>'exclusive')::boolean and exists (select 1 from jsonb_array_elements(r->'items') x where x->>'id' = pub::text and (x->>'price')::numeric = 1), 'place menu price, not exclusive';
  delete from custom_menu_targets where menu_id = menu;

  -- Station picks a menu; members and the station account itself get its prices.
  insert into custom_menus (name_ar, name_en) values ('ستيشن', 'Desk menu') returning id into smenu;
  insert into custom_menu_items (menu_id, menu_item_id, price) values (smenu, pub, 2);
  st := owner_create_station('Desk', smenu);
  assert (st->>'menu_id')::uuid = smenu, 'station created with a menu';
  m := owner_add_member('station', (st->>'id')::uuid, '01077770002', '');
  r := customer_place_order2(ord3, null, '01077770002', m->>'code', '', jsonb_build_array(jsonb_build_object('menu_item_id', pub, 'qty', 1)), '', true);
  assert (select unit_price from order_items where order_id = ord3) = 2, 'station order at the station price';
  perform set_config('role', 'postgres', true);
  assert custom_price(pub, (st->>'account_customer_id')::uuid, null) = 2, 'counter orders on the station account get its price';
  perform set_config('role', 'authenticated', true);
  perform owner_set_station_menu((st->>'id')::uuid, null);
  r := customer_menus2('01077770002', m->>'code', null);
  assert not (r->>'exclusive')::boolean, 'station on the regular menu';

  perform set_config('role', 'anon', true);
  perform set_config('request.jwt.claims', '{"role":"anon"}', true);
  begin
    perform owner_set_station_menu((st->>'id')::uuid, smenu);
    ok := false;
  exception when others then ok := true; end;
  assert ok, 'anon cannot set a station menu';
  perform set_config('role', 'postgres', true);
  raise notice 'custom price tests: all passed';
end $cp$;


-- Station orders stop at the station's pay-later limit.
do $l$
declare uid uuid; pub uuid; reg numeric; st jsonb; m jsonb; ok boolean;
begin
  select user_id into uid from staff_profiles where role = 'owner' and active limit 1;
  perform set_config('request.jwt.claims', json_build_object('sub', uid, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);
  select id, price into pub, reg from menu_items where active and public and available and options = '[]'::jsonb and price > 5 order by sort limit 1;
  st := owner_create_station('Limit desk');
  m := owner_add_member('station', (st->>'id')::uuid, '01088880001', '');
  -- Limit 0: no cap on ordering.
  perform customer_place_order2(gen_random_uuid(), null, '01088880001', m->>'code', '', jsonb_build_array(jsonb_build_object('menu_item_id', pub, 'qty', 3)), '', true);
  perform owner_set_debt_limit((st->>'account_customer_id')::uuid, reg * 4);
  perform customer_place_order2(gen_random_uuid(), null, '01088880001', m->>'code', '', jsonb_build_array(jsonb_build_object('menu_item_id', pub, 'qty', 1)), '', true);
  begin
    perform customer_place_order2(gen_random_uuid(), null, '01088880001', m->>'code', '', jsonb_build_array(jsonb_build_object('menu_item_id', pub, 'qty', 1)), '', true);
    ok := false;
  exception when others then ok := sqlerrm = 'station_limit'; end;
  assert ok, 'station order over the limit is refused';
  perform set_config('role', 'postgres', true);
  raise notice 'station limit tests: all passed';
end $l$;

-- Vouchers, recipes, station statements, expenses.
do $v$
declare uid uuid; pub uuid; reg numeric; sub numeric; half numeric; ord uuid := gen_random_uuid(); bid uuid := gen_random_uuid(); r jsonb; ok boolean;
  ing uuid; st jsonb; m jsonb; ord2 uuid := gen_random_uuid(); ord3 uuid := gen_random_uuid();
begin
  select user_id into uid from staff_profiles where role = 'owner' and active limit 1;
  perform set_config('request.jwt.claims', json_build_object('sub', uid, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);
  select id, price into pub, reg from menu_items where active and public and available and options = '[]'::jsonb and price > 5 and not track_stock order by sort limit 1;

  -- Voucher: 50% once, applied at checkout by the server.
  insert into vouchers (code, kind, value, max_uses) values ('HALF-E2E', 'percent', 50, 1);
  assert (staff_check_voucher('half-e2e')->>'kind') = 'percent', 'voucher lookup ignores case';
  perform customer_place_order2(ord, null, '01099990001', (select code from customers where phone = '01099990001'), '', jsonb_build_array(jsonb_build_object('menu_item_id', pub, 'qty', 2)), '', false);
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'accept_order', 'payload', jsonb_build_object('order_id', ord, 'bill_id', bid)));
  select bill_id into bid from orders where id = ord;
  -- Earlier blocks may leave price rules in place; pay half of what the server says the bill is.
  perform set_config('role', 'postgres', true);
  sub := public.money(bill_items_total(bid) + (select room_fee_share from bills where id = bid));
  half := public.money(sub / 2);
  perform set_config('role', 'authenticated', true);
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'checkout', 'payload', jsonb_build_object(
    'bill_id', bid, 'voucher_code', 'HALF-E2E', 'pay_later', 0,
    'payments', jsonb_build_array(jsonb_build_object('id', gen_random_uuid(), 'method', 'cash', 'amount', sub - half)))));
  assert (select discount_amount from bills where id = bid) = half and (select status from bills where id = bid) = 'closed', 'voucher took half off';
  assert (select uses from vouchers where code = 'HALF-E2E') = 1 and exists (select 1 from voucher_uses where bill_id = bid), 'voucher use counted';
  begin
    perform staff_check_voucher('HALF-E2E');
    ok := false;
  exception when others then ok := sqlerrm = 'voucher_used_up'; end;
  assert ok, 'used-up voucher refused';

  -- Recipe: 4 g a cup, 10 g on hand. Two cups leave 2 g, so the item sells out; a restock brings it back.
  insert into ingredients (name, unit) values ('E2E beans', 'g') returning id into ing;
  perform staff_ingredient_adjust(ing, 'count', 10, '');
  insert into recipe_lines (menu_item_id, ingredient_id, qty) values (pub, ing, 4);
  assert (select available from menu_items where id = pub), 'enough beans: still on';
  perform customer_place_order2(ord2, null, '01099990002', (select code from customers where phone = '01099990002'), '', jsonb_build_array(jsonb_build_object('menu_item_id', pub, 'qty', 2)), '', false);
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'accept_order', 'payload', jsonb_build_object('order_id', ord2, 'bill_id', gen_random_uuid())));
  assert (select qty from ingredients where id = ing) = 2, 'sale took the recipe off';
  assert not (select available from menu_items where id = pub), 'item sold out when beans cannot cover one more';
  perform staff_ingredient_adjust(ing, 'restock', 10, '');
  assert (select available from menu_items where id = pub), 'restock brought it back';
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'cancel_order', 'payload', jsonb_build_object('order_id', ord2, 'reason', 'e2e')));
  assert (select qty from ingredients where id = ing) = 20, 'cancel gave the beans back';
  delete from recipe_lines where ingredient_id = ing;

  -- Station statement lists what members ordered this month.
  st := owner_create_station('Statement desk');
  m := owner_add_member('station', (st->>'id')::uuid, '01099990003', 'Mona');
  perform customer_place_order2(ord3, null, '01099990003', m->>'code', '', jsonb_build_array(jsonb_build_object('menu_item_id', pub, 'qty', 1)), '', true);
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'accept_order', 'payload', jsonb_build_object('order_id', ord3, 'bill_id', gen_random_uuid())));
  r := owner_station_statement((st->>'id')::uuid, current_date);
  assert jsonb_array_length(r->'lines') = 1, format('statement has the line: %s / order %s', r, (select to_jsonb(o) from orders o where id = ord3));
  assert r->'lines'->0->>'who' = (select coalesce(nullif(name, ''), phone) from customers where id = (m->>'customer_id')::uuid), format('statement names the member: %s', r->'lines');

  -- Expenses are owner-only.
  insert into expenses (business_day, category, amount) values (current_date, 'rent', 100);

  perform set_config('role', 'anon', true);
  perform set_config('request.jwt.claims', '{"role":"anon"}', true);
  begin
    perform owner_station_statement((st->>'id')::uuid, current_date);
    ok := false;
  exception when others then ok := true; end;
  assert ok, 'anon cannot read a statement';
  begin
    perform staff_check_voucher('HALF-E2E');
    ok := false;
  exception when others then ok := true; end;
  assert ok, 'anon cannot look up vouchers';
  assert (select count(*) from expenses) = 0, 'anon sees no expenses';
  perform set_config('role', 'postgres', true);
  raise notice 'voucher/recipe/statement tests: all passed';
end $v$;

-- Security fixes (Dec 6 audit): codes, ordering, backdating, stuck rooms, owner override, queued ops.
do $sec$
declare uid uuid; pub uuid; r jsonb; ok boolean; c1 text; c2 text; i int;
  rm1 uuid; rm2 uuid; mode uuid; a uuid := gen_random_uuid(); b uuid := gen_random_uuid(); s1 uuid := gen_random_uuid(); s2 uuid := gen_random_uuid();
  bill uuid := gen_random_uuid(); cc uuid := gen_random_uuid(); d date;
begin
  select user_id into uid from staff_profiles where role = 'owner' and active limit 1;
  perform set_config('request.jwt.claims', json_build_object('sub', uid, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);
  select id into pub from menu_items where active and public and available and options = '[]'::jsonb and not track_stock order by sort limit 1;

  -- New codes are 6 digits.
  perform set_config('role', 'postgres', true);
  assert gen_customer_code() ~ '^[1-9][0-9]{5}$', 'new codes have 6 digits';
  perform set_config('role', 'anon', true);

  -- First order from a new phone needs no code and hands one out; the next one needs it.
  r := customer_place_order2(gen_random_uuid(), null, '01044440001', null, '', jsonb_build_array(jsonb_build_object('menu_item_id', pub, 'qty', 1)), '', false);
  c1 := r->>'customer_code';
  assert c1 ~ '^[0-9]{6}$', format('new customer gets a code: %s', r);
  r := customer_place_order2(gen_random_uuid(), null, '01044440001', null, '', jsonb_build_array(jsonb_build_object('menu_item_id', pub, 'qty', 1)), '', false);
  assert r->>'error' = 'code_required', format('known phone alone cannot order: %s', r);
  r := customer_place_order2(gen_random_uuid(), null, '01044440001', c1, '', jsonb_build_array(jsonb_build_object('menu_item_id', pub, 'qty', 1)), '', false);
  assert r->>'order_id' is not null, format('phone and code order: %s', r);
  r := customer_place_order2(gen_random_uuid(), null, '', c1, '', jsonb_build_array(jsonb_build_object('menu_item_id', pub, 'qty', 1)), '', false);
  assert r->>'error' = 'customer_not_found', 'code without its phone is refused';

  -- Wrong codes are counted, on ordering and on cancel booking alike, and stop after 8.
  r := customer_place_order2(gen_random_uuid(), null, '01044440001', '111111', '', jsonb_build_array(jsonb_build_object('menu_item_id', pub, 'qty', 1)), '', false);
  assert r->>'error' = 'customer_not_found', 'wrong code refused';
  r := customer_cancel_booking('01044440001', '222222', gen_random_uuid());
  assert r->>'error' = 'customer_not_found', 'cancel booking checks the code';
  for i in 1..6 loop perform customer_cancel_booking('01044440001', '33333' || i, gen_random_uuid()); end loop;
  r := customer_cancel_booking('01044440001', c1, gen_random_uuid());
  assert r->>'error' = 'too_many_attempts', format('8 wrong codes lock the phone, even with the right one: %s', r);
  r := customer_place_order2(gen_random_uuid(), null, '01044440001', c1, '', jsonb_build_array(jsonb_build_object('menu_item_id', pub, 'qty', 1)), '', false);
  assert r->>'error' = 'too_many_attempts', 'locked for ordering too';

  -- The old counter entry points are closed to the apps.
  assert not has_function_privilege('authenticated', 'public.staff_op8(jsonb)', 'execute'), 'staff_op8 locked';
  assert not has_function_privilege('anon', 'public.staff_op5(jsonb)', 'execute'), 'staff_op5 locked';
  assert not has_function_privilege('anon', 'public.staff_op10(jsonb)', 'execute'), 'anon cannot use staff_op10';
  assert has_function_privilege('authenticated', 'public.staff_op10(jsonb)', 'execute'), 'staff use staff_op10';

  perform set_config('role', 'authenticated', true);

  -- Queued by someone else, or too old: refused.
  begin
    perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'set_item_available', 'by', gen_random_uuid(), 'payload', jsonb_build_object('menu_item_id', pub, 'available', true)));
    ok := false;
  exception when others then ok := sqlerrm = 'op_other_user'; end;
  assert ok, 'another user''s queued op is refused';
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'set_item_available', 'by', uid, 'payload', jsonb_build_object('menu_item_id', pub, 'available', true)));
  -- Over 12 hours old: applied now (never dated back), not refused. See the money tests.
  r := staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'set_item_available', 'at', now() - interval '13 hours', 'payload', jsonb_build_object('menu_item_id', pub, 'available', true)));
  assert (r->>'ok')::boolean, 'op over 12 hours old is applied now';

  -- Owner override: wrong passwords are counted and stop after 8.
  for i in 1..8 loop
    r := staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'set_item_available', 'override', jsonb_build_object('phone', '01000000001', 'password', 'wrong' || i), 'payload', jsonb_build_object('menu_item_id', pub, 'available', true)));
    assert r->>'error' = 'bad_owner_credentials', format('wrong owner password refused: %s', r);
  end loop;
  r := staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'set_item_available', 'override', jsonb_build_object('phone', '01000000001', 'password', 'e2e-pass-123'), 'payload', jsonb_build_object('menu_item_id', pub, 'available', true)));
  assert r->>'error' = 'too_many_attempts', format('override locked after 8 wrong tries: %s', r);

  -- A running room's booker can't be started in, or added to, another room.
  select id into rm1 from places p where kind = 'room' and active and not exists (select 1 from room_sessions s where s.place_id = p.id and s.status = 'active') order by sort limit 1;
  select id into rm2 from places p where kind = 'room' and active and id <> rm1 and not exists (select 1 from room_sessions s where s.place_id = p.id and s.status = 'active') order by sort limit 1;
  select id into mode from room_modes where active and place_scope in ('all', 'room') order by sort limit 1;
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'ensure_customer', 'payload', jsonb_build_object('id', a, 'phone', '01044440002')));
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'ensure_customer', 'payload', jsonb_build_object('id', b, 'phone', '01044440003')));
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'start_session', 'at', now() - interval '1 hour', 'payload', jsonb_build_object('id', s1, 'place_id', rm1, 'customer_id', a, 'bill_id', gen_random_uuid(), 'mode_id', mode, 'kind', 'open', 'segment_id', gen_random_uuid())));
  if rm2 is not null then
    begin
      perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'start_session', 'payload', jsonb_build_object('id', gen_random_uuid(), 'place_id', rm2, 'customer_id', a, 'bill_id', gen_random_uuid(), 'mode_id', mode, 'kind', 'open', 'segment_id', gen_random_uuid())));
      ok := false;
    exception when others then ok := sqlerrm = 'customer_in_other_room'; end;
    assert ok, 'booker cannot start a second room';
    perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'start_session', 'payload', jsonb_build_object('id', s2, 'place_id', rm2, 'customer_id', b, 'bill_id', gen_random_uuid(), 'mode_id', mode, 'kind', 'open', 'segment_id', gen_random_uuid())));
    begin
      perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'add_member', 'payload', jsonb_build_object('session_id', s2, 'customer_id', a, 'bill_id', gen_random_uuid())));
      ok := false;
    exception when others then ok := sqlerrm = 'customer_in_other_room'; end;
    assert ok, 'booker cannot be added to another room';
  end if;

  -- Ending a room 30 minutes in the past still works but is logged for the owner.
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'end_session', 'at', now() - interval '30 minutes', 'payload', jsonb_build_object('session_id', s1, 'billed_minutes', 30, 'room_fee', 0, 'split_mode', 'booker',
    'shares', jsonb_build_array(jsonb_build_object('bill_id', (select id from bills where session_id = s1 and status = 'open'), 'amount', 0)))));
  perform set_config('role', 'postgres', true);
  assert exists (select 1 from audit_log where action = 'late_op' and details->>'type' = 'end_session'), 'late room end logged';

  -- Cash dated into an earlier day that is already closed lands in today instead.
  d := business_day(now() - interval '11 hours');
  if d <> business_day(now()) then
    insert into cash_days (business_day, opening_float, opened_at, opened_by, closed_at, closed_by)
    values (d, 0, now() - interval '20 hours', uid, now() - interval '1 hour', uid)
    on conflict (business_day) do update set closed_at = coalesce(cash_days.closed_at, now());
    perform set_config('role', 'authenticated', true);
    perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'ensure_customer', 'payload', jsonb_build_object('id', cc, 'phone', '01044440004')));
    perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'open_bill', 'payload', jsonb_build_object('id', bill, 'customer_id', cc)));
    perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'checkout', 'at', now() - interval '11 hours', 'payload', jsonb_build_object('bill_id', bill, 'pay_later', 0, 'payments', '[]'::jsonb)));
    perform set_config('role', 'postgres', true);
    assert (select business_day from bills where id = bill) = business_day(now()), 'closed day stays closed';
  end if;

  raise notice 'security tests: all passed';
end $sec$;

-- The two gaps left: bookings and event sign-ups need the code for a known phone; codes are 6 digits only.
do $gaps$
declare r jsonb; ok boolean; c1 text; room uuid; mode uuid; ev uuid := gen_random_uuid(); i int;
begin
  perform set_config('role', 'postgres', true);
  select id into room from places where kind = 'room' and active order by sort limit 1;
  select id into mode from room_modes where active and not staff_only and place_scope <> 'area' order by sort limit 1;
  insert into events (id, title_ar, title_en, starts_at, capacity) values (ev, 'فجوة', 'Gaps', now() + interval '1 day', 10);
  assert not exists (select 1 from customers where code !~ '^[0-9]{6}$'), 'no short codes left';
  ok := false;
  begin
    update customers set code = '1234' where id = (select id from customers limit 1);
  exception when check_violation then ok := true; end;
  assert ok, 'a 4-digit code can no longer be stored';
  perform set_config('role', 'anon', true);

  -- New phone books with no code and gets one; then that phone needs it.
  r := customer_book3('01033330001', null, 'New', room, mode, now() + interval '10 days', 60, false, null, '');
  c1 := r->>'customer_code';
  assert r->>'booking_id' is not null and c1 ~ '^[0-9]{6}$', format('new phone books and gets a code: %s', r);
  r := customer_book3('01033330001', null, 'Stranger', room, mode, now() + interval '11 days', 60, false, null, '');
  assert r->>'error' = 'code_required', format('known phone alone cannot book: %s', r);
  r := customer_book2('01033330001', 'Old app', room, mode, now() + interval '11 days', 60, false, null, '');
  assert r->>'error' = 'code_required', format('old booking call also asks for the code: %s', r);
  r := customer_book3('01033330001', '999999', 'Stranger', room, mode, now() + interval '11 days', 60, false, null, '');
  assert r->>'error' = 'customer_not_found', 'wrong code cannot book';
  r := customer_book3('01033330001', c1, '', room, mode, now() + interval '11 days', 60, false, null, '');
  assert r->>'booking_id' is not null, format('phone and code book: %s', r);
  r := customer_book2('01033330002', 'Old app new phone', room, mode, now() + interval '12 days', 60, false, null, '');
  assert r->>'booking_id' is not null, 'old booking call still works for a new phone';

  -- Event sign-ups: same rule.
  r := customer_event_signup2(ev, '01033330001', null, 'Stranger', 1, '', false);
  assert r->>'error' = 'code_required', format('known phone alone cannot sign up: %s', r);
  r := customer_event_signup(ev, '01033330001', 'Old app', 1, '', false);
  assert r->>'error' = 'code_required', 'old sign-up call also asks for the code';
  r := customer_event_signup2(ev, '01033330001', c1, 'Guest', 2, '', false);
  assert (r->>'ok')::boolean, format('phone and code sign up: %s', r);
  r := customer_event_signup2(ev, '01033330003', null, 'Brand new', 1, '', false);
  assert r->>'customer_code' ~ '^[0-9]{6}$', 'new phone signs up and gets a code';

  -- Wrong codes on cancel-my-seat are counted and stop after 8 (one wrong booking try above, seven here).
  for i in 1..7 loop
    r := customer_event_cancel(ev, '01033330001', '000000');
    assert r->>'error' = 'customer_not_found', format('wrong code refused: %s', r);
  end loop;
  r := customer_event_cancel(ev, '01033330001', c1);
  assert r->>'error' = 'too_many_attempts', format('cancel locks after 8 wrong codes: %s', r);
  r := customer_book3('01033330001', c1, '', room, mode, now() + interval '13 days', 60, false, null, '');
  assert r->>'error' = 'too_many_attempts', 'and booking is locked for that phone too';

  perform set_config('role', 'postgres', true);
  raise notice 'code gap tests: all passed';
end $gaps$;

-- Deleting menu items: unused ones go for good, sold ones are archived so old bills keep them.
do $del$
declare uid uuid; cat uuid; a uuid; b uuid; cust uuid := gen_random_uuid(); plan uuid := gen_random_uuid(); bill uuid; menu uuid; r jsonb; ok boolean;
begin
  select user_id into uid from staff_profiles where role = 'owner' and active limit 1;
  perform set_config('request.jwt.claims', json_build_object('sub', uid, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);
  select id into cat from menu_categories where active order by sort limit 1;
  insert into menu_items (category_id, name_ar, name_en, price) values (cat, 'تجربة', 'Never sold', 10) returning id into a;
  insert into menu_items (category_id, name_ar, name_en, price) values (cat, 'مباع', 'Sold once', 20) returning id into b;
  insert into custom_menus (name_ar, name_en) values ('قائمة', 'Delete test menu') returning id into menu;
  insert into custom_menu_items (menu_id, menu_item_id) values (menu, a), (menu, b);

  -- Never sold: removed for good, with its custom-menu link.
  r := delete_menu_item(a);
  assert r->>'mode' = 'deleted', format('unused item is deleted: %s', r);
  assert not exists (select 1 from menu_items where id = a), 'unused item row is gone';
  assert not exists (select 1 from custom_menu_items where menu_item_id = a), 'its custom-menu link is gone';
  r := delete_menu_item(a);
  assert r->>'error' = 'not_found', 'deleting twice says not found';

  -- Sold on a bill: archived, the bill line keeps pointing at it.
  insert into bundle_plans (id, name_ar, name_en, hours, price, valid_days) values (plan, 'باقة', 'Delete test pack', 1, 1, 30);
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'ensure_customer', 'payload', jsonb_build_object('id', cust, 'phone', '01044440001')));
  r := staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'sell_bundle', 'payload', jsonb_build_object('id', gen_random_uuid(), 'plan_id', plan, 'customer_id', cust, 'bill_id', gen_random_uuid(), 'order_id', gen_random_uuid(), 'item_id', gen_random_uuid())));
  bill := (r->>'bill_id')::uuid;
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'staff_order', 'payload', jsonb_build_object('bill_id', bill, 'order_id', gen_random_uuid(), 'items', jsonb_build_array(jsonb_build_object('id', gen_random_uuid(), 'menu_item_id', b, 'qty', 1, 'options', '[]'::jsonb)))));
  r := delete_menu_item(b);
  assert r->>'mode' = 'archived', format('sold item is archived: %s', r);
  assert (select archived_at is not null and not active and not available and not track_stock from menu_items where id = b), 'archived item is hidden and not counted';
  assert exists (select 1 from order_items where menu_item_id = b), 'old bill line still has the item';
  assert not exists (select 1 from custom_menu_items where menu_item_id = b), 'archived item leaves custom menus';
  r := delete_menu_item(b);
  assert r->>'error' = 'not_found', 'an archived item cannot be deleted again';
  begin
    update menu_items set active = true where id = b;
    ok := false;
  exception when check_violation then ok := true; end;
  assert ok, 'an archived item cannot be shown again';
  begin
    perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'staff_order', 'payload', jsonb_build_object('bill_id', bill, 'order_id', gen_random_uuid(), 'items', jsonb_build_array(jsonb_build_object('id', gen_random_uuid(), 'menu_item_id', b, 'qty', 1, 'options', '[]'::jsonb)))));
    ok := false;
  exception when others then ok := true; end;
  assert ok, 'an archived item cannot be ordered';

  -- Stock-counted only, never sold: also archived, so the stock log keeps it.
  insert into menu_items (category_id, name_ar, name_en, price) values (cat, 'مخزن', 'Counted only', 5) returning id into a;
  update menu_items set track_stock = true where id = a;
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'stock_adjust', 'payload', jsonb_build_object('menu_item_id', a, 'reason', 'restock', 'qty', 3)));
  r := delete_menu_item(a);
  assert r->>'mode' = 'archived', format('stock-logged item is archived: %s', r);

  -- Only the owner.
  perform set_config('request.jwt.claims', json_build_object('sub', gen_random_uuid(), 'role', 'authenticated')::text, true);
  begin
    perform delete_menu_item(b);
    ok := false;
  exception when others then ok := sqlerrm = 'not_owner'; end;
  assert ok, 'non-owner cannot delete';
  perform set_config('role', 'postgres', true);
  assert not has_function_privilege('anon', 'public.delete_menu_item(uuid)', 'execute'), 'anon cannot delete items';
  raise notice 'menu delete tests: all passed';
end $del$;

-- Staff order pad: a bill's customer gets their own custom menu and prices, counter takeaway included.
do $pad$
declare uid uuid; pub uuid; other uuid; reg numeric; menu uuid; pmenu uuid; m jsonb; mona uuid; walkin uuid := gen_random_uuid(); bill uuid := gen_random_uuid();
  ord uuid := gen_random_uuid(); r jsonb; tbl uuid; st jsonb; ok boolean;
begin
  select user_id into uid from staff_profiles where role = 'owner' and active limit 1;
  perform set_config('request.jwt.claims', json_build_object('sub', uid, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);
  select id, price into pub, reg from menu_items where active and public and available and options = '[]'::jsonb and price > 5 order by sort limit 1;
  select id into other from menu_items where active and public and available and options = '[]'::jsonb and id <> pub order by sort limit 1;

  insert into custom_menus (name_ar, name_en) values ('خاص', 'Pad test menu') returning id into menu;
  insert into custom_menu_items (menu_id, menu_item_id, price) values (menu, pub, 3);
  m := owner_add_member('menu', menu, '01066660001', 'Pad');
  select id into mona from customers where phone = '01066660001';

  -- Assigned customer: only their menu, at their price, at the counter (no place).
  r := staff_menus_for(mona, null);
  assert (r->>'exclusive')::boolean, format('assigned customer gets their own menu: %s', r);
  assert jsonb_array_length(r->'items') = 1 and r->'items'->0->>'id' = pub::text and (r->'items'->0->>'price')::numeric = 3, format('only their item at their price: %s', r);

  -- Plain customer: regular menu.
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'ensure_customer', 'payload', jsonb_build_object('id', walkin, 'phone', '01066660009')));
  r := staff_menus_for(walkin, null);
  assert not (r->>'exclusive')::boolean and jsonb_array_length(r->'items') = 0, format('plain customer gets the regular menu: %s', r);

  -- Counter takeaway bill: the staff order charges the custom price, other items the regular one.
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'open_bill', 'payload', jsonb_build_object('id', bill, 'customer_id', mona)));
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'staff_order', 'payload', jsonb_build_object('bill_id', bill, 'order_id', ord,
    'items', jsonb_build_array(jsonb_build_object('id', gen_random_uuid(), 'menu_item_id', pub, 'qty', 2, 'options', '[]'::jsonb, 'unit_price', 999),
                               jsonb_build_object('id', gen_random_uuid(), 'menu_item_id', other, 'qty', 1, 'options', '[]'::jsonb, 'unit_price', 0)))));
  assert (select unit_price from order_items where order_id = ord and menu_item_id = pub) = 3, 'counter order pays the custom price, not what the device sent';
  assert (select unit_price from order_items where order_id = ord and menu_item_id = other) = (select price from menu_items where id = other), 'item off their menu at the regular price';

  -- A table menu adds to the regular menu there, with its price.
  select id into tbl from places where kind = 'table' and active limit 1;
  insert into custom_menus (name_ar, name_en) values ('ترابيزة', 'Pad table menu') returning id into pmenu;
  insert into custom_menu_items (menu_id, menu_item_id, price) values (pmenu, other, 1);
  insert into custom_menu_targets (menu_id, kind, ref_id) values (pmenu, 'place', tbl);
  r := staff_menus_for(walkin, tbl);
  assert not (r->>'exclusive')::boolean and exists (select 1 from jsonb_array_elements(r->'items') x where x->>'id' = other::text and (x->>'price')::numeric = 1), format('table menu adds its price: %s', r);
  r := staff_menus_for(walkin, null);
  assert jsonb_array_length(r->'items') = 0, 'table menu stays at the table';

  -- Station member and the station account itself get the station menu at the counter.
  st := owner_create_station('Pad desk', menu);
  r := staff_menus_for((st->>'account_customer_id')::uuid, null);
  assert (r->>'exclusive')::boolean and (r->'items'->0->>'price')::numeric = 3, format('station account gets the station menu: %s', r);

  -- Staff only.
  perform set_config('request.jwt.claims', json_build_object('sub', gen_random_uuid(), 'role', 'authenticated')::text, true);
  begin
    perform staff_menus_for(mona, null);
    ok := false;
  exception when others then ok := sqlerrm = 'not_staff'; end;
  assert ok, 'non-staff cannot read a customer menu';
  perform set_config('role', 'postgres', true);
  assert not has_function_privilege('anon', 'public.staff_menus_for(uuid, uuid)', 'execute'), 'anon cannot read a customer menu';
  raise notice 'order pad menu tests: all passed';
end $pad$;

-- Money fixes: a reopened bill keeps what was paid; a day closed early ends at its close; old offline work is applied now.
do $money$
declare uid uuid; item uuid; v_price numeric; cust uuid := gen_random_uuid(); bill uuid := gen_random_uuid(); oi uuid := gen_random_uuid();
  oi2 uuid := gen_random_uuid(); r jsonb; d date; co uuid := gen_random_uuid(); co2 uuid := gen_random_uuid(); ok boolean;
begin
  select user_id into uid from staff_profiles where role = 'owner' and active limit 1;
  perform set_config('request.jwt.claims', json_build_object('sub', uid, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);
  select m.id, m.price into item, v_price from menu_items m where m.active and m.public and m.available and m.options = '[]'::jsonb and m.price > 5
    and not exists (select 1 from custom_menu_items ci where ci.menu_item_id = m.id) order by m.sort limit 1;

  -- 1. Pay, reopen, add one more: only the new item is due, the first payment stays where it was.
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'ensure_customer', 'payload', jsonb_build_object('id', cust, 'phone', '01077770001')));
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'open_bill', 'payload', jsonb_build_object('id', bill, 'customer_id', cust)));
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'staff_order', 'payload', jsonb_build_object('bill_id', bill, 'order_id', gen_random_uuid(),
    'items', jsonb_build_array(jsonb_build_object('id', oi, 'menu_item_id', item, 'qty', 1, 'options', '[]'::jsonb)))));
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'checkout', 'payload', jsonb_build_object('bill_id', bill,
    'payments', jsonb_build_array(jsonb_build_object('id', gen_random_uuid(), 'method', 'cash', 'amount', v_price)), 'pay_later', 0)));
  perform owner_reopen_bill(bill, 'forgot an item');
  assert (select sum(amount) from payments where bill_id = bill and voided_at is null) = v_price, 'reopen keeps the payment';
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'staff_order', 'payload', jsonb_build_object('bill_id', bill, 'order_id', gen_random_uuid(),
    'items', jsonb_build_array(jsonb_build_object('id', oi2, 'menu_item_id', item, 'qty', 1, 'options', '[]'::jsonb)))));
  begin
    perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'checkout', 'payload', jsonb_build_object('bill_id', bill,
      'payments', jsonb_build_array(jsonb_build_object('id', gen_random_uuid(), 'method', 'cash', 'amount', v_price * 2)), 'pay_later', 0)));
    ok := false;
  exception when others then ok := sqlerrm like 'payment_mismatch%'; end;
  assert ok, 'the full amount again is refused: it was paid already';
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'checkout', 'payload', jsonb_build_object('bill_id', bill,
    'payments', jsonb_build_array(jsonb_build_object('id', gen_random_uuid(), 'method', 'cash', 'amount', v_price)), 'pay_later', 0)));
  assert (select status from bills where id = bill) = 'closed' and (select total from bills where id = bill) = v_price * 2, 'closed again at the new total';
  assert (select total from bills where id = bill) = (select sum(amount) from payments where bill_id = bill and voided_at is null), 'nothing owed';

  -- Reopen, remove an item: the excess goes back from the drawer.
  perform owner_reopen_bill(bill, 'item never came');
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'edit_item', 'payload', jsonb_build_object('item_id', oi2, 'qty', 0, 'reason', 'never came')));
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'checkout', 'payload', jsonb_build_object('bill_id', bill, 'payments', '[]'::jsonb, 'pay_later', 0)));
  assert (select status from bills where id = bill) = 'closed', 'closed with a refund';
  assert exists (select 1 from cash_outs where reason like 'Refund%' and amount = v_price), 'refund logged as a cash out';

  -- 2. Close today's cash early: later cash belongs to the next day, and that day can be started.
  perform set_config('role', 'postgres', true);
  d := public.business_day(now());
  delete from cash_outs where business_day >= d; update payments set business_day = d - 7 where business_day >= d; delete from cash_days where business_day >= d;
  perform set_config('role', 'authenticated', true);
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'open_day', 'at', now() - interval '2 minutes', 'payload', jsonb_build_object('opening_float', 100)));
  -- (one transaction here, so now() never moves: the close is dated a minute back)
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'close_day', 'at', now() - interval '1 minute', 'payload', jsonb_build_object('business_day', d, 'counted', 100)));
  perform set_config('role', 'postgres', true);
  assert public.business_day(now()) = d + 1, 'after an early close, now is the next business day';
  -- (90 seconds back is between the open and the close; an hour back could cross the 5 AM rollover)
  assert public.business_day(now() - interval '90 seconds') = d, 'before the close it is still the closed day';
  perform set_config('role', 'authenticated', true);
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'cash_out', 'payload', jsonb_build_object('id', co, 'amount', 5, 'reason', 'ice')));
  assert (select business_day from cash_outs where id = co) = d + 1, 'cash after the close lands in the next day';
  assert (select expected_cash from cash_days where business_day = d) = 100, format('the closed day keeps its count: %s', (select expected_cash from cash_days where business_day = d));
  r := staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'open_day', 'payload', jsonb_build_object('opening_float', 100)));
  assert (r->>'business_day')::date = d + 1 and exists (select 1 from cash_days where business_day = d + 1 and closed_at is null), 'the next day starts';

  -- 4. Queued offline 13 hours ago: applied now, not thrown away.
  r := staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'cash_out', 'at', now() - interval '13 hours', 'payload', jsonb_build_object('id', co2, 'amount', 7, 'reason', 'old')));
  assert (select created_at from cash_outs where id = co2) > now() - interval '1 minute', 'old offline work is applied now';
  perform set_config('role', 'postgres', true);
  assert exists (select 1 from audit_log where action = 'late_op' and details->>'type' = 'cash_out' and (details->>'applied_now')::boolean), 'and logged as late';
  raise notice 'money tests: all passed';
end $money$;

-- Rooms and bookings: no booking over a running room; a booking starts a room only while it waits.
do $rooms$
declare uid uuid; room uuid; mode uuid; c1 uuid := gen_random_uuid(); c2 uuid := gen_random_uuid(); s1 uuid := gen_random_uuid(); s2 uuid := gen_random_uuid();
  k1 uuid := gen_random_uuid(); k2 uuid := gen_random_uuid(); k3 uuid := gen_random_uuid(); ok boolean; walk uuid := gen_random_uuid();
begin
  select user_id into uid from staff_profiles where role = 'owner' and active limit 1;
  perform set_config('request.jwt.claims', json_build_object('sub', uid, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);
  select id into room from places p where kind = 'room' and active and not exists (select 1 from room_sessions s where s.place_id = p.id and s.status = 'active')
    and not exists (select 1 from bookings b where b.place_id = p.id and b.status in ('confirmed', 'started')) order by sort limit 1;
  select id into mode from room_modes where active and place_scope <> 'area' order by sort limit 1;
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'ensure_customer', 'payload', jsonb_build_object('id', c1, 'phone', '01078880001')));
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'ensure_customer', 'payload', jsonb_build_object('id', c2, 'phone', '01078880002')));

  -- Walk-in fixed session until +2h: no booking at +1h, fine at +3h.
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'start_session', 'payload', jsonb_build_object('id', s1, 'place_id', room, 'customer_id', c1,
    'bill_id', gen_random_uuid(), 'mode_id', mode, 'kind', 'fixed', 'planned_end', now() + interval '2 hours', 'segment_id', gen_random_uuid())));
  begin
    perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'booking_create', 'payload', jsonb_build_object('id', k1, 'customer_id', c2, 'place_id', room,
      'mode_id', mode, 'starts_at', now() + interval '1 hour', 'duration_minutes', 60)));
    ok := false;
  exception when others then ok := sqlerrm = 'slot_taken'; end;
  assert ok, 'no booking over a running walk-in room';
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'booking_create', 'payload', jsonb_build_object('id', k2, 'customer_id', c2, 'place_id', room,
    'mode_id', mode, 'starts_at', now() + interval '3 hours', 'duration_minutes', 60)));
  assert (select status from bookings where id = k2) = 'confirmed', 'after the planned end is free';

  -- A cancelled booking can't start the room.
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'end_session', 'payload', jsonb_build_object('session_id', s1, 'billed_minutes', 60, 'room_fee', 0,
    'split_mode', 'booker', 'shares', '[]'::jsonb)));
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'booking_decide', 'payload', jsonb_build_object('booking_id', k2, 'status', 'cancelled')));
  begin
    perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'start_session', 'payload', jsonb_build_object('id', gen_random_uuid(), 'place_id', room, 'customer_id', c2,
      'bill_id', gen_random_uuid(), 'mode_id', mode, 'kind', 'open', 'segment_id', gen_random_uuid(), 'booking_id', k2)));
    ok := false;
  exception when others then ok := sqlerrm = 'booking_not_startable'; end;
  assert ok, 'a cancelled booking cannot start the room';

  -- A started booking still holds its slot while the room runs.
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'booking_create', 'payload', jsonb_build_object('id', k3, 'customer_id', c2, 'place_id', room,
    'mode_id', mode, 'starts_at', now(), 'duration_minutes', 120)));
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'start_session', 'payload', jsonb_build_object('id', s2, 'place_id', room, 'customer_id', c2,
    'bill_id', gen_random_uuid(), 'mode_id', mode, 'kind', 'open', 'segment_id', gen_random_uuid(), 'booking_id', k3)));
  assert (select status from bookings where id = k3) = 'started', 'booking started';
  perform set_config('role', 'postgres', true);
  assert public.booking_overlaps(room, now() + interval '90 minutes', 60, null), 'started booking still holds its slot';
  assert not public.booking_overlaps(room, now() + interval '3 hours', 60, null), 'after it, free (open room only blocks the next hour)';
  raise notice 'room and booking tests: all passed';
end $rooms$;

-- Orders: one bill when two counters open it offline; prices follow a moved bill; sold-out orders and QR after checkout.
do $orders$
declare uid uuid; item uuid; v_price numeric; menu uuid; m jsonb; mona uuid; c1 uuid := gen_random_uuid(); b1 uuid := gen_random_uuid(); b2 uuid := gen_random_uuid();
  o1 uuid := gen_random_uuid(); oq uuid := gen_random_uuid(); r jsonb; ok boolean; tbl uuid; tok text; code text; c2 uuid := gen_random_uuid(); bt uuid := gen_random_uuid();
begin
  select user_id into uid from staff_profiles where role = 'owner' and active limit 1;
  perform set_config('request.jwt.claims', json_build_object('sub', uid, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);
  select mi.id, mi.price into item, v_price from menu_items mi where mi.active and mi.public and mi.available and mi.options = '[]'::jsonb and mi.price > 5
    and not exists (select 1 from custom_menu_items ci where ci.menu_item_id = mi.id) order by mi.sort limit 1;

  -- 10. Second counter's offline bill joins the first; its order lands on the real bill.
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'ensure_customer', 'payload', jsonb_build_object('id', c1, 'phone', '01079990001')));
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'open_bill', 'payload', jsonb_build_object('id', b1, 'customer_id', c1)));
  r := staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'open_bill', 'payload', jsonb_build_object('id', b2, 'customer_id', c1)));
  assert (r->>'merged')::boolean and (r->>'bill_id')::uuid = b1, format('second bill joins the first: %s', r);
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'staff_order', 'payload', jsonb_build_object('bill_id', b2, 'order_id', o1,
    'items', jsonb_build_array(jsonb_build_object('id', gen_random_uuid(), 'menu_item_id', item, 'qty', 1, 'options', '[]'::jsonb)))));
  assert (select bill_id from orders where id = o1) = b1, 'order on the second device''s bill lands on the real one';

  -- 7. Move that bill to a customer with a custom price: the item follows their price.
  insert into custom_menus (name_ar, name_en) values ('خاص', 'Move test menu') returning id into menu;
  insert into custom_menu_items (menu_id, menu_item_id, price) values (menu, item, 2);
  m := owner_add_member('menu', menu, '01079990002', 'Mover');
  select id into mona from customers where phone = '01079990002';
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'move_bill_to_customer', 'payload', jsonb_build_object('bill_id', b1, 'customer_id', mona)));
  assert (select unit_price from order_items where order_id = o1) = 2, 'moved bill takes the new customer''s price';
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'move_bill_to_customer', 'payload', jsonb_build_object('bill_id', b1, 'customer_id', c1)));
  assert (select unit_price from order_items where order_id = o1) = v_price, 'and back to the regular price';

  -- 12. A customer order with a sold-out item is not accepted.
  perform set_config('role', 'postgres', true);
  insert into orders (id, customer_id, source, status, note) values (oq, c1, 'menu', 'new', '');
  insert into order_items (id, order_id, menu_item_id, name_ar, name_en, unit_price, qty) values (gen_random_uuid(), oq, item, 'x', 'x', v_price, 1);
  update menu_items set available = false where id = item;
  perform set_config('role', 'authenticated', true);
  begin
    perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'accept_order', 'payload', jsonb_build_object('order_id', oq)));
    ok := false;
  exception when others then ok := sqlerrm = 'order_item_sold_out'; end;
  assert ok, 'sold-out order not accepted';
  perform set_config('role', 'postgres', true);
  update menu_items set available = true where id = item;
  perform set_config('role', 'authenticated', true);

  -- 8. Checked out at a table a moment ago: no new bill from its QR code.
  select id, qr_token into tbl, tok from places where kind = 'table' and active limit 1;
  r := staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'ensure_customer', 'payload', jsonb_build_object('id', c2, 'phone', '01079990003')));
  code := r->>'code';
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'open_bill', 'payload', jsonb_build_object('id', bt, 'customer_id', c2, 'place_id', tbl)));
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'checkout', 'payload', jsonb_build_object('bill_id', bt, 'payments', '[]'::jsonb, 'pay_later', 0)));
  perform set_config('role', 'anon', true);
  perform set_config('request.jwt.claims', '{"role":"anon"}', true);
  begin
    perform customer_place_order2(gen_random_uuid(), tok, '01079990003', code, '', jsonb_build_array(jsonb_build_object('menu_item_id', item, 'qty', 1)), '', false);
    ok := false;
  exception when others then ok := sqlerrm = 'checked_out'; end;
  assert ok, 'no new QR order right after checking out there';
  perform set_config('role', 'postgres', true);
  raise notice 'order tests: all passed';
end $orders$;

-- Offline menu book: every custom-menu customer and place, same prices as the order pad gets online.
do $book$
declare uid uuid; item uuid; menu uuid; pmenu uuid; m jsonb; mona uuid; tbl uuid; b jsonb; ok boolean;
begin
  select user_id into uid from staff_profiles where role = 'owner' and active limit 1;
  perform set_config('request.jwt.claims', json_build_object('sub', uid, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);
  select mi.id into item from menu_items mi where mi.active and mi.public and mi.available and mi.options = '[]'::jsonb and mi.price > 5
    and not exists (select 1 from custom_menu_items ci where ci.menu_item_id = mi.id) order by mi.sort limit 1;
  insert into custom_menus (name_ar, name_en) values ('كتاب', 'Book test menu') returning id into menu;
  insert into custom_menu_items (menu_id, menu_item_id, price) values (menu, item, 4);
  m := owner_add_member('menu', menu, '01070000001', 'Booky');
  select id into mona from customers where phone = '01070000001';
  select id into tbl from places where kind = 'table' and active order by sort desc limit 1;
  insert into custom_menus (name_ar, name_en) values ('كتاب ترابيزة', 'Book table menu') returning id into pmenu;
  insert into custom_menu_items (menu_id, menu_item_id, price) values (pmenu, item, 3);
  insert into custom_menu_targets (menu_id, kind, ref_id) values (pmenu, 'place', tbl);

  b := staff_menu_book();
  assert b->'customers'->(mona::text) = staff_menus_for(mona, null), format('customer entry matches the order pad: %s', b->'customers'->(mona::text));
  assert ((b->'customers'->(mona::text))->>'exclusive')::boolean, 'assigned customer is exclusive';
  assert b->'places'->(tbl::text) = staff_menus_for(null, tbl), format('place entry matches the order pad: %s', b->'places'->(tbl::text));
  assert exists (select 1 from jsonb_array_elements(staff_menus_for(mona, tbl)->'items') x where x->>'id' = item::text and (x->>'price')::numeric = 3),
    'at the table the lower price wins, as the book combines it';

  perform set_config('request.jwt.claims', json_build_object('sub', gen_random_uuid(), 'role', 'authenticated')::text, true);
  begin
    perform staff_menu_book();
    ok := false;
  exception when others then ok := sqlerrm = 'not_staff'; end;
  assert ok, 'non-staff cannot read the menu book';
  perform set_config('role', 'postgres', true);
  assert not has_function_privilege('anon', 'public.staff_menu_book()', 'execute'), 'anon cannot read the menu book';
  raise notice 'menu book tests: all passed';
end $book$;

-- Cancellations: one cancel per op, a reason every time, and one list of what was cancelled.
do $cx$
declare uid uuid; c1 uuid := gen_random_uuid(); b1 uuid := gen_random_uuid(); o1 uuid := gen_random_uuid(); i1 uuid := gen_random_uuid(); i2 uuid := gen_random_uuid();
  item uuid; cop jsonb; r jsonb; ok boolean;
begin
  select user_id into uid from staff_profiles where role = 'owner' and active limit 1;
  perform set_config('request.jwt.claims', json_build_object('sub', uid, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);
  select mi.id into item from menu_items mi where mi.active and mi.available and mi.options = '[]'::jsonb order by mi.sort limit 1;
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'ensure_customer', 'payload', jsonb_build_object('id', c1, 'phone', '01079990011')));
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'open_bill', 'payload', jsonb_build_object('id', b1, 'customer_id', c1)));
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'staff_order', 'payload', jsonb_build_object('bill_id', b1, 'order_id', o1,
    'items', jsonb_build_array(jsonb_build_object('id', i1, 'menu_item_id', item, 'qty', 1, 'options', '[]'::jsonb), jsonb_build_object('id', i2, 'menu_item_id', item, 'qty', 2, 'options', '[]'::jsonb)))));

  -- No reason, no cancel: neither for one item nor for the order.
  begin
    perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'edit_item', 'payload', jsonb_build_object('item_id', i1, 'qty', 0, 'reason', ' ')));
    ok := false;
  exception when others then ok := sqlerrm = 'reason_required'; end;
  assert ok, 'item cancel needs a reason';
  begin
    perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'cancel_order', 'payload', jsonb_build_object('order_id', o1)));
    ok := false;
  exception when others then ok := sqlerrm = 'reason_required'; end;
  assert ok, 'order cancel needs a reason';

  -- One item first, then the rest of the order; the order cancel replayed (offline resend) changes nothing.
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'edit_item', 'payload', jsonb_build_object('item_id', i1, 'qty', 0, 'reason', 'extra')));
  cop := jsonb_build_object('id', gen_random_uuid(), 'type', 'cancel_order', 'payload', jsonb_build_object('order_id', o1, 'reason', 'wrong'));
  perform staff_op10(cop);
  r := staff_op10(cop);
  assert coalesce((r->>'duplicate')::boolean, false), format('replayed cancel is a no-op: %s', r);
  assert (select cancelled_at from orders where id = o1) is not null, 'order cancel keeps its time';

  r := staff_cancellations(null, null);
  assert jsonb_array_length(jsonb_path_query_array(r->'rows', '$[*] ? (@.order_id == $o)', jsonb_build_object('o', o1))) = 2, format('each item listed once: %s', r);
  assert exists (select 1 from jsonb_array_elements(r->'rows') x where x->>'item_id' = i1::text and x->>'kind' = 'item' and x->>'reason' = 'extra'), 'item cancelled on its own, with its reason';
  assert exists (select 1 from jsonb_array_elements(r->'rows') x where x->>'item_id' = i2::text and x->>'kind' = 'order' and x->>'reason' = 'wrong' and (x->>'qty')::int = 2), 'rest of the order, with the order''s reason';
  perform set_config('role', 'postgres', true);
  raise notice 'cancellation tests: all passed';
end $cx$;

-- Partial cancel and changing choices.
do $pc$
declare uid uuid; c1 uuid := gen_random_uuid(); b1 uuid := gen_random_uuid(); o1 uuid := gen_random_uuid(); i1 uuid := gen_random_uuid(); i2 uuid := gen_random_uuid();
  v1 uuid := gen_random_uuid(); tea uuid; grp text; ch1 text; ch2 text; op jsonb; r jsonb; ok boolean; code text;
begin
  select user_id into uid from staff_profiles where role = 'owner' and active limit 1;
  perform set_config('request.jwt.claims', json_build_object('sub', uid, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);
  select id, options->0->>'id', options->0->'choices'->0->>'id', options->0->'choices'->1->>'id' into tea, grp, ch1, ch2
    from menu_items where active and available and jsonb_array_length(options) > 0 and jsonb_array_length(options->0->'choices') > 1 order by sort limit 1;
  r := staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'ensure_customer', 'payload', jsonb_build_object('id', c1, 'phone', '01079990021')));
  code := r->>'code';
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'open_bill', 'payload', jsonb_build_object('id', b1, 'customer_id', c1)));
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'staff_order', 'payload', jsonb_build_object('bill_id', b1, 'order_id', o1,
    'items', jsonb_build_array(jsonb_build_object('id', i1, 'menu_item_id', tea, 'qty', 3, 'options', jsonb_build_array(jsonb_build_object('group_id', grp, 'choice_id', ch1)))))));

  -- 1 of 3: the line keeps 2, a removed line of 1 holds the reason; a replay does nothing more.
  begin
    perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'cancel_part', 'payload', jsonb_build_object('item_id', i1, 'qty', 1, 'reason', '')));
    ok := false;
  exception when others then ok := sqlerrm = 'reason_required'; end;
  assert ok, 'partial cancel needs a reason';
  begin
    perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'cancel_part', 'payload', jsonb_build_object('item_id', i1, 'qty', 4, 'reason', 'x')));
    ok := false;
  exception when others then ok := sqlerrm = 'bad_qty'; end;
  assert ok, 'cannot cancel more than the line has';
  op := jsonb_build_object('id', gen_random_uuid(), 'type', 'cancel_part', 'payload', jsonb_build_object('item_id', i1, 'qty', 1, 'reason', 'extra', 'void_id', v1));
  perform staff_op10(op);
  r := staff_op10(op);
  assert coalesce((r->>'duplicate')::boolean, false), 'replayed partial cancel is a no-op';
  assert (select qty from order_items where id = i1) = 2 and (select voided_at from order_items where id = i1) is null, 'line keeps the rest';
  assert (select qty from order_items where id = v1 and voided_at is not null and void_reason = 'extra' and menu_item_id = tea
          and unit_price = (select unit_price from order_items where id = i1)) = 1, 'removed line holds the cancelled one at the same price';
  assert exists (select 1 from jsonb_array_elements(staff_cancellations(null, null)->'rows') x where x->>'item_id' = v1::text and (x->>'qty')::int = 1), 'listed in cancellations';

  -- Choices change until served, by staff and by the customer; never to a choice not on the menu.
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'edit_options', 'payload', jsonb_build_object('item_id', i1,
    'options', jsonb_build_array(jsonb_build_object('group_id', grp, 'choice_id', ch2)))));
  assert (select options->0->>'choice_id' from order_items where id = i1) = ch2, 'staff changed the choice';
  begin
    perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'edit_options', 'payload', jsonb_build_object('item_id', i1,
      'options', jsonb_build_array(jsonb_build_object('group_id', grp, 'choice_id', 'nope')))));
    ok := false;
  exception when others then ok := sqlerrm = 'bad_option'; end;
  assert ok, 'unknown choice refused';
  perform set_config('role', 'anon', true);
  perform set_config('request.jwt.claims', '{"role":"anon"}', true);
  r := customer_edit_item('01079990021', code, i1, jsonb_build_array(jsonb_build_object('group_id', grp, 'choice_id', ch1)));
  assert (r->>'ok')::boolean, format('customer changed their choice: %s', r);
  r := customer_edit_item('01079990021', '000000', i1, jsonb_build_array(jsonb_build_object('group_id', grp, 'choice_id', ch2)));
  assert r->>'error' = 'customer_not_found', 'wrong code changes nothing';
  perform set_config('role', 'postgres', true);
  assert (select options->0->>'choice_id' from order_items where id = i1) = ch1, 'customer''s choice kept';
  assert exists (select 1 from jsonb_array_elements(customer_bill('01079990021', code)->'bill'->'orders'->0->'items') x
                 where x->>'id' = i1::text and jsonb_array_length(x->'groups') > 0), 'bill gives item ids and choice groups';

  perform set_config('request.jwt.claims', json_build_object('sub', uid, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'serve_order', 'payload', jsonb_build_object('order_id', o1)));
  begin
    perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'edit_options', 'payload', jsonb_build_object('item_id', i1,
      'options', jsonb_build_array(jsonb_build_object('group_id', grp, 'choice_id', ch2)))));
    ok := false;
  exception when others then ok := sqlerrm = 'order_already_served'; end;
  assert ok, 'served order keeps its choices';
  perform set_config('role', 'postgres', true);
  raise notice 'partial cancel and choice tests: all passed';
end $pc$;

-- Takeaway bills: no phone, optional label, items only; works like any other bill.
do $tk$
declare uid uuid; c1 uuid := gen_random_uuid(); b1 uuid := gen_random_uuid(); c2 uuid := gen_random_uuid(); b2 uuid := gen_random_uuid();
  o1 uuid := gen_random_uuid(); i1 uuid := gen_random_uuid(); tea uuid; op jsonb; r jsonb; ok boolean; tot numeric;
begin
  select user_id into uid from staff_profiles where role = 'owner' and active limit 1;
  perform set_config('request.jwt.claims', json_build_object('sub', uid, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);
  select id into tea from menu_items where active and available and options = '[]'::jsonb and not track_stock order by sort limit 1;

  op := jsonb_build_object('id', gen_random_uuid(), 'type', 'open_takeaway', 'payload', jsonb_build_object('id', b1, 'customer_id', c1, 'label', '  Ahmed, black car  '));
  r := staff_op10(op);
  assert (r->>'bill_id')::uuid = b1, 'takeaway bill opened';
  assert (select phone = 'takeaway-' || left(replace(c1::text, '-', ''), 12) and name = 'Ahmed, black car' and is_account and code ~ '^[0-9]{6}$'
          from customers where id = c1), 'hidden customer row with the label';
  assert (select status = 'open' and place_id is null and session_id is null from bills where id = b1), 'open counter bill, no room';
  r := staff_op10(op);
  assert coalesce((r->>'duplicate')::boolean, false) and (select count(*) from bills where customer_id = c1) = 1, 'replayed open is a no-op';

  -- Two at once, one without a label.
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'open_takeaway', 'payload', jsonb_build_object('id', b2, 'customer_id', c2)));
  assert (select name = '' from customers where id = c2) and (select status from bills where id = b2) = 'open', 'second takeaway, no label';
  begin
    perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'open_takeaway', 'payload', jsonb_build_object('id', gen_random_uuid())));
    ok := false;
  exception when others then ok := sqlerrm = 'bad_op'; end;
  assert ok, 'takeaway needs its ids';

  -- Items, a partial cancel, then pay.
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'staff_order', 'payload', jsonb_build_object('bill_id', b1, 'order_id', o1,
    'items', jsonb_build_array(jsonb_build_object('id', i1, 'menu_item_id', tea, 'qty', 2, 'options', '[]'::jsonb)))));
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'cancel_part', 'payload', jsonb_build_object('item_id', i1, 'qty', 1, 'reason', 'changed mind', 'void_id', gen_random_uuid())));
  assert exists (select 1 from jsonb_array_elements(staff_cancellations(null, null)->'rows') x where x->>'bill_id' = b1::text and x->>'phone' like 'takeaway-%'), 'takeaway cancel listed';
  tot := (select sum(qty * unit_price) from order_items oi join orders o on o.id = oi.order_id where o.bill_id = b1 and oi.voided_at is null);
  assert tot > 0, 'one item left on the bill';
  assert exists (select 1 from jsonb_array_elements(staff_snapshot2()->'customers') x where x->>'id' = c1::text), 'takeaway customer in the snapshot while open';
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'checkout', 'payload', jsonb_build_object('bill_id', b1,
    'payments', jsonb_build_array(jsonb_build_object('id', gen_random_uuid(), 'method', 'cash', 'amount', tot)), 'pay_later', 0)));
  assert (select status = 'closed' and total = tot from bills where id = b1), 'takeaway paid and closed';
  assert (owner_report(current_date - 1, current_date + 1)->'takeaway'->>'count')::int >= 1, 'takeaway in the owner report';

  -- Never reachable from outside.
  perform set_config('role', 'anon', true);
  perform set_config('request.jwt.claims', '{"role":"anon"}', true);
  perform set_config('role', 'postgres', true);
  r := (select jsonb_build_object('phone', phone, 'code', code) from customers where id = c2);
  perform set_config('role', 'anon', true);
  r := customer_edit_item(r->>'phone', r->>'code', i1, '[]'::jsonb);
  assert r->>'error' = 'customer_not_found', format('takeaway account not reachable by phone and code: %s', r);
  perform set_config('role', 'postgres', true);
  begin
    insert into customers (phone, name, code) values ('takeaway-0123456789ab', '', '123450');
    ok := false;
  exception when check_violation then ok := true; end;
  assert ok, 'only an account row can have a takeaway phone';
  raise notice 'takeaway tests: all passed';
end $tk$;

-- No phone, no debt: a takeaway bill never goes on pay later, wherever it was moved, owner or not.
do $nd$
declare uid uuid; tc uuid := gen_random_uuid(); tb uuid := gen_random_uuid(); rc uuid := gen_random_uuid(); rb uuid := gen_random_uuid();
  tbl uuid; tea uuid; tot numeric; ok boolean;
begin
  select user_id into uid from staff_profiles where role = 'owner' and active limit 1;
  perform set_config('request.jwt.claims', json_build_object('sub', uid, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);
  select id into tea from menu_items where active and available and options = '[]'::jsonb and not track_stock order by sort limit 1;
  select id into tbl from places p where kind = 'table' and active and not exists (select 1 from bills b where b.place_id = p.id and b.status = 'open') order by sort limit 1;
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'open_takeaway', 'payload', jsonb_build_object('id', tb, 'customer_id', tc, 'label', 'Nour')));
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'staff_order', 'payload', jsonb_build_object('bill_id', tb, 'order_id', gen_random_uuid(),
    'items', jsonb_build_array(jsonb_build_object('id', gen_random_uuid(), 'menu_item_id', tea, 'qty', 2, 'options', '[]'::jsonb)))));
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'move_bill', 'payload', jsonb_build_object('bill_id', tb, 'place_id', tbl)));
  assert (select place_id from bills where id = tb) = tbl, 'takeaway moved to a table';
  tot := (select sum(qty * unit_price) from order_items oi join orders o on o.id = oi.order_id where o.bill_id = tb and oi.voided_at is null);

  -- All on pay later, as the owner: refused.
  begin
    perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'checkout', 'payload', jsonb_build_object('bill_id', tb, 'payments', '[]'::jsonb, 'pay_later', tot)));
    ok := false;
  exception when others then ok := sqlerrm = 'no_phone_pay_later'; end;
  assert ok, 'takeaway at a table cannot go on pay later, even for the owner';
  -- Part now, part later: refused, and nothing was paid or closed.
  begin
    perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'checkout', 'payload', jsonb_build_object('bill_id', tb,
      'payments', jsonb_build_array(jsonb_build_object('id', gen_random_uuid(), 'method', 'cash', 'amount', tot / 2)), 'pay_later', tot - tot / 2)));
    ok := false;
  exception when others then ok := sqlerrm = 'no_phone_pay_later'; end;
  assert ok and (select status from bills where id = tb) = 'open' and not exists (select 1 from payments where bill_id = tb), 'partial pay later refused, nothing kept';

  -- A customer's bill can't be handed to the takeaway.
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'ensure_customer', 'payload', jsonb_build_object('id', rc, 'phone', '01079990031')));
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'open_bill', 'payload', jsonb_build_object('id', rb, 'customer_id', rc)));
  begin
    perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'move_bill_to_customer', 'payload', jsonb_build_object('bill_id', rb, 'customer_id', tc)));
    ok := false;
  exception when others then ok := sqlerrm = 'takeaway_target'; end;
  assert ok, 'no moving a customer bill onto a takeaway';

  -- Give it a phone first: it becomes that customer's bill, and pay later works as usual.
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'checkout', 'payload', jsonb_build_object('bill_id', rb, 'payments', '[]'::jsonb, 'pay_later', 0)));
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'move_bill_to_customer', 'payload', jsonb_build_object('bill_id', tb, 'customer_id', rc)));
  assert (select customer_id from bills where id = tb) = rc, 'takeaway handed to a customer with a phone';
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'checkout', 'payload', jsonb_build_object('bill_id', tb, 'payments', '[]'::jsonb, 'pay_later', tot)));
  assert (select pay_later = tot and status = 'closed' from bills where id = tb), 'pay later lands on the customer bill';

  -- And at the table level: no path can write a debt onto a takeaway row.
  perform set_config('role', 'postgres', true);
  assert customer_outstanding(rc) >= tot, 'the customer owes it';
  begin
    update bills set customer_id = tc where id = tb;
    ok := false;
  exception when others then ok := sqlerrm = 'no_phone_pay_later'; end;
  assert ok, 'a debt cannot be moved onto a takeaway row';
  assert customer_outstanding(tc) = 0, 'takeaway owes nothing';
  raise notice 'no phone no debt tests: all passed';
end $nd$;

-- VIP: owner-only flag, automatic time and food & drinks discount at checkout, bigger discount wins.
do $vip$
declare uid uuid; sid uuid; c uuid := gen_random_uuid(); c2 uuid := gen_random_uuid(); b uuid; tea uuid; v_price numeric; r jsonb; ok boolean;
  tc uuid := gen_random_uuid(); tb uuid := gen_random_uuid(); fnb numeric; due numeric; pack uuid := gen_random_uuid(); k1 text; k2 text;
begin
  select user_id into uid from staff_profiles where role = 'owner' and active limit 1;
  sid := public.create_auth_user('01000000077', 'vip-pass-123');
  insert into staff_profiles (user_id, phone, name, role) values (sid, '01000000077', 'VIP Staff', 'staff');
  update settings set vip_time_pct = 10, vip_fnb_pct = 20, staff_discount_max_percent = 0, staff_discount_max_amount = 0 where id = 1;
  grant execute on function public.money(numeric), public.bill_vip_off(uuid) to authenticated; -- for the checks below (rolled back)
  select id, price into tea, v_price from menu_items where active and available and options = '[]'::jsonb and not track_stock and price > 5 order by sort limit 1;
  perform set_config('request.jwt.claims', json_build_object('sub', uid, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'ensure_customer', 'payload', jsonb_build_object('id', c, 'phone', '01079990051')));
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'ensure_customer', 'payload', jsonb_build_object('id', c2, 'phone', '01079990052')));
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'open_takeaway', 'payload', jsonb_build_object('id', tb, 'customer_id', tc, 'label', 'VIP?')));

  -- Only the owner sets VIP, never on a takeaway or station account, and percents stay 0..100.
  perform set_config('request.jwt.claims', json_build_object('sub', sid, 'role', 'authenticated')::text, true);
  begin perform owner_set_vip(c, true); ok := false; exception when others then ok := sqlerrm = 'not_owner'; end;
  assert ok, 'staff cannot set VIP';
  begin update customers set vip = true where id = c; exception when others then null; end;
  perform set_config('request.jwt.claims', json_build_object('sub', uid, 'role', 'authenticated')::text, true);
  assert not (select vip from customers where id = c), 'staff cannot write VIP into the table';
  begin perform owner_set_vip(tc, true); ok := false; exception when others then ok := sqlerrm = 'vip_account'; end;
  assert ok, 'a takeaway cannot be VIP';
  begin perform owner_set_vip(c, true, 120, null); ok := false; exception when others then ok := sqlerrm = 'bad_percent'; end;
  assert ok, 'percent over 100 refused';
  perform owner_set_vip(c, true);
  perform owner_set_vip(c2, true, 50, 0);
  assert (select vip and vip_time_pct is null from customers where id = c), 'VIP on, shop rates';
  assert exists (select 1 from jsonb_array_elements(staff_snapshot2()->'customers') x where (x->>'id')::uuid = c and (x->>'vip')::boolean), 'snapshot carries VIP';

  -- 1. Staff checkout of a VIP bill: 10% off time, 20% off food & drinks, an hour pack gets nothing, no cap, no reason.
  perform set_config('request.jwt.claims', json_build_object('sub', sid, 'role', 'authenticated')::text, true);
  b := gen_random_uuid();
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'open_bill', 'payload', jsonb_build_object('id', b, 'customer_id', c)));
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'staff_order', 'payload', jsonb_build_object('bill_id', b, 'order_id', gen_random_uuid(),
    'items', jsonb_build_array(jsonb_build_object('id', gen_random_uuid(), 'menu_item_id', tea, 'qty', 3, 'options', '[]'::jsonb)))));
  perform set_config('role', 'postgres', true);
  insert into bundle_plans (id, name_ar, name_en, hours, price, valid_days) values (pack, 'باقة', 'VIP pack', 5, 400, 30);
  update bills set room_fee_share = 205 where id = b;
  perform set_config('role', 'authenticated', true);
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'sell_bundle', 'payload', jsonb_build_object('id', gen_random_uuid(), 'plan_id', pack, 'customer_id', c, 'bill_id', b, 'order_id', gen_random_uuid(), 'item_id', gen_random_uuid())));
  r := bill_vip_off(b);
  fnb := public.money(3 * v_price * 0.2);
  assert (r->>'time')::numeric = 20.5 and (r->>'fnb')::numeric = fnb, format('vip off: %s', r);
  due := public.money(205 + 3 * v_price + 400 - 20.5 - fnb);
  r := staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'checkout', 'payload', jsonb_build_object('bill_id', b,
    'payments', jsonb_build_array(jsonb_build_object('id', gen_random_uuid(), 'method', 'cash', 'amount', due)), 'pay_later', 0)));
  assert (r->>'vip')::boolean and (r->>'total')::numeric = due, format('vip checkout: %s', r);
  assert (select discount_kind = 'vip' and discount_value is null and discount_amount = public.money(20.5 + fnb) and vip_time_off = 20.5 and vip_fnb_off = fnb and discount_reason = 'VIP' and total = due
          from bills where id = b), 'bill keeps the VIP lines';
  assert (select staff_discount_max_percent from settings) = 0, 'staff cap put back';

  -- 2. Reopen: VIP lines cleared, checkout works them out again.
  perform set_config('request.jwt.claims', json_build_object('sub', uid, 'role', 'authenticated')::text, true);
  perform owner_reopen_bill(b, 'check vip');
  assert (select vip_time_off = 0 and vip_fnb_off = 0 and discount_kind is null from bills where id = b), 'reopen clears VIP lines';
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'checkout', 'payload', jsonb_build_object('bill_id', b, 'payments', '[]'::jsonb, 'pay_later', 0)));
  assert (select discount_kind = 'vip' and total = due from bills where id = b), 'closed again with VIP';

  -- 3. A bigger typed discount wins (no stacking); a smaller one loses to VIP and needs no reason.
  b := gen_random_uuid();
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'open_bill', 'payload', jsonb_build_object('id', b, 'customer_id', c)));
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'staff_order', 'payload', jsonb_build_object('bill_id', b, 'order_id', gen_random_uuid(),
    'items', jsonb_build_array(jsonb_build_object('id', gen_random_uuid(), 'menu_item_id', tea, 'qty', 2, 'options', '[]'::jsonb)))));
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'checkout', 'payload', jsonb_build_object('bill_id', b,
    'discount_kind', 'percent', 'discount_value', 50, 'discount_reason', 'birthday',
    'payments', jsonb_build_array(jsonb_build_object('id', gen_random_uuid(), 'method', 'cash', 'amount', public.money(2 * v_price * 0.5))), 'pay_later', 0)));
  assert (select discount_kind = 'percent' and discount_amount = public.money(2 * v_price * 0.5) and vip_fnb_off = 0 from bills where id = b), 'bigger typed discount wins alone';
  b := gen_random_uuid();
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'open_bill', 'payload', jsonb_build_object('id', b, 'customer_id', c)));
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'staff_order', 'payload', jsonb_build_object('bill_id', b, 'order_id', gen_random_uuid(),
    'items', jsonb_build_array(jsonb_build_object('id', gen_random_uuid(), 'menu_item_id', tea, 'qty', 2, 'options', '[]'::jsonb)))));
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'checkout', 'payload', jsonb_build_object('bill_id', b,
    'discount_kind', 'amount', 'discount_value', 1, 'discount_reason', '',
    'payments', jsonb_build_array(jsonb_build_object('id', gen_random_uuid(), 'method', 'cash', 'amount', public.money(2 * v_price - public.money(2 * v_price * 0.2)))), 'pay_later', 0)));
  assert (select discount_kind = 'vip' and discount_amount = public.money(2 * v_price * 0.2) from bills where id = b), 'VIP beats a smaller typed discount';

  -- 4. A smaller voucher loses to VIP and is not used up; own rates replace the shop's.
  perform set_config('role', 'postgres', true);
  insert into vouchers (code, kind, value, max_uses) values ('VIP-E2E', 'amount', 1, 1);
  perform set_config('role', 'authenticated', true);
  b := gen_random_uuid();
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'open_bill', 'payload', jsonb_build_object('id', b, 'customer_id', c2)));
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'staff_order', 'payload', jsonb_build_object('bill_id', b, 'order_id', gen_random_uuid(),
    'items', jsonb_build_array(jsonb_build_object('id', gen_random_uuid(), 'menu_item_id', tea, 'qty', 1, 'options', '[]'::jsonb)))));
  perform set_config('role', 'postgres', true);
  update bills set room_fee_share = 100 where id = b;
  perform set_config('role', 'authenticated', true);
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'checkout', 'payload', jsonb_build_object('bill_id', b, 'voucher_code', 'VIP-E2E',
    'payments', jsonb_build_array(jsonb_build_object('id', gen_random_uuid(), 'method', 'cash', 'amount', public.money(100 + v_price - 50))), 'pay_later', 0)));
  assert (select discount_kind = 'vip' and vip_time_off = 50 and vip_fnb_off = 0 from bills where id = b), 'own rates: 50% off time, nothing off food';
  assert (select uses from vouchers where code = 'VIP-E2E') = 0 and not exists (select 1 from voucher_uses where bill_id = b), 'losing voucher not used up';

  -- 5. VIP off: a normal bill again. The customer pages see the crown.
  perform owner_set_vip(c2, false);
  assert (select not vip and vip_time_pct is null from customers where id = c2), 'VIP off clears own rates';
  assert bill_vip_off(b) ->> 'vip' = 'false', 'no VIP, no discount';
  perform set_config('role', 'postgres', true);
  select code into k1 from customers where id = c;
  select code into k2 from customers where id = c2;
  perform set_config('role', 'anon', true);
  assert (customer_bill4('01079990051', k1)->'vip'->>'fnb_pct')::numeric = 20, format('customer bill shows VIP rates: %s', customer_bill4('01079990051', k1)->'vip');
  assert (customer_menus2('01079990051', k1, null)->'vip'->>'time_pct')::numeric = 10, 'customer menu shows VIP';
  assert jsonb_typeof(coalesce(customer_bill4('01079990052', k2)->'vip', 'null')) = 'null', 'non-VIP shows no crown';
  perform set_config('role', 'postgres', true);
  raise notice 'vip tests: all passed';
end $vip$;

-- Voice ordering: off by default, server secret, limits, quota, pause, cost per order, owner-only summary.
do $voice$
declare r jsonb; v_id uuid; ok boolean; tok text := 'e2e-voice-secret'; ord uuid; uid uuid; i int;
begin
  perform set_config('role', 'postgres', true);
  select user_id into uid from staff_profiles where role = 'owner' and active limit 1;
  update app_secrets set push_secret = tok where id = 1;
  assert (select not voice_enabled from settings where id = 1), 'voice is off by default';
  delete from voice_log;

  perform set_config('role', 'anon', true);
  assert (voice_status()->>'on')::boolean = false, 'no mic while off';
  assert voice_gate(tok, 'menu', 'ip1', null, null)->>'reason' = 'off', 'gate closed while off';
  begin perform voice_gate('wrong', 'menu', 'ip1', null, null); ok := false; exception when others then ok := sqlerrm = 'forbidden'; end;
  assert ok, 'gate needs the server secret';
  begin perform voice_done('wrong', gen_random_uuid(), '{}'); ok := false; exception when others then ok := sqlerrm = 'forbidden'; end;
  assert ok, 'done needs the server secret';

  perform set_config('role', 'postgres', true);
  update settings set voice_enabled = true, voice_rpm = 10, voice_rpd = 500, voice_cap_usd = 1, voice_paused_until = null where id = 1;
  update menu_items set aliases = 'شاي, tea' where id = (select id from menu_items where active and archived_at is null limit 1);
  perform set_config('role', 'anon', true);
  assert (voice_status()->>'on')::boolean, 'mic shows when on';
  r := voice_gate(tok, 'menu', 'ip1', '01011112222', null);
  assert (r->>'ok')::boolean and r ? 'faq' and jsonb_typeof(r->'aliases') = 'object' and r->'aliases' <> '{}'::jsonb, format('gate opens with FAQ and spoken names: %s', r);
  v_id := (r->>'id')::uuid;
  perform voice_done(tok, v_id, jsonb_build_object('outcome', 'ok', 'intent', 'order', 'transcript', 'اتنين شاي', 'cost_usd', 0.002, 'tokens_in', 3000, 'tokens_out', 100));
  perform voice_done(tok, v_id, '{"outcome": "error"}');
  perform set_config('role', 'postgres', true);
  assert (select outcome = 'ok' and cost_usd = 0.002 and transcript = 'اتنين شاي' from voice_log where id = v_id), 'log row filled once, not overwritten';

  -- 15 model calls an hour per phone, then the per-minute limit for everyone.
  insert into voice_log (ip_hash, phone, outcome) select 'ipX', '01011112222', 'ok' from generate_series(1, 14);
  perform set_config('role', 'anon', true);
  assert voice_gate(tok, 'menu', 'ip2', '01011112222', null)->>'reason' = 'slow_down', 'per-phone limit';
  assert voice_gate(tok, 'menu', 'ip3', null, null)->>'reason' = 'busy', 'per-minute limit';
  perform set_config('role', 'postgres', true);
  update voice_log set at = now() - interval '2 hours';

  -- Three abuse flags in a day block that IP.
  insert into voice_log (ip_hash, outcome, flag) select 'ipBad', 'ok', 'abuse' from generate_series(1, 3);
  perform set_config('role', 'anon', true);
  assert voice_gate(tok, 'menu', 'ipBad', null, null)->>'reason' = 'blocked', 'three abuse flags block the IP';
  assert (voice_gate(tok, 'menu', 'ipGood', null, null)->>'ok')::boolean, 'other IPs still work';

  -- Daily cost cap hides the mic; 0 means no cap.
  perform set_config('role', 'postgres', true);
  update voice_log set at = now() - interval '3 days';
  insert into voice_log (ip_hash, outcome, cost_usd) values ('ipC', 'ok', 1.5);
  perform set_config('role', 'anon', true);
  assert voice_gate(tok, 'menu', 'ip4', null, null)->>'reason' = 'quota', 'daily cost cap';
  assert (voice_status()->>'on')::boolean = false, 'mic hides at the cap';
  perform set_config('role', 'postgres', true);
  update settings set voice_cap_usd = 0 where id = 1;
  perform set_config('role', 'anon', true);
  assert (voice_status()->>'on')::boolean, 'cap 0 = no cap';

  -- Free daily request quota.
  perform set_config('role', 'postgres', true);
  update voice_log set at = now() - interval '3 days';
  update settings set voice_rpd = 2 where id = 1;
  insert into voice_log (ip_hash, outcome) values ('a', 'ok'), ('b', 'ok');
  perform set_config('role', 'anon', true);
  assert voice_gate(tok, 'menu', 'ip5', null, null)->>'reason' = 'quota', 'free daily quota';
  perform set_config('role', 'postgres', true);
  update settings set voice_rpd = 500 where id = 1;
  update voice_log set at = now() - interval '3 days';

  -- Three Google failures in 5 minutes pause voice for 10 minutes.
  perform set_config('role', 'anon', true);
  for i in 1..3 loop
    r := voice_gate(tok, 'menu', 'ipF' || i, null, null);
    perform voice_done(tok, (r->>'id')::uuid, '{"outcome": "google_quota"}');
  end loop;
  assert voice_gate(tok, 'menu', 'ip6', null, null)->>'reason' = 'paused', 'three Google failures pause voice';
  perform set_config('role', 'postgres', true);
  assert (select voice_paused_until > now() + interval '9 minutes' from settings where id = 1), 'paused for ten minutes';
  update settings set voice_paused_until = null where id = 1;

  -- A sent order links back to the attempt that drafted it.
  select id into ord from orders order by created_at desc limit 1;
  perform set_config('role', 'anon', true);
  r := voice_gate(tok, 'menu', 'ip7', null, null);
  perform voice_done(tok, (r->>'id')::uuid, '{"outcome": "ok", "cost_usd": 0.003}');
  perform voice_mark_sent((r->>'id')::uuid, ord);
  perform voice_mark_sent((r->>'id')::uuid, gen_random_uuid());
  perform set_config('role', 'postgres', true);
  assert (select order_id = ord from voice_log where id = (r->>'id')::uuid), 'order linked once';

  -- Only the owner reads the summary.
  perform set_config('request.jwt.claims', '{"role": "anon"}', true);
  perform set_config('role', 'anon', true);
  begin perform owner_voice_summary(); ok := false; exception when others then ok := true; end;
  assert ok, 'summary is owner-only';
  perform set_config('request.jwt.claims', json_build_object('sub', uid, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);
  r := owner_voice_summary();
  assert (r->>'sent_orders')::int >= 1 and r ? 'cost_per_order_usd' and r ? 'quota_used', format('owner summary: %s', r);
  perform set_config('role', 'postgres', true);
  raise notice 'voice tests: all passed';
end $voice$;

-- Voice bot layer: rule answers don't use Google's quota; "goes well with" from real orders; cost by path.
do $vbot$
declare r jsonb; tok text := 'e2e-voice-secret'; a uuid; b uuid; ord uuid; i int; uid uuid;
begin
  perform set_config('role', 'postgres', true);
  select user_id into uid from staff_profiles where role = 'owner' and active limit 1;
  update app_secrets set push_secret = tok where id = 1;
  update settings set voice_enabled = true, voice_rpm = 10, voice_rpd = 2, voice_cap_usd = 0, voice_paused_until = null, voice_nudges = true where id = 1;
  delete from voice_log;
  perform set_config('role', 'anon', true);
  for i in 1..3 loop
    r := voice_gate(tok, 'menu', 'ipB' || i, null, null);
    assert (r->>'nudges')::boolean, 'gate says nudges are on';
    perform voice_set_path(tok, (r->>'id')::uuid, 'bot');
    perform voice_done(tok, (r->>'id')::uuid, '{"outcome": "ok"}');
  end loop;
  assert (voice_gate(tok, 'menu', 'ipB9', null, null)->>'ok')::boolean, 'rule answers leave the free quota alone';
  perform set_config('role', 'postgres', true);
  update voice_log set path = 'ai_text' where ip_hash = 'ipB9';
  insert into voice_log (ip_hash, outcome, path, cost_usd) values ('ipA', 'ok', 'ai_audio', 0.002);
  perform set_config('role', 'anon', true);
  assert voice_gate(tok, 'menu', 'ipB10', null, null)->>'reason' = 'quota', 'model calls do use it';

  -- Two items on the same orders twice: each pairs with the other.
  perform set_config('role', 'postgres', true);
  select id into a from menu_items where active and archived_at is null order by sort, id limit 1;
  select id into b from menu_items where active and archived_at is null and id <> a order by sort, id limit 1;
  for i in 1..2 loop
    ord := gen_random_uuid();
    insert into orders (id, customer_id, source, status) values (ord, (select id from customers order by created_at limit 1), 'staff', 'served');
    insert into order_items (order_id, menu_item_id, name_ar, name_en, unit_price, qty) values (ord, a, 'x', 'x', 1, 1), (ord, b, 'y', 'y', 1, 1);
  end loop;
  perform set_config('role', 'anon', true);
  r := voice_pairings(array[a]);
  assert r->a::text->>0 = b::text, format('pairing found: %s', r);

  perform set_config('request.jwt.claims', json_build_object('sub', uid, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);
  r := owner_voice_summary();
  assert (r->'by_path'->'bot'->>'n')::int = 3 and (r->>'quota_used')::int = 2, format('summary by path: %s', r);
  perform set_config('role', 'postgres', true);
  raise notice 'voice bot tests: all passed';
end $vbot$;

do $vchat$
declare r jsonb; tok text := 'e2e-voice-secret'; i int;
begin
  perform set_config('role', 'postgres', true);
  update app_secrets set push_secret = tok where id = 1;
  update settings set voice_enabled = true, voice_rpm = 1000, voice_rpd = 100000, voice_cap_usd = 0, voice_paused_until = null where id = 1;
  delete from voice_log;
  perform set_config('role', 'anon', true);
  -- A venue's shared Wi-Fi: many rule answers from one network stay allowed.
  for i in 1..60 loop
    r := voice_gate(tok, 'menu', 'ipWifi', null, null);
    assert (r->>'ok')::boolean, format('rule answer %s from shared Wi-Fi: %s', i, r);
    perform voice_set_path(tok, (r->>'id')::uuid, 'bot');
  end loop;
  -- Model calls from one network are still capped.
  for i in 1..40 loop
    r := voice_gate(tok, 'menu', 'ipModel', null, null);
    perform voice_set_path(tok, (r->>'id')::uuid, 'ai_text');
  end loop;
  assert voice_gate(tok, 'menu', 'ipModel', null, null)->>'reason' = 'slow_down', '40 model calls an hour per network';
  -- One phone: 15 model calls an hour.
  for i in 1..15 loop
    r := voice_gate(tok, 'menu', 'ipP' || i, '01000000077', null);
    perform voice_set_path(tok, (r->>'id')::uuid, 'ai_text');
  end loop;
  assert voice_gate(tok, 'menu', 'ipP99', '01000000077', null)->>'reason' = 'slow_down', '15 model calls an hour per phone';
  perform set_config('role', 'postgres', true);
  update settings set voice_enabled = false, voice_rpm = 10, voice_rpd = 500 where id = 1;
  delete from voice_log;
  raise notice 'voice chat tests: all passed';
end $vchat$;


-- Booking from the chat: shop hours for customer bookings, and no two confirmed bookings of one room overlap.
do $bhours$
declare uid uuid; room uuid; mode uuid; c1 uuid := gen_random_uuid(); k1 uuid := gen_random_uuid(); k2 uuid := gen_random_uuid(); ok boolean;
  d date := ((now() at time zone 'Africa/Cairo')::date + 2); at timestamptz;
begin
  -- Hours: 10:00 to 02:00 (closes after midnight).
  update settings set open_time = '10:00', close_time = '02:00' where id = 1;
  assert booking_in_hours(((d + time '18:00') at time zone 'Africa/Cairo'), 120), '6 to 8 PM is open';
  assert booking_in_hours(((d + time '23:30') at time zone 'Africa/Cairo'), 150), 'until 2 AM is open';
  assert not booking_in_hours(((d + time '23:30') at time zone 'Africa/Cairo'), 180), 'past 2 AM is closed';
  assert booking_in_hours(((d + time '01:00') at time zone 'Africa/Cairo'), 60), '1 AM belongs to the night before';
  assert not booking_in_hours(((d + time '08:00') at time zone 'Africa/Cairo'), 60), '8 AM is closed';
  assert booking_in_hours(((d + time '23:00') at time zone 'Africa/Cairo'), 0), 'open-ended: start only';
  assert (public_catalog()->'settings'->>'close_time') = '02:00', 'hours go out with the catalog';

  select id into room from places p where kind = 'room' and active order by sort limit 1;
  select id into mode from room_modes where active and not staff_only and place_scope <> 'area' order by sort limit 1;
  at := (d + time '08:00') at time zone 'Africa/Cairo';
  perform set_config('role', 'anon', true);
  begin
    perform customer_book3('01078880101', null, 'Hours', room, mode, at, 60, false, null, '');
    ok := false;
  exception when others then ok := sqlerrm = 'closed_hours'; end;
  assert ok, 'a customer cannot book outside the hours';
  perform set_config('role', 'postgres', true);
  update settings set open_time = null, close_time = null where id = 1;
  assert booking_in_hours(at, 60), 'no hours set: always open';

  -- The lock: two confirmed bookings of one room can't overlap, whatever skips the checks.
  select user_id into uid from staff_profiles where role = 'owner' and active limit 1;
  perform set_config('request.jwt.claims', json_build_object('sub', uid, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'ensure_customer', 'payload', jsonb_build_object('id', c1, 'phone', '01078880102')));
  perform set_config('role', 'postgres', true);
  at := (d + time '15:00') at time zone 'Africa/Cairo';
  insert into bookings (id, customer_id, place_id, mode_id, starts_at, duration_minutes, status, source) values (k1, c1, room, mode, at, 120, 'confirmed', 'staff');
  assert (select ends_at from bookings where id = k1) = at + interval '2 hours', 'ends_at follows the duration';
  begin
    insert into bookings (id, customer_id, place_id, mode_id, starts_at, duration_minutes, status, source) values (k2, c1, room, mode, at + interval '1 hour', 60, 'confirmed', 'staff');
    ok := false;
  exception when exclusion_violation then ok := true; end;
  assert ok, 'the database refuses an overlapping confirmed booking';
  insert into bookings (id, customer_id, place_id, mode_id, starts_at, duration_minutes, status, source) values (k2, c1, room, mode, at + interval '1 hour', 60, 'pending', 'customer');
  begin
    update bookings set status = 'confirmed' where id = k2;
    ok := false;
  exception when exclusion_violation then ok := true; end;
  assert ok, 'confirming an overlapping request is refused too';
  update bookings set starts_at = at + interval '2 hours' where id = k2;
  update bookings set status = 'confirmed' where id = k2;
  assert (select ends_at from bookings where id = k2) = at + interval '3 hours', 'back to back is fine, ends_at moved';
  raise notice 'booking hours and lock tests: all passed';
end $bhours$;


-- Shift tills: open with a count, hand off to a named person, confirm (or confirm with a note). No selling while a handoff waits.
-- The business day follows the till: a till started yesterday keeps yesterday until it's handed over.
do $tills$
declare nour uuid; simba uuid; third uuid; t1 uuid := gen_random_uuid(); t2 uuid := gen_random_uuid(); t3 uuid := gen_random_uuid();
  item uuid; sh uuid; sday date; r jsonb; ok boolean;
  -- Today by the clock, after the rollover hour: between midnight and the rollover it is still yesterday.
  d date := ((now() at time zone 'Africa/Cairo') - make_interval(hours => (select day_rollover_hour from settings where id = 1)))::date;
begin
  perform set_config('role', 'postgres', true);
  delete from tills;
  nour := public.create_auth_user('01000000081', 'nour-pass-123');
  simba := public.create_auth_user('01000000082', 'simba-pass-123');
  third := public.create_auth_user('01000000083', 'third-pass-123');
  insert into staff_profiles (user_id, phone, name, role) values (nour, '01000000081', 'Nour', 'staff'), (simba, '01000000082', 'Simba', 'staff'), (third, '01000000083', 'Third', 'staff');
  select id into item from menu_items where active order by sort limit 1;
  update menu_items set track_stock = true, stock_qty = 20, count_at_handoff = true where id = item;
  -- Nour's planned shift started an hour ago.
  insert into staff_shifts (id, user_id, day, starts, ends) values (gen_random_uuid(), nour,
    ((now() - interval '90 minutes') at time zone 'Africa/Cairo')::date, ((now() - interval '90 minutes') at time zone 'Africa/Cairo')::time(0),
    ((now() + interval '11 hours') at time zone 'Africa/Cairo')::time(0)) returning id, day into sh, sday;

  perform set_config('request.jwt.claims', json_build_object('sub', nour, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);
  r := staff_op10(jsonb_build_object('id', gen_random_uuid(), 'at', now() - interval '50 minutes', 'type', 'till_open', 'payload', jsonb_build_object('id', t1, 'cash', 100, 'counts', jsonb_build_object(item, 20, gen_random_uuid(), 5))));
  assert (r->>'business_day')::date = sday and (select shift_id from tills where id = t1) = sh, 'the till takes the shift''s day';
  assert (select opening_counts from tills where id = t1) = jsonb_build_object(item, 20), 'only items counted at handoff are kept';
  perform set_config('role', 'postgres', true);
  assert (select clock_in is not null and status = 'late' from staff_shifts where id = sh), 'opening the till clocks the shift in (an hour after its start: late)';
  perform set_config('role', 'authenticated', true);
  perform set_config('role', 'postgres', true);
  assert business_day(now() - interval '45 minutes') = (r->>'business_day')::date, 'the business day follows the open till';
  perform set_config('role', 'authenticated', true);
  begin
    perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'at', now() - interval '49 minutes', 'type', 'till_open', 'payload', jsonb_build_object('id', gen_random_uuid(), 'cash', 0)));
    ok := false;
  exception when others then ok := sqlerrm = 'till_already_open'; end;
  assert ok, 'one till at a time';
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'at', now() - interval '40 minutes', 'type', 'cash_out', 'payload', jsonb_build_object('id', gen_random_uuid(), 'amount', 10, 'reason', 'ice')));
  begin
    perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'at', now() - interval '35 minutes', 'type', 'till_handoff', 'payload', jsonb_build_object('till_id', t1, 'cash', 90, 'to', nour)));
    ok := false;
  exception when others then ok := sqlerrm = 'bad_handoff'; end;
  assert ok, 'no handing to yourself';
  r := staff_op10(jsonb_build_object('id', gen_random_uuid(), 'at', now() - interval '30 minutes', 'type', 'till_handoff', 'payload', jsonb_build_object('till_id', t1, 'cash', 90, 'counts', jsonb_build_object(item, 18), 'to', simba, 'note', 'all good')));
  assert (r->>'expected')::numeric = 90 and (r->>'difference')::numeric = 0, 'expected cash is the opening count less cash taken out';
  assert (select (totals->>'cash_out')::numeric = 10 and (system_counts->>item::text)::numeric = 20 and (closing_counts->>item::text)::numeric = 18 from tills where id = t1), 'the close keeps both counts and the stock on record';
  perform set_config('role', 'postgres', true);
  assert (select clock_out is not null from staff_shifts where id = sh), 'handing off clocks the shift out';
  perform set_config('role', 'authenticated', true);
  begin
    perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'at', now() - interval '29 minutes', 'type', 'cash_out', 'payload', jsonb_build_object('id', gen_random_uuid(), 'amount', 5, 'reason', 'x')));
    ok := false;
  exception when others then ok := sqlerrm = 'shift_locked'; end;
  assert ok, 'after handing off, the giver''s shift is over';

  perform set_config('request.jwt.claims', json_build_object('sub', third, 'role', 'authenticated')::text, true);
  begin
    perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'at', now() - interval '28 minutes', 'type', 'till_receive', 'payload', jsonb_build_object('id', t2, 'from_till', t1, 'cash', 90)));
    ok := false;
  exception when others then ok := sqlerrm = 'not_your_handoff'; end;
  assert ok, 'only the person named confirms';

  perform set_config('request.jwt.claims', json_build_object('sub', simba, 'role', 'authenticated')::text, true);
  r := staff_op10(jsonb_build_object('id', gen_random_uuid(), 'at', now() - interval '25 minutes', 'type', 'till_receive', 'payload', jsonb_build_object('id', t2, 'from_till', t1, 'cash', 85, 'counts', jsonb_build_object(item, 18), 'note', '5 short')));
  assert (r->>'mismatch')::boolean, 'a different count is flagged';
  assert (select received_by = simba and received_cash = 85 and closing_cash = 90 and receive_note = '5 short' from tills where id = t1), 'both counts and the note are kept';
  assert (select opening_cash = 85 and from_till = t1 and closed_at is null from tills where id = t2), 'the receiver''s count opens the next till';
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'at', now() - interval '24 minutes', 'type', 'cash_out', 'payload', jsonb_build_object('id', gen_random_uuid(), 'amount', 1, 'reason', 'x')));

  -- A till from yesterday: everything until its handoff is yesterday's, then the day turns.
  perform set_config('role', 'postgres', true);
  update tills set business_day = d - 1 where id in (t1, t2);
  insert into cash_days (business_day, opening_float, opened_at) values (d - 1, 85, now() - interval '3 hours') on conflict (business_day) do update set closed_at = null;
  delete from cash_days where business_day = d;
  assert business_day(now() - interval '16 minutes') = d - 1, 'still yesterday inside yesterday''s till';
  perform set_config('role', 'authenticated', true);
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'at', now() - interval '20 minutes', 'type', 'till_handoff', 'payload', jsonb_build_object('till_id', t2, 'cash', 84)));
  assert (select handed_to is null from tills where id = t2), 'no one picked: handed to the owner';
  perform set_config('request.jwt.claims', json_build_object('sub', third, 'role', 'authenticated')::text, true);
  r := staff_op10(jsonb_build_object('id', gen_random_uuid(), 'at', now() - interval '15 minutes', 'type', 'till_receive', 'payload', jsonb_build_object('id', t3, 'from_till', t2, 'cash', 84)));
  assert not (r->>'mismatch')::boolean, 'same count, no flag';
  assert (r->>'business_day')::date = d, 'the next till starts today';
  assert (select closed_at is not null and closing_counted = 84 from cash_days where business_day = d - 1), 'yesterday''s drawer closes with the handoff count';
  assert (select opening_float = 84 and closed_at is null from cash_days where business_day = d), 'today''s drawer opens with the receiver''s count';
  perform set_config('role', 'postgres', true);
  delete from tills;
  raise notice 'shift till tests: all passed';
end $tills$;
do $vlive$
declare r jsonb; tok text := 'e2e-voice-secret'; i int;
begin
  perform set_config('role', 'postgres', true);
  update app_secrets set push_secret = tok where id = 1;
  update settings set voice_enabled = true, voice_live_enabled = false, voice_rpm = 50, voice_rpd = 500, voice_cap_usd = 0, voice_paused_until = null where id = 1;
  delete from voice_log;
  perform set_config('role', 'anon', true);
  assert not (voice_status()->>'live')::boolean, 'live talk is off by default';
  assert (voice_status()->>'on')::boolean, 'push-to-talk can be on without live talk';
  assert voice_gate(tok, 'live', 'ipL', null, null)->>'reason' = 'off', 'no live token without the live switch';
  assert (voice_gate(tok, 'menu', 'ipL', null, null)->>'ok')::boolean, 'the mic still works';
  perform set_config('role', 'postgres', true);
  update settings set voice_live_enabled = true, voice_live_seconds = 120 where id = 1;
  perform set_config('role', 'anon', true);
  assert (voice_status()->>'live')::boolean and (voice_status()->>'live_seconds')::int = 120, format('live on: %s', voice_status());
  for i in 1..5 loop
    r := voice_gate(tok, 'live', 'ipL2', null, null);
    assert (r->>'ok')::boolean and (r->>'live_seconds')::int = 120, format('live call %s: %s', i, r);
  end loop;
  assert voice_gate(tok, 'live', 'ipL2', null, null)->>'reason' = 'slow_down', 'at most 5 live calls an hour per network';
  assert (voice_gate(tok, 'menu', 'ipL2', null, null)->>'ok')::boolean, 'the live limit leaves the mic alone';
  for i in 1..3 loop
    r := voice_gate(tok, 'live', 'ipL' || (10 + i), '01055512399', null);
    assert (r->>'ok')::boolean, format('customer call %s: %s', i, r);
  end loop;
  assert voice_gate(tok, 'live', 'ipL20', '01055512399', null)->>'reason' = 'slow_down', 'at most 3 live calls an hour per customer, from any network';
  perform set_config('role', 'postgres', true);
  update settings set voice_enabled = false where id = 1;
  perform set_config('role', 'anon', true);
  assert not (voice_status()->>'live')::boolean, 'the main switch turns live talk off too';
  perform set_config('role', 'postgres', true);
  begin
    update settings set voice_live_seconds = 5 where id = 1;
    assert false, 'too-short call limit accepted';
  exception when check_violation then null;
  end;
  raise notice 'voice live tests: all passed';
end $vlive$;

-- Phone-only sign-in: the code comes to a browser only when nothing points to someone else.
do $phone$
declare r jsonb; mo uuid; ha uuid; st uuid; dm text := 'devmohamed000000001'; dx text := 'devfresh0000000000002'; dy text := 'devother0000000000003';
  fpm text := 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'; fpz text := 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
begin
  insert into customers (phone, name, code) values ('01055512301', 'Mohamed', '481516') returning id into mo;
  insert into customers (phone, name, code) values ('01055512302', 'Hamza', '234223') returning id into ha;
  perform set_config('role', 'anon', true);
  assert (customer_device_pass('01055512399', null, dm, fpm)->>'known')::boolean = false, 'a new number: nothing to tie';
  -- Mohamed on his phone, first time: phone only is enough, and the device is now his.
  r := customer_device_pass('01055512301', null, dm, fpm);
  assert r->>'code' = '481516', format('phone only gets the code: %s', r);
  -- He logs out and types Hamza's number on the same phone: blocked.
  assert customer_device_pass('01055512302', null, dm, fpm)->>'error' = 'code_required', 'another account on a tied device needs the code';
  -- He clears the browser (new device id), same phone: the fingerprint still points to him.
  assert customer_device_pass('01055512302', null, dx, fpm)->>'why' = 'fingerprint', 'fingerprint catches a cleared browser';
  assert customer_device_pass('01055512301', null, dx, fpm)->>'code' is not null, 'his own number still works';
  -- Hamza on his own phone: fine. With the right code a device can move.
  assert customer_device_pass('01055512302', null, dy, fpz)->>'code' is not null, 'Hamza on his own phone';
  assert customer_device_pass('01055512302', '234223', dm, fpm)->>'code' is not null, 'right code ties any device';
  assert customer_device_pass('01055512302', '000000', dm, fpm)->>'error' = 'customer_not_found', 'wrong code';
  -- Station members and pay-later customers keep their code.
  perform set_config('role', 'postgres', true);
  update customers set debt_limit = 500 where id = mo;
  delete from customer_devices where customer_id = mo;
  perform set_config('role', 'anon', true);
  assert customer_device_pass('01055512301', null, 'devnew00000000000004', 'cccccccccccccccccccccccccccccccc')->>'why' = 'account', 'pay-later keeps the code';
  -- Anon can't read the tables.
  begin
    perform count(*) from customer_devices;
    assert false, 'anon read customer_devices';
  exception when insufficient_privilege then null; end;
  perform set_config('role', 'postgres', true);
  raise notice 'phone-only sign-in tests: all passed';
end $phone$;


-- Attendance: no overlapping shifts, a missed clock out is closed an hour after the planned end and flagged,
-- every change is logged, and the counter gets my shift and who's next.
do $att$
declare owner uuid; a uuid; b uuid; s1 uuid; s2 uuid; ok boolean; d date := (now() at time zone 'Africa/Cairo')::date; r jsonb;
begin
  perform set_config('role', 'postgres', true);
  select user_id into owner from staff_profiles where role = 'owner' and active limit 1;
  a := public.create_auth_user('01000000091', 'att-a-pass-123');
  b := public.create_auth_user('01000000092', 'att-b-pass-123');
  insert into staff_profiles (user_id, phone, name, role) values (a, '01000000091', 'Att A', 'staff'), (b, '01000000092', 'Att B', 'staff');
  perform set_config('request.jwt.claims', json_build_object('sub', owner, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);
  delete from staff_shifts where day between d - 3 and d + 3;
  insert into staff_shifts (user_id, day, starts, ends) values (a, d + 2, '18:00', '06:00') returning id into s1;
  begin
    insert into staff_shifts (user_id, day, starts, ends) values (b, d + 3, '05:00', '12:00');
    ok := false;
  exception when exclusion_violation then ok := true; end;
  assert ok, 'a shift can''t overlap an overnight shift from the day before';
  insert into staff_shifts (user_id, day, starts, ends) values (b, d + 3, '06:00', '18:00');
  update staff_shifts set status = 'absent' where id = s1;
  insert into staff_shifts (user_id, day, starts, ends) values (b, d + 2, '20:00', '23:00');
  assert (select count(*) from audit_log where entity = 'staff_shifts' and entity_id = s1::text and actor = owner) = 2, 'adding and editing a shift is logged with who did it';
  assert jsonb_array_length(owner_shift_log(d, d + 3)) >= 4, 'the owner can read the log';

  -- A shift that ended two hours ago, clocked in, never clocked out.
  perform set_config('role', 'postgres', true);
  insert into staff_shifts (user_id, day, starts, ends, status, clock_in) values (a,
    ((now() - interval '10 hours') at time zone 'Africa/Cairo')::date, ((now() - interval '10 hours') at time zone 'Africa/Cairo')::time(0),
    ((now() - interval '2 hours') at time zone 'Africa/Cairo')::time(0), 'present', ((now() - interval '10 hours') at time zone 'Africa/Cairo')::time(0)) returning id into s2;
  assert attendance_sweep() >= 1, 'the sweep finds it';
  assert (select auto_out and clock_out = ends from staff_shifts where id = s2), 'clocked out at the planned end and flagged';
  assert exists (select 1 from audit_log where entity_id = s2::text and action = 'shift_auto_out'), 'the auto clock out is logged';

  -- My shift on the counter, and who's on next.
  update staff_shifts set day = ((now() - interval '1 hour') at time zone 'Africa/Cairo')::date, starts = ((now() - interval '1 hour') at time zone 'Africa/Cairo')::time(0),
    ends = ((now() + interval '1 hour') at time zone 'Africa/Cairo')::time(0), clock_out = null, auto_out = false where id = s2;
  delete from staff_shifts where user_id = b and day between d - 1 and d + 1;
  insert into staff_shifts (user_id, day, starts, ends) values (b, ((now() + interval '1 hour') at time zone 'Africa/Cairo')::date,
    ((now() + interval '1 hour') at time zone 'Africa/Cairo')::time(0), ((now() + interval '5 hours') at time zone 'Africa/Cairo')::time(0));
  perform set_config('request.jwt.claims', json_build_object('sub', a, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);
  r := staff_snapshot3();
  assert (r->'my_shift'->>'id')::uuid = s2, 'the counter knows my shift';
  assert (r->'next_shift'->>'user_id')::uuid = b, 'and who''s on next';
  assert jsonb_array_length(r->'team') >= 2, 'the team''s names are there for the handoff';
  -- A first till never closes an older day that was left open.
  perform set_config('role', 'postgres', true);
  delete from tills;
  insert into cash_days (business_day, opening_float, opened_at) values (d - 5, 10, now() - interval '5 days') on conflict (business_day) do update set closed_at = null;
  perform set_config('request.jwt.claims', json_build_object('sub', owner, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'till_open', 'payload', jsonb_build_object('id', gen_random_uuid(), 'cash', 50)));
  perform set_config('role', 'postgres', true);
  assert (select closed_at is null from cash_days where business_day = d - 5), 'an old open day is left alone';
  delete from tills;
  raise notice 'attendance tests: all passed';
end $att$;


-- Day report: every bill and session of a business day, owner only.
do $dayrep$
declare owner uuid; staffer uuid; r jsonb; d date; ok boolean;
begin
  perform set_config('role', 'postgres', true);
  select user_id into owner from staff_profiles where role = 'owner' and active limit 1;
  select user_id into staffer from staff_profiles where role = 'staff' and active limit 1;
  select business_day into d from bills where status = 'closed' order by closed_at desc limit 1;
  perform set_config('request.jwt.claims', json_build_object('sub', owner, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);
  r := owner_day_detail(d);
  perform set_config('role', 'postgres', true);
  assert jsonb_array_length(r->'bills') = (select count(*) from bills where status = 'closed' and business_day = d)
    + (select count(*) from bills where status = 'open' and business_day(opened_at) = d), 'every bill of the day is listed';
  assert (select bool_and(x ? 'payments' and x ? 'items' and x ? 'closed_by') from jsonb_array_elements(r->'bills') x), 'each bill has its payments, items and who closed it';
  assert jsonb_array_length(r->'sessions') = (select count(*) from room_sessions where business_day(started_at) = d), 'every session of the day is listed';
  perform set_config('request.jwt.claims', json_build_object('sub', staffer, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);
  begin
    perform owner_day_detail(d);
    ok := false;
  exception when others then ok := sqlerrm = 'not_owner'; end;
  assert ok, 'staff can''t read the day report';
  perform set_config('role', 'postgres', true);
  raise notice 'day report tests: all passed';
end $dayrep$;


-- Shift lock: while a till is open, only its person (or an owner) changes things. Everyone else may serve,
-- answer a call and dismiss an alert. Every change carries the name of whoever made it.
do $lock$
declare owner uuid; ana uuid; bo uuid; t1 uuid := gen_random_uuid(); t2 uuid := gen_random_uuid();
  cust uuid := gen_random_uuid(); bill uuid := gen_random_uuid(); ord uuid := gen_random_uuid(); ord2 uuid := gen_random_uuid(); oi uuid := gen_random_uuid();
  item uuid; ing uuid; room uuid; mode uuid; k uuid := gen_random_uuid(); late_op uuid := gen_random_uuid(); r jsonb; ok boolean;
begin
  perform set_config('role', 'postgres', true);
  delete from tills;
  select user_id into owner from staff_profiles where role = 'owner' and active limit 1;
  ana := public.create_auth_user('01000000071', 'ana-pass-123');
  bo := public.create_auth_user('01000000072', 'bo-pass-123');
  insert into staff_profiles (user_id, phone, name, role) values (ana, '01000000071', 'Ana', 'staff'), (bo, '01000000072', 'Bo', 'staff');
  select id into item from menu_items where active and available and not coalesce(track_stock, false) order by sort limit 1;
  insert into ingredients (name, qty) values ('Lock milk', 10) returning id into ing;
  select id into room from places where kind = 'room' and active order by sort limit 1;
  select id into mode from room_modes where active order by sort limit 1;
  perform set_config('request.jwt.claims', json_build_object('sub', owner, 'role', 'authenticated')::text, true);
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'ensure_customer', 'payload', jsonb_build_object('id', cust, 'phone', '01000000079')));
  insert into bookings (id, customer_id, place_id, mode_id, starts_at, duration_minutes, status, source)
    values (k, cust, room, mode, date_trunc('hour', now()) + interval '40 days', 60, 'pending', 'customer');

  -- Ana opens her till and starts a bill.
  perform set_config('request.jwt.claims', json_build_object('sub', ana, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'at', now() - interval '30 minutes', 'type', 'till_open', 'payload', jsonb_build_object('id', t1, 'cash', 100)));
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'at', now() - interval '29 minutes', 'type', 'open_bill', 'payload', jsonb_build_object('id', bill, 'customer_id', cust)));
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'at', now() - interval '28 minutes', 'type', 'staff_order', 'payload', jsonb_build_object('bill_id', bill, 'order_id', ord,
    'items', jsonb_build_array(jsonb_build_object('id', oi, 'menu_item_id', item, 'qty', 3, 'options', '[]'::jsonb)))));

  -- Bo, signed in on Ana's shift: no orders, cancels, discounts, checkouts, bookings or stock.
  perform set_config('request.jwt.claims', json_build_object('sub', bo, 'role', 'authenticated')::text, true);
  begin
    perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'staff_order', 'payload', jsonb_build_object('bill_id', bill, 'order_id', gen_random_uuid(),
      'items', jsonb_build_array(jsonb_build_object('id', gen_random_uuid(), 'menu_item_id', item, 'qty', 1, 'options', '[]'::jsonb)))));
    ok := false;
  exception when others then ok := sqlerrm = 'shift_locked'; end;
  assert ok, 'another staff can''t add to an order on someone else''s shift';
  begin
    perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'cancel_order', 'payload', jsonb_build_object('order_id', ord, 'reason', 'x')));
    ok := false;
  exception when others then ok := sqlerrm = 'shift_locked'; end;
  assert ok, 'or cancel one';
  begin
    perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'checkout', 'payload', jsonb_build_object('bill_id', bill, 'discount_kind', 'percent', 'discount_value', 50,
      'payments', jsonb_build_array(jsonb_build_object('id', gen_random_uuid(), 'method', 'cash', 'amount', 1)), 'pay_later', 0)));
    ok := false;
  exception when others then ok := sqlerrm = 'shift_locked'; end;
  assert ok, 'or close the bill with a discount';
  begin
    perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'booking_decide', 'payload', jsonb_build_object('booking_id', k, 'status', 'confirmed')));
    ok := false;
  exception when others then ok := sqlerrm = 'shift_locked'; end;
  assert ok, 'or accept a booking';
  begin
    perform staff_ingredient_adjust(ing, 'waste', 1, '');
    ok := false;
  exception when others then ok := sqlerrm = 'shift_locked'; end;
  assert ok, 'or change stock';
  begin
    perform staff_op9(jsonb_build_object('id', gen_random_uuid(), 'type', 'cancel_order', 'payload', jsonb_build_object('order_id', ord, 'reason', 'x')));
    ok := false;
  exception when insufficient_privilege then ok := true; end;
  assert ok, 'the older entry point that skipped these checks is closed';
  -- Serving a ready order is fine, and it's stamped with Bo.
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'at', now() - interval '20 minutes', 'type', 'serve_order', 'payload', jsonb_build_object('order_id', ord)));

  -- The owner keeps full access on anyone's shift.
  perform set_config('request.jwt.claims', json_build_object('sub', owner, 'role', 'authenticated')::text, true);
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'at', now() - interval '19 minutes', 'type', 'booking_decide', 'payload', jsonb_build_object('booking_id', k, 'status', 'confirmed')));

  -- Ana works her shift: a second order, a cancelled item, then the bill closes with a discount.
  perform set_config('request.jwt.claims', json_build_object('sub', ana, 'role', 'authenticated')::text, true);
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'at', now() - interval '18 minutes', 'type', 'staff_order', 'payload', jsonb_build_object('bill_id', bill, 'order_id', ord2,
    'items', jsonb_build_array(jsonb_build_object('id', gen_random_uuid(), 'menu_item_id', item, 'qty', 1, 'options', '[]'::jsonb)))));
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'at', now() - interval '17 minutes', 'type', 'cancel_part', 'payload', jsonb_build_object('item_id', oi, 'qty', 1, 'void_id', gen_random_uuid(), 'reason', 'spilled')));
  perform set_config('role', 'postgres', true);
  r := jsonb_build_object('due', public.bill_items_total(bill));
  update settings set staff_discount_max_percent = 100, staff_discount_max_amount = 1000 where id = 1;
  perform set_config('role', 'authenticated', true);
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'at', now() - interval '16 minutes', 'type', 'checkout', 'payload', jsonb_build_object('bill_id', bill, 'discount_kind', 'amount', 'discount_value', 1, 'discount_reason', 'regular',
    'payments', jsonb_build_array(jsonb_build_object('id', gen_random_uuid(), 'method', 'cash', 'amount', (r->>'due')::numeric - 1)), 'pay_later', 0)));

  perform set_config('role', 'postgres', true);
  assert (select created_by = ana and accepted_by = ana and served_by = bo from orders where id = ord), 'the order shows who took it and who served it';
  assert (select created_by = ana from orders where id = ord2), 'each order keeps who took it';
  assert (select voided_by = ana from order_items where order_id = ord and voided_at is not null), 'the cancelled item shows who cancelled it';
  assert (select opened_by = ana and closed_by = ana and discount_by = ana from bills where id = bill), 'the bill shows who opened, discounted and closed it';
  assert (select bool_and(created_by = ana) from payments where bill_id = bill), 'the payment shows who took it';
  assert (select decided_by = owner from bookings where id = k), 'the booking shows who accepted it';
  assert (select count(*) from staff_actions where bill_id = bill and actor = ana and till_id = t1) >= 4, 'Ana''s changes are logged on her till';
  assert exists (select 1 from staff_actions where order_id = ord and type = 'serve_order' and actor = bo), 'Bo serving is logged';
  assert (select details->>'discount' from staff_actions where bill_id = bill and type = 'checkout')::numeric = 1, 'the checkout log keeps the discount';
  assert not exists (select 1 from staff_actions where actor = bo and type <> 'serve_order'), 'nothing Bo was refused is logged as done';

  -- Ana hands the till to Bo. Ana's shift is over; Bo takes no money until he confirms.
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims', json_build_object('sub', ana, 'role', 'authenticated')::text, true);
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'at', now() - interval '10 minutes', 'type', 'till_handoff', 'payload', jsonb_build_object('till_id', t1, 'cash', 100, 'to', bo)));
  begin
    perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'at', now() - interval '9 minutes', 'type', 'set_item_available', 'payload', jsonb_build_object('menu_item_id', item, 'available', false)));
    ok := false;
  exception when others then ok := sqlerrm = 'shift_locked'; end;
  assert ok, 'after handing off, Ana can''t change things';
  perform set_config('request.jwt.claims', json_build_object('sub', bo, 'role', 'authenticated')::text, true);
  begin
    perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'at', now() - interval '9 minutes', 'type', 'cash_out', 'payload', jsonb_build_object('id', gen_random_uuid(), 'amount', 1, 'reason', 'x')));
    ok := false;
  exception when others then ok := sqlerrm = 'till_handoff_pending'; end;
  assert ok, 'Bo takes no money before confirming';
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'at', now() - interval '8 minutes', 'type', 'till_receive', 'payload', jsonb_build_object('id', t2, 'from_till', t1, 'cash', 100)));
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'at', now() - interval '7 minutes', 'type', 'set_item_available', 'payload', jsonb_build_object('menu_item_id', item, 'available', true)));
  perform set_config('role', 'postgres', true);
  assert exists (select 1 from staff_actions where actor = bo and type = 'set_item_available' and till_id = t2), 'now it''s Bo''s shift';
  perform set_config('role', 'authenticated', true);

  -- Ana's work queued offline during her own shift still goes through after the handoff.
  perform set_config('request.jwt.claims', json_build_object('sub', ana, 'role', 'authenticated')::text, true);
  perform staff_op10(jsonb_build_object('id', late_op, 'at', now() - interval '15 minutes', 'type', 'set_item_available', 'payload', jsonb_build_object('menu_item_id', item, 'available', true)));
  perform set_config('role', 'postgres', true);
  assert (select till_id = t1 and actor = ana from staff_actions where op_id = late_op), 'offline work counts on the shift it was done on';

  -- The owner reopening the bill is stamped and logged.
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims', json_build_object('sub', owner, 'role', 'authenticated')::text, true);
  perform owner_reopen_bill(bill, 'wrong total');
  perform set_config('role', 'postgres', true);
  assert (select reopened_by = owner and status = 'open' from bills where id = bill), 'the reopen shows who did it';
  assert exists (select 1 from staff_actions where bill_id = bill and type = 'reopen_bill' and actor = owner), 'the reopen is in the log';

  -- The day report carries the names.
  perform set_config('role', 'authenticated', true);
  r := owner_day_detail((select business_day from tills where id = t1));
  perform set_config('role', 'postgres', true);
  assert exists (select 1 from jsonb_array_elements(r->'bills') x where (x->>'id')::uuid = bill and jsonb_array_length(x->'history') >= 4), 'the day report shows the bill''s history';
  assert exists (select 1 from jsonb_array_elements(r->'bills') x, jsonb_array_elements(x->'items') i where (x->>'id')::uuid = bill and (i->>'served_by')::uuid = bo), 'and who served each order';
  -- Staff can't read the log itself.
  perform set_config('request.jwt.claims', json_build_object('sub', bo, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);
  assert (select count(*) from staff_actions) = 0, 'staff can''t read the log';
  perform set_config('role', 'postgres', true);
  delete from tills;
  raise notice 'shift lock and name stamp tests: all passed';
end $lock$;

rollback;

-- Till days: an early-closed day doesn't push the next till a day ahead, and the day can't be closed mid-till.
do $tillday$
declare owner uuid; t1 uuid := gen_random_uuid(); d date := clock_day(now() - interval '1 hour'); r jsonb; ok boolean;
begin
  perform set_config('role', 'postgres', true);
  delete from tills;
  select user_id into owner from staff_profiles where role = 'owner' and active limit 1;
  insert into cash_days (business_day, opening_float, opened_at, closed_at) values (d, 0, now() - interval '3 hours', now() - interval '2 hours')
    on conflict (business_day) do update set closed_at = now() - interval '2 hours';
  assert business_day_by_clock(now() - interval '1 hour') = d + 1, 'without a till, an early close still moves the clock on';
  perform set_config('request.jwt.claims', json_build_object('sub', owner, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);
  r := staff_op10(jsonb_build_object('id', gen_random_uuid(), 'at', now() - interval '1 hour', 'type', 'till_open', 'payload', jsonb_build_object('id', t1, 'cash', 50)));
  assert (r->>'business_day')::date = d, 'a till opened after an early close keeps the day it starts on';
  begin
    perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'close_day', 'payload', jsonb_build_object('business_day', d, 'counted', 50, 'note', '')));
    ok := false;
  exception when others then ok := sqlerrm = 'till_open_close_first'; end;
  assert ok, 'the day can''t be closed while a till is open';
  perform set_config('role', 'postgres', true);
  delete from tills;
  delete from cash_days where business_day in (d, d + 1);
  raise notice 'till day tests: all passed';
end $tillday$;

-- A handoff left waiting: after 30 minutes anyone but the giver may take it over, with a note.
do $takeover$
declare owner uuid; a uuid; b uuid; c uuid; t1 uuid := gen_random_uuid(); t2 uuid := gen_random_uuid(); ok boolean;
begin
  perform set_config('role', 'postgres', true);
  delete from tills;
  select user_id into owner from staff_profiles where role = 'owner' and active limit 1;
  a := public.create_auth_user('01000000091', 'aaaa-pass-123');
  b := public.create_auth_user('01000000092', 'bbbb-pass-123');
  c := public.create_auth_user('01000000093', 'cccc-pass-123');
  insert into staff_profiles (user_id, phone, name, role) values (a, '01000000091', 'Giver', 'staff'), (b, '01000000092', 'Named', 'staff'), (c, '01000000093', 'Other', 'staff');
  perform set_config('request.jwt.claims', json_build_object('sub', a, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'at', now() - interval '3 hours', 'type', 'till_open', 'payload', jsonb_build_object('id', t1, 'cash', 50)));
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'at', now() - interval '2 hours', 'type', 'till_handoff', 'payload', jsonb_build_object('till_id', t1, 'cash', 50, 'to', b)));
  perform set_config('request.jwt.claims', json_build_object('sub', c, 'role', 'authenticated')::text, true);
  begin
    perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'at', now() - interval '110 minutes', 'type', 'till_receive', 'payload', jsonb_build_object('id', t2, 'from_till', t1, 'cash', 50)));
    ok := false;
  exception when others then ok := sqlerrm = 'not_your_handoff'; end;
  assert ok, 'within 30 minutes only the person named takes over';
  begin
    perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'till_receive', 'payload', jsonb_build_object('id', t2, 'from_till', t1, 'cash', 50)));
    ok := false;
  exception when others then ok := sqlerrm = 'takeover_note_needed'; end;
  assert ok, 'taking over for someone else needs a note';
  perform staff_op10(jsonb_build_object('id', gen_random_uuid(), 'type', 'till_receive', 'payload', jsonb_build_object('id', t2, 'from_till', t1, 'cash', 50, 'note', 'Named never came')));
  perform set_config('role', 'postgres', true);
  assert (select received_by = c and receive_note = 'Named never came' from tills where id = t1), 'after 30 minutes someone else takes it over, with the note kept';
  assert (select opened_by = c and closed_at is null from tills where id = t2), 'and the next till is theirs';
  delete from tills;
  raise notice 'handoff takeover tests: all passed';
end $takeover$;
