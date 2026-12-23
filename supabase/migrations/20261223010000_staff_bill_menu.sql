-- Staff order pad: the menu for one bill's customer at one place (null place = counter / takeaway).
--
-- Same rules as the customer's own menu (customer_menus2): someone assigned a custom menu by phone,
-- or through their station, sees only their custom menus; place and event menus add to the regular
-- one. Each item comes with the price this customer pays there (the order trigger charges the same
-- price). Staff only. No customer code: staff already chose the customer on the bill.

create or replace function public.staff_menus_for(p_customer uuid, p_place uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare v_cid uuid := public.resolve_customer(p_customer); v_ids uuid[]; v_own boolean := false;
begin
  if not public.is_staff() then raise exception 'not_staff'; end if;
  if v_cid is not null then
    v_own := exists (select 1 from public.custom_menu_items ci join public.menu_items i on i.id = ci.menu_item_id
                     where i.active and (ci.menu_id in (select public.customer_menu_ids(v_cid))
                       or ci.menu_id in (select t.menu_id from public.custom_menu_targets t join public.custom_menus m on m.id = t.menu_id
                                         where m.active and public.station_of(v_cid) is not null
                                           and (t.kind = 'all_stations' or (t.kind = 'station' and t.ref_id = public.station_of(v_cid))))));
  end if;
  select coalesce(array_agg(id), '{}') into v_ids from public.menus_for(v_cid, p_place) id;
  return jsonb_build_object(
    'exclusive', v_own,
    'items', coalesce((select jsonb_agg(jsonb_build_object('id', i.id, 'price', coalesce(public.custom_price(i.id, v_cid, p_place), i.price)) order by i.sort, i.name_en)
      from public.menu_items i where i.active and i.id in (select ci.menu_item_id from public.custom_menu_items ci where ci.menu_id = any(v_ids))), '[]'::jsonb)
  );
end $$;

revoke execute on function public.staff_menus_for(uuid, uuid) from public, anon;
grant execute on function public.staff_menus_for(uuid, uuid) to authenticated;
