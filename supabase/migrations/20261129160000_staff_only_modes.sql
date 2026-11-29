-- Some modes (PlayStation) are booked by staff only: hidden from the customer booking page and refused by customer_book2.
alter table public.room_modes add column if not exists staff_only boolean not null default false;
update public.room_modes set staff_only = true where name_en ilike '%playstation%';

-- Add staff_only to the modes in public_catalog2 by patching its current body (prod and repo bodies differ).
do $$
declare d text := pg_get_functiondef('public.public_catalog2()'::regprocedure);
begin
  if position('staff_only' in d) = 0 then
    execute replace(d, '''place_scope'', m.place_scope)', '''place_scope'', m.place_scope, ''staff_only'', m.staff_only)');
  end if;
end $$;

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
