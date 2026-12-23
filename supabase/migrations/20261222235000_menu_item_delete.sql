-- Owner can delete a menu item.
-- An item no bill or stock log ever used is removed for good (its custom-menu links and recipe go with it).
-- An item that was sold or stock-counted is archived instead, so old bills, reports and stock history keep it:
-- hidden everywhere (active = false), off every custom menu, no longer counted, and never shown again.
-- Additive only.

alter table public.menu_items add column archived_at timestamptz;
alter table public.menu_items add constraint menu_items_archived_hidden check (archived_at is null or not active);

create or replace function public.delete_menu_item(p_id uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare m public.menu_items;
begin
  if not public.is_owner() then raise exception 'not_owner'; end if;
  select * into m from public.menu_items where id = p_id and archived_at is null for update;
  if not found then return jsonb_build_object('error', 'not_found'); end if;

  if exists (select 1 from public.order_items where menu_item_id = p_id)
     or exists (select 1 from public.stock_moves where menu_item_id = p_id) then
    update public.menu_items set archived_at = now(), active = false, available = false, track_stock = false where id = p_id;
    delete from public.custom_menu_items where menu_item_id = p_id;
    perform public.audit('menu_item_archived', 'menu_items', p_id::text, jsonb_build_object('name_ar', m.name_ar, 'name_en', m.name_en));
    return jsonb_build_object('ok', true, 'mode', 'archived');
  end if;

  delete from public.menu_items where id = p_id;
  perform public.audit('menu_item_deleted', 'menu_items', p_id::text, jsonb_build_object('name_ar', m.name_ar, 'name_en', m.name_en));
  return jsonb_build_object('ok', true, 'mode', 'deleted');
end $$;

revoke all on function public.delete_menu_item(uuid) from public, anon;
grant execute on function public.delete_menu_item(uuid) to authenticated;
