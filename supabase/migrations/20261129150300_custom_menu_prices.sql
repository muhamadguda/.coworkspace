-- Custom menus, round 2.
--
-- 1. Custom prices: each item on a custom menu may carry its own price. Whoever that menu applies
--    to pays it (customer orders and counter orders alike). If several menus that apply carry a
--    price for the same item, the lowest wins.
-- 2. Exclusive: a person assigned a custom menu (by phone, or through their station) sees only their
--    custom menus, not the regular one. Menus that apply by place (QR) or event only add to it.
-- 3. Stations no longer get an automatic menu each. The owner picks one of the custom menus for a
--    station (or none: regular menu). Existing station menus stay as they are.
-- 4. A station's own account counts as one of its members, so counter orders on the station's bill
--    get the station's prices too.

alter table public.custom_menu_items add column price numeric(10,2) check (price >= 0);

create or replace function public.customer_menu_ids(p_customer uuid) returns setof uuid
language sql stable security definer set search_path = public as $$
  select m.id from public.custom_menus m
  where m.active and p_customer is not null and (
    exists (select 1 from public.custom_menu_members x where x.menu_id = m.id and x.customer_id = p_customer)
    or exists (select 1 from public.station_members x join public.stations o on o.id = x.station_id
               where x.customer_id = p_customer and o.active and o.menu_id = m.id)
    or exists (select 1 from public.stations o where o.account_customer_id = p_customer and o.active and o.menu_id = m.id));
$$;

-- The active station this customer belongs to, or whose account this is.
create or replace function public.station_of(p_customer uuid) returns uuid
language sql stable security definer set search_path = public as $$
  select s.id from public.stations s
  where s.active and p_customer is not null
    and (s.account_customer_id = p_customer
      or exists (select 1 from public.station_members x where x.station_id = s.id and x.customer_id = p_customer))
  limit 1;
$$;

create or replace function public.menus_for(p_customer uuid, p_place uuid) returns setof uuid
language sql stable security definer set search_path = public as $$
  select m.id from public.custom_menus m
  where m.active and (
    (p_customer is not null and m.id in (select public.customer_menu_ids(p_customer)))
    or exists (select 1 from public.custom_menu_targets t where t.menu_id = m.id and (
         (t.kind = 'place' and t.ref_id = p_place)
      or (t.kind in ('all_tables', 'all_rooms', 'all_areas') and exists (select 1 from public.places p where p.id = p_place and p.active
            and p.kind = case t.kind when 'all_tables' then 'table' when 'all_rooms' then 'room' else 'area' end))
      or (t.kind in ('all_stations', 'station') and p_customer is not null and public.station_of(p_customer) is not null
            and (t.kind = 'all_stations' or t.ref_id = public.station_of(p_customer)))
      or (t.kind = 'event' and exists (
            select 1 from public.events e where e.id = t.ref_id and e.active
              and now() between e.starts_at - interval '2 hours' and coalesce(e.ends_at, e.starts_at + interval '6 hours')
              and ((p_place is not null and e.place_id = p_place)
                or (p_customer is not null and exists (select 1 from public.event_signups g
                      where g.event_id = e.id and g.customer_id = p_customer and g.status <> 'cancelled')))))
    )));
$$;

-- The custom price for an item, for this person at this place; null means the regular price.
create or replace function public.custom_price(p_item uuid, p_customer uuid, p_place uuid) returns numeric
language sql stable security definer set search_path = public as $$
  select min(ci.price) from public.custom_menu_items ci
  where ci.menu_item_id = p_item and ci.price is not null and ci.menu_id in (select public.menus_for(p_customer, p_place));
$$;

-- Hidden items need a menu that applies; every line takes the custom price when one applies.
create or replace function public.trg_order_item_menu() returns trigger
language plpgsql security definer set search_path = public as $$
declare o public.orders; v_cust uuid; v_price numeric;
begin
  if new.menu_item_id is null then return new; end if;
  select * into o from public.orders where id = new.order_id;
  v_cust := public.resolve_customer(coalesce(o.ordered_by, o.customer_id));
  if o.source <> 'staff' and not (select public from public.menu_items where id = new.menu_item_id)
     and not exists (select 1 from public.custom_menu_items ci
                     where ci.menu_item_id = new.menu_item_id and ci.menu_id in (select public.menus_for(v_cust, o.place_id))) then
    raise exception 'item_not_found';
  end if;
  v_price := public.custom_price(new.menu_item_id, v_cust, o.place_id);
  if v_price is not null then new.unit_price := v_price; end if;
  return new;
