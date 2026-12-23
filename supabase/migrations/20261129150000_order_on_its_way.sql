-- Served orders always say they're on the way, never "pick it up at the counter".
create or replace function public.notify_order_change() returns trigger
language plpgsql security definer set search_path = public as $$
declare pl text[] := public.place_label(new.place_id);
begin
  if tg_op = 'INSERT' and new.status = 'new' then
    perform public.push_send(public.staff_push_messages(
      array['طلب جديد', 'New order'], array['من ' || pl[1], 'From ' || pl[2]], '/staff#orders', 'orders', false));
  elsif tg_op = 'UPDATE' and new.status is distinct from old.status then
    if new.status = 'accepted' then
      perform public.push_send(public.push_messages('order', new.id, array['طلبك اتأكد', 'Order confirmed'], array['بيتحضر دلوقتي', 'It''s being prepared now'], '/menu', 'order-' || new.id));
    elsif new.status = 'served' then
      perform public.push_send(public.push_messages('order', new.id,
        array['طلبك في الطريق ليك', 'The order is on its way to you'],
        case when new.place_id is null then array['هنجيبهولك', 'We''ll bring it over'] else array['هيوصلك ' || pl[1], 'Coming to ' || pl[2]] end, '/menu', 'order-' || new.id));
      perform public.expire_watches('order', new.id);
    elsif new.status = 'rejected' then
      perform public.push_send(public.push_messages('order', new.id, array['معرفناش نأكد طلبك', 'We couldn''t accept your order'], array['كلم الكاونتر لو محتاج حاجة', 'Ask at the counter if you need anything'], '/menu', 'order-' || new.id));
      perform public.expire_watches('order', new.id);
    end if;
  end if;
  return new;
end $$;
