-- Booking from the chat (Dot), Dec 23.
-- 1. Shop hours. open_time/close_time in Cairo time; both empty = open all day. A close at or before the
--    open means the shop closes after midnight. Customer bookings must start, and (unless open-ended) end,
--    inside one opening. Staff can still book any time.
-- 2. A database lock: two confirmed bookings of one room can never overlap, even when two staff confirm
--    at the same moment. The checks in booking_overlaps() stay; this is the last line.

alter table public.settings
  add column if not exists open_time time,
  add column if not exists close_time time;

-- 1. Inside the shop's hours? p_minutes = 0 checks the start only (open-ended bookings).
create or replace function public.booking_in_hours(p_start timestamptz, p_minutes integer)
returns boolean language sql stable set search_path = public as $$
  with s as (select open_time o, close_time c from public.settings where id = 1),
       t as (select (p_start at time zone 'Africa/Cairo') st, (p_start at time zone 'Africa/Cairo') + make_interval(mins => greatest(p_minutes, 0)) en)
  select case
    when s.o is null or s.c is null or s.o = s.c then true
    else exists (
      select 1 from generate_series(-1, 0) d,
        lateral (select (t.st::date + d) + s.o w_open, (t.st::date + d + case when s.c <= s.o then 1 else 0 end) + s.c w_close) w
      where t.st >= w.w_open and t.en <= w.w_close)
  end
  from s, t;
$$;
grant execute on function public.booking_in_hours(timestamptz, integer) to anon, authenticated;

create or replace function public.customer_book3(p_phone text, p_code text, p_name text, p_place_id uuid, p_mode_id uuid, p_starts_at timestamp with time zone, p_duration integer, p_open boolean, p_group_size integer, p_note text)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare r jsonb;
begin
  if exists (select 1 from public.room_modes where id = p_mode_id and staff_only) then
    raise exception 'staff_only_mode';
  end if;
  if not public.booking_in_hours(p_starts_at, case when coalesce(p_open, false) then 0 else coalesce(p_duration, 0) end) then
    raise exception 'closed_hours';
  end if;
  r := public.customer_prove(p_phone, p_code);
  if r is not null then return r; end if;
  r := public.customer_book(p_phone, p_name, p_place_id, p_mode_id, p_starts_at, case when coalesce(p_open, false) then 720 else p_duration end, p_group_size, p_note);
  if coalesce(p_open, false) then update public.bookings set open_ended = true where id = (r->>'booking_id')::uuid; end if;
  return r;
end $function$;
revoke all on function public.customer_book3(text, text, text, uuid, uuid, timestamp with time zone, integer, boolean, integer, text) from public;
grant execute on function public.customer_book3(text, text, text, uuid, uuid, timestamp with time zone, integer, boolean, integer, text) to anon, authenticated;

-- The hours go out with the public catalog, so the chat and the Book tab can say them.
create or replace function public.public_catalog()
 returns jsonb
 language sql
 stable security definer
 set search_path to 'public'
as $function$
  select jsonb_build_object(
    'settings', (select jsonb_build_object('venue_name', venue_name, 'venue_address', venue_address, 'venue_whatsapp', venue_whatsapp,
        'min_session_minutes', min_session_minutes, 'billing_step_minutes', billing_step_minutes, 'grace_minutes', grace_minutes,
        'day_rollover_hour', day_rollover_hour,
        'open_time', to_char(open_time, 'HH24:MI'), 'close_time', to_char(close_time, 'HH24:MI')) from public.settings where id = 1),
    'categories', coalesce((select jsonb_agg(to_jsonb(c) order by c.sort, c.name_en) from public.menu_categories c where c.active), '[]'::jsonb),
    'items', coalesce((select jsonb_agg(jsonb_build_object('id', i.id, 'category_id', i.category_id, 'name_ar', i.name_ar, 'name_en', i.name_en,
        'desc_ar', i.desc_ar, 'desc_en', i.desc_en, 'price', i.price, 'image_url', i.image_url, 'options', i.options,
        'available', i.available, 'sort', i.sort) order by i.sort, i.name_en)
        from public.menu_items i join public.menu_categories c on c.id = i.category_id where i.active and i.public and c.active), '[]'::jsonb),
    'modes', coalesce((select jsonb_agg(jsonb_build_object('id', m.id, 'name_ar', m.name_ar, 'name_en', m.name_en, 'hourly_rate', m.hourly_rate, 'sort', m.sort) order by m.sort)
        from public.room_modes m where m.active), '[]'::jsonb),
    'places', coalesce((select jsonb_agg(jsonb_build_object('id', p.id, 'kind', p.kind, 'name_ar', p.name_ar, 'name_en', p.name_en, 'sort', p.sort,
        'busy', case when p.kind = 'room'
                     then exists (select 1 from public.room_sessions s where s.place_id = p.id and s.status = 'active')
                     else exists (select 1 from public.bills b where b.place_id = p.id and b.status = 'open') end) order by p.kind, p.sort)
        from public.places p where p.active), '[]'::jsonb),
    'mode_prices', coalesce((select jsonb_agg(to_jsonb(x)) from public.room_mode_prices x), '[]'::jsonb),
    'schedule', coalesce((select jsonb_agg(jsonb_build_object('place_id', b.place_id, 'starts_at', b.starts_at, 'duration_minutes', b.duration_minutes) order by b.starts_at)
        from public.bookings b where b.status = 'confirmed' and b.starts_at + make_interval(mins => b.duration_minutes) > now()
          and b.starts_at < now() + interval '14 days'), '[]'::jsonb)
  );
$function$;

-- 2. The lock. ends_at is kept by a trigger, because an index can't add minutes to a time itself.
create extension if not exists btree_gist with schema extensions;
alter table public.bookings add column if not exists ends_at timestamptz;
update public.bookings set ends_at = starts_at + make_interval(mins => duration_minutes) where ends_at is distinct from starts_at + make_interval(mins => duration_minutes);

create or replace function public.bookings_set_end() returns trigger
language plpgsql set search_path = public as $$
begin
  new.ends_at := new.starts_at + make_interval(mins => new.duration_minutes);
  return new;
end $$;
drop trigger if exists bookings_set_end on public.bookings;
create trigger bookings_set_end before insert or update of starts_at, duration_minutes, ends_at on public.bookings
  for each row execute function public.bookings_set_end();
alter table public.bookings alter column ends_at set not null;

alter table public.bookings drop constraint if exists bookings_no_overlap;
alter table public.bookings add constraint bookings_no_overlap
  exclude using gist (place_id extensions.gist_uuid_ops with =, tstzrange(starts_at, ends_at) with &&)
  where (status = 'confirmed');