end $$;

-- Menus for this device: by phone + code (optional) and by the scanned QR place (optional).
-- Items come with the price this person pays. 'exclusive': hide the regular menu.
create or replace function public.customer_menus2(p_phone text, p_code text, p_token text) returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare v_phone text := public.normalize_phone(p_phone); v_key text := 'bill:' || public.normalize_phone(p_phone);
  v_cid uuid; v_place uuid; o public.stations; v_ids uuid[]; v_own boolean := false;
begin
  if v_phone <> '' and coalesce(trim(p_code), '') <> '' then
    if not public.throttle_check(v_key) then return jsonb_build_object('error', 'too_many_attempts'); end if;
    select id into v_cid from public.customers where phone = v_phone and code = trim(p_code) and not is_account;
    if v_cid is null then insert into public.lookup_attempts (key, ok) values (v_key, false); end if;
  end if;
  if coalesce(p_token, '') <> '' then
    select id into v_place from public.places where qr_token = p_token and active;
  end if;
  if v_cid is not null then
    select s.* into o from public.station_members x join public.stations s on s.id = x.station_id where x.customer_id = v_cid and s.active;
    -- Assigned to them: by phone, or through their station. (Event and place menus only add.)
    v_own := exists (select 1 from public.custom_menu_items ci join public.menu_items i on i.id = ci.menu_item_id
                     where i.active and (ci.menu_id in (select public.customer_menu_ids(v_cid))
                       or ci.menu_id in (select t.menu_id from public.custom_menu_targets t join public.custom_menus m on m.id = t.menu_id
                                         where m.active and public.station_of(v_cid) is not null
                                           and (t.kind = 'all_stations' or (t.kind = 'station' and t.ref_id = public.station_of(v_cid))))));
  end if;
  select coalesce(array_agg(id), '{}') into v_ids from public.menus_for(v_cid, v_place) id;
  return jsonb_build_object(
    'known', v_cid is not null,
    'exclusive', v_own,
    'station', case when o.id is null then null else jsonb_build_object('id', o.id, 'name', o.name) end,
    'menus', coalesce((select jsonb_agg(jsonb_build_object('id', m.id, 'name_ar', m.name_ar, 'name_en', m.name_en,
        'item_ids', coalesce((select jsonb_agg(ci.menu_item_id order by i.sort, i.name_en) from public.custom_menu_items ci join public.menu_items i on i.id = ci.menu_item_id
                              where ci.menu_id = m.id and i.active), '[]'::jsonb)) order by m.created_at)
      from public.custom_menus m where m.id = any(v_ids)), '[]'::jsonb),
    'items', coalesce((select jsonb_agg(jsonb_build_object('id', i.id, 'category_id', i.category_id, 'name_ar', i.name_ar, 'name_en', i.name_en,
        'desc_ar', i.desc_ar, 'desc_en', i.desc_en, 'price', coalesce(public.custom_price(i.id, v_cid, v_place), i.price), 'regular_price', i.price,
        'image_url', i.image_url, 'options', i.options, 'available', i.available, 'active', i.active, 'sort', i.sort) order by i.sort, i.name_en)
      from public.menu_items i where i.active and i.id in (select ci.menu_item_id from public.custom_menu_items ci where ci.menu_id = any(v_ids))), '[]'::jsonb)
  );
end $$;

