-- Offline custom-menu prices: one read that gives a counter every customer's custom menu (and every
-- place's menu), so a tablet that never had a customer's bill open while online still charges, and
-- shows, the price the server will charge. Same rules as staff_menus_for(); staff only.
--
-- customers: each customer who is on a custom menu or in a station (and each station account), with
--            staff_menus_for(customer, no place).
-- places:    each place that has a menu of its own (a table, a room, all tables...), with
--            staff_menus_for(no customer, place).
-- A bill's menu is the two put together: the customer's items plus the place's, the lowest price
-- where both have one (custom_price() takes the lowest too).

create or replace function public.staff_menu_book() returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_staff() then raise exception 'not_staff'; end if;
  return jsonb_build_object(
    'at', now(),
    'customers', coalesce((select jsonb_object_agg(c.id, m.menu) from (
        select x.customer_id as id from public.custom_menu_members x
        union select x.customer_id from public.station_members x
        union select s.account_customer_id from public.stations s where s.active) c
      cross join lateral (select public.staff_menus_for(c.id, null) as menu) m
      where (m.menu->>'exclusive')::boolean or jsonb_array_length(m.menu->'items') > 0), '{}'::jsonb),
    'places', coalesce((select jsonb_object_agg(p.id, m.menu) from public.places p
      cross join lateral (select public.staff_menus_for(null, p.id) as menu) m
      where p.active and jsonb_array_length(m.menu->'items') > 0), '{}'::jsonb)
  );
end $$;

revoke execute on function public.staff_menu_book() from public, anon;
grant execute on function public.staff_menu_book() to authenticated;
