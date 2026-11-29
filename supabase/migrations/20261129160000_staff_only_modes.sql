-- Some modes (PlayStation) are booked by staff only: hidden from the customer booking page and refused by customer_book2.
alter table public.room_modes add column if not exists staff_only boolean not null default false;
update public.room_modes set staff_only = true where name_en ilike '%playstation%';

create or replace function public.public_catalog2() returns jsonb
language sql stable security definer set search_path = public as $$
  select public.public_catalog() || jsonb_build_object(
    'modes', coalesce((select jsonb_agg(jsonb_build_object('id', m.id, 'name_ar', m.name_ar, 'name_en', m.name_en, 'hourly_rate', m.hourly_rate, 'sort', m.sort, 'place_scope', m.place_scope, 'staff_only', m.staff_only) order by m.sort)
      from public.room_modes m where m.active), '[]'::jsonb),
    'bundle_plans', coalesce((select jsonb_agg(jsonb_build_object('id', b.id, 'name_ar', b.name_ar, 'name_en', b.name_en, 'hours', b.hours,
        'price', b.price, 'valid_days', b.valid_days, 'mode_id', b.mode_id, 'unlimited', b.unlimited, 'place_kind', b.place_kind) order by b.unlimited, b.sort, b.hours)
      from public.bundle_plans b where b.active), '[]'::jsonb),
    'review_url', (select google_review_url from public.settings where id = 1),
    'loyalty', (select jsonb_build_object('every', loyalty_every, 'reward_minutes', loyalty_reward_minutes) from public.settings where id = 1),
    'happy_hours', public.happy_hours_json(),
    'areas', coalesce((select jsonb_agg(jsonb_build_object('id', p.id, 'capacity', p.capacity,
        'occupied', (select count(*) from public.room_sessions s where s.place_id = p.id and s.status = 'active')) order by p.sort)
      from public.places p where p.kind = 'area' and p.active), '[]'::jsonb),
    'events', public.public_events());
$$;

create or replace function public.customer_book2(p_phone text, p_name text, p_place_id uuid, p_mode_id uuid, p_starts_at timestamptz, p_duration integer, p_open boolean, p_group_size integer, p_note text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare r jsonb;
begin
  if exists (select 1 from public.room_modes where id = p_mode_id and staff_only) then
    raise exception 'staff_only_mode';
  end if;
  r := public.customer_book(p_phone, p_name, p_place_id, p_mode_id, p_starts_at, case when coalesce(p_open, false) then 720 else p_duration end, p_group_size, p_note);
  if coalesce(p_open, false) then update public.bookings set open_ended = true where id = (r->>'booking_id')::uuid; end if;
  return r;
end $$;