-- Owner screens. Members carry their code so the owner can tell them (they need it to charge a station).
create or replace function public.owner_stations_menus() returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_owner() then raise exception 'not_owner'; end if;
  return jsonb_build_object(
    'menus', coalesce((select jsonb_agg(jsonb_build_object('id', m.id, 'name_ar', m.name_ar, 'name_en', m.name_en, 'active', m.active,
        'station_id', (select o.id from public.stations o where o.menu_id = m.id limit 1),
        'item_ids', coalesce((select jsonb_agg(ci.menu_item_id) from public.custom_menu_items ci where ci.menu_id = m.id), '[]'::jsonb),
        'prices', coalesce((select jsonb_object_agg(ci.menu_item_id, ci.price) from public.custom_menu_items ci where ci.menu_id = m.id and ci.price is not null), '{}'::jsonb),
        'targets', coalesce((select jsonb_agg(jsonb_build_object('id', t.id, 'kind', t.kind, 'ref_id', t.ref_id) order by t.created_at)
          from public.custom_menu_targets t where t.menu_id = m.id), '[]'::jsonb),
        'members', coalesce((select jsonb_agg(jsonb_build_object('customer_id', c.id, 'phone', c.phone, 'name', c.name, 'code', c.code) order by x.added_at)
          from public.custom_menu_members x join public.customers c on c.id = x.customer_id where x.menu_id = m.id), '[]'::jsonb)) order by m.created_at)
      from public.custom_menus m), '[]'::jsonb),
    'events', coalesce((select jsonb_agg(jsonb_build_object('id', e.id, 'title_ar', e.title_ar, 'title_en', e.title_en, 'starts_at', e.starts_at) order by e.starts_at)
      from public.events e where e.active and coalesce(e.ends_at, e.starts_at + interval '6 hours') > now() - interval '1 day'), '[]'::jsonb),
    'stations', coalesce((select jsonb_agg(jsonb_build_object('id', o.id, 'name', o.name, 'active', o.active, 'menu_id', o.menu_id,
        'account_customer_id', o.account_customer_id,
        'debt_limit', a.debt_limit, 'outstanding', public.customer_outstanding(a.id),
        'open_bill', (select coalesce(public.bill_items_total(b.id), 0) from public.bills b where b.customer_id = a.id and b.status = 'open'),
        'members', coalesce((select jsonb_agg(jsonb_build_object('customer_id', c.id, 'phone', c.phone, 'name', c.name, 'code', c.code) order by x.added_at)
          from public.station_members x join public.customers c on c.id = x.customer_id where x.station_id = o.id), '[]'::jsonb)) order by o.created_at)
      from public.stations o join public.customers a on a.id = o.account_customer_id), '[]'::jsonb)
  );
end $$;

-- New station: name (blank = "Station N") and, optionally, the custom menu its members see.
drop function public.owner_create_station(text);
create or replace function public.owner_create_station(p_name text, p_menu uuid default null) returns jsonb
language plpgsql volatile security definer set search_path = public, extensions as $$
declare v_name text := left(trim(coalesce(p_name, '')), 80); v_cid uuid; v_id uuid;
begin
  if not public.is_owner() then raise exception 'not_owner'; end if;
  if p_menu is not null and not exists (select 1 from public.custom_menus where id = p_menu) then raise exception 'not_found'; end if;
  if v_name = '' then v_name := 'Station ' || ((select count(*) from public.stations) + 1); end if;
  insert into public.customers (phone, name, code, is_account)
  values ('station-' || encode(extensions.gen_random_bytes(6), 'hex'), left('🖥 ' || v_name, 80), public.gen_customer_code(), true)
  returning id into v_cid;
  insert into public.stations (name, account_customer_id, menu_id) values (v_name, v_cid, p_menu) returning id into v_id;
  perform public.audit('create_station', 'stations', v_id::text, jsonb_build_object('name', v_name, 'menu_id', p_menu));
  return jsonb_build_object('id', v_id, 'name', v_name, 'menu_id', p_menu, 'account_customer_id', v_cid);
end $$;

-- Which custom menu a station's members see (null = the regular menu).
create or replace function public.owner_set_station_menu(p_station uuid, p_menu uuid) returns jsonb
language plpgsql volatile security definer set search_path = public as $$
begin
  if not public.is_owner() then raise exception 'not_owner'; end if;
  if p_menu is not null and not exists (select 1 from public.custom_menus where id = p_menu) then raise exception 'not_found'; end if;
  update public.stations set menu_id = p_menu where id = p_station;
  if not found then raise exception 'not_found'; end if;
  perform public.audit('set_station_menu', 'stations', p_station::text, jsonb_build_object('menu_id', p_menu));
  return jsonb_build_object('ok', true);
end $$;

grant execute on function public.owner_create_station(text, uuid) to authenticated;
grant execute on function public.owner_set_station_menu(uuid, uuid) to authenticated;
revoke execute on function public.owner_create_station(text, uuid) from public, anon;
revoke execute on function public.owner_set_station_menu(uuid, uuid) from public, anon;
revoke execute on function public.custom_price(uuid, uuid, uuid) from public, anon, authenticated;
revoke execute on function public.station_of(uuid) from public, anon, authenticated;
revoke execute on function public.menus_for(uuid, uuid) from public, anon, authenticated;
revoke execute on function public.customer_menu_ids(uuid) from public, anon, authenticated;
