-- The two gaps left after the Dec 12 security fixes.
--
-- Apply AFTER the app from the same change is live: the new app calls customer_book3 and
-- customer_event_signup2 and falls back to the old names until this runs.
--
-- 1. Room bookings and event sign-ups: a phone that already belongs to a customer needs that
--    customer's code, exactly like ordering. A new phone still needs nothing and gets a code.
--    The old entry points stay for old app copies: they work for new phones and answer
--    "code_required" for known ones.
-- 2. Old 4-digit codes are replaced by new 6-digit codes, and only 6-digit codes are allowed from now on.
--    The counter and receipts show the new code; a customer's saved 4-digit code stops working.
-- Also: a wrong code on "cancel my event seat" is now really counted (it used to be rolled back).

-- ------------------------------------------------------------------ shared check

-- null = go ahead. Otherwise the {"error": ...} to return (returned, not raised, so a wrong try stays counted).
create or replace function public.customer_prove(p_phone text, p_code text)
 returns jsonb
 language plpgsql
 set search_path to 'public'
as $function$
declare v_phone text := public.normalize_phone(p_phone); v_code text := nullif(trim(coalesce(p_code, '')), '');
  v_key text := 'bill:' || public.normalize_phone(p_phone);
begin
  if v_code is null and not exists (select 1 from public.customers where phone = v_phone) then return null; end if;
  if v_phone !~ '^[0-9]{8,15}$' then return jsonb_build_object('error', 'customer_not_found'); end if;
  if not public.throttle_check(v_key) then return jsonb_build_object('error', 'too_many_attempts'); end if;
  if v_code is null then return jsonb_build_object('error', 'code_required'); end if;
  if not exists (select 1 from public.customers where phone = v_phone and code = v_code and not is_account) then
    insert into public.lookup_attempts (key, ok) values (v_key, false);
    return jsonb_build_object('error', 'customer_not_found');
  end if;
  return null;
end $function$;

revoke all on function public.customer_prove(text, text) from public, anon, authenticated;

-- ------------------------------------------------------------------ 1. bookings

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
  r := public.customer_prove(p_phone, p_code);
  if r is not null then return r; end if;
  r := public.customer_book(p_phone, p_name, p_place_id, p_mode_id, p_starts_at, case when coalesce(p_open, false) then 720 else p_duration end, p_group_size, p_note);
  if coalesce(p_open, false) then update public.bookings set open_ended = true where id = (r->>'booking_id')::uuid; end if;
  return r;
end $function$;

revoke all on function public.customer_book3(text, text, text, uuid, uuid, timestamp with time zone, integer, boolean, integer, text) from public;
grant execute on function public.customer_book3(text, text, text, uuid, uuid, timestamp with time zone, integer, boolean, integer, text) to anon, authenticated;

-- Old app copies: no code, so only new phones get through.
create or replace function public.customer_book2(p_phone text, p_name text, p_place_id uuid, p_mode_id uuid, p_starts_at timestamp with time zone, p_duration integer, p_open boolean, p_group_size integer, p_note text)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
begin
  return public.customer_book3(p_phone, null, p_name, p_place_id, p_mode_id, p_starts_at, p_duration, p_open, p_group_size, p_note);
end $function$;

-- ------------------------------------------------------------------ 1. event sign-ups

create or replace function public.customer_event_signup2(p_event uuid, p_phone text, p_code text, p_name text, p_seats integer, p_note text, p_offers boolean)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare e public.events; v_cust jsonb; v_cid uuid; v_taken int; v_prev int; v_new boolean; v_err jsonb;
begin
  if p_seats is null or p_seats < 1 or p_seats > 10 then raise exception 'bad_seats'; end if;
  select * into e from public.events where id = p_event and active for update;
  if not found or coalesce(e.ends_at, e.starts_at + interval '3 hours') < now() then raise exception 'not_found'; end if;
  if (select count(*) from public.event_signups where updated_at > now() - interval '1 minute') >= 30 then raise exception 'too_many_attempts'; end if;
  if coalesce(trim(p_name), '') = '' then raise exception 'name_required'; end if;
  v_err := public.customer_prove(p_phone, p_code);
  if v_err is not null then return v_err; end if;
  v_cust := public.find_or_create_customer(p_phone, null, p_name, true);
  v_cid := (v_cust->>'id')::uuid;
  select seats into v_prev from public.event_signups where event_id = e.id and customer_id = v_cid and status in ('going', 'attended');
  v_new := v_prev is null;
  if e.capacity is not null then
    v_taken := public.event_seats_taken(e.id) - coalesce(v_prev, 0);
    if v_taken + p_seats > e.capacity then raise exception 'event_full'; end if;
  end if;
  insert into public.event_signups (event_id, customer_id, seats, note, status)
  values (e.id, v_cid, p_seats, left(coalesce(p_note, ''), 300), 'going')
  on conflict (event_id, customer_id) do update set seats = excluded.seats, note = excluded.note, status = 'going', updated_at = now();
  if coalesce(p_offers, false) then
    update public.customers set offers_opt_in = true, offers_opt_in_at = now() where id = v_cid and not offers_opt_in;
  end if;
  if v_new then
    perform public.push_send(public.staff_push_messages(array['تسجيل في ' || e.title_ar, 'Sign-up: ' || e.title_en],
      array[coalesce(nullif(v_cust->>'name', ''), 'ضيف') || ' · ' || p_seats, coalesce(nullif(v_cust->>'name', ''), 'Guest') || ' · ' || p_seats],
      '/staff#events', 'event-' || e.id, true));
  end if;
  return jsonb_build_object('ok', true, 'updated', not v_new, 'customer_code', v_cust->>'code',
    'seats_left', case when e.capacity is null then null else greatest(0, e.capacity - public.event_seats_taken(e.id)) end);
end $function$;

revoke all on function public.customer_event_signup2(uuid, text, text, text, integer, text, boolean) from public;
grant execute on function public.customer_event_signup2(uuid, text, text, text, integer, text, boolean) to anon, authenticated;

create or replace function public.customer_event_signup(p_event uuid, p_phone text, p_name text, p_seats integer, p_note text, p_offers boolean)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
begin
  return public.customer_event_signup2(p_event, p_phone, null, p_name, p_seats, p_note, p_offers);
end $function$;

-- Wrong codes here used to be raised, which rolled the count back.
create or replace function public.customer_event_cancel(p_event uuid, p_phone text, p_code text)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare v_key text := 'bill:' || public.normalize_phone(p_phone); c public.customers; e public.events;
begin
  if not public.throttle_check(v_key) then return jsonb_build_object('error', 'too_many_attempts'); end if;
  select * into c from public.customers where phone = public.normalize_phone(p_phone) and code = trim(coalesce(p_code, '')) and not is_account;
  if not found then
    insert into public.lookup_attempts (key, ok) values (v_key, false);
    return jsonb_build_object('error', 'customer_not_found');
  end if;
  select * into e from public.events where id = p_event;
  if not found then raise exception 'not_found'; end if;
  update public.event_signups set status = 'cancelled', updated_at = now() where event_id = p_event and customer_id = c.id and status = 'going';
  if not found then raise exception 'not_found'; end if;
  perform public.push_send(public.staff_push_messages(array['إلغاء تسجيل: ' || e.title_ar, 'Cancelled: ' || e.title_en],
    array[coalesce(nullif(c.name, ''), c.phone), coalesce(nullif(c.name, ''), c.phone)], '/staff#events', 'event-' || e.id, true));
  return jsonb_build_object('ok', true, 'seats_left', case when e.capacity is null then null else greatest(0, e.capacity - public.event_seats_taken(e.id)) end);
end $function$;

-- ------------------------------------------------------------------ 2. retire short codes

do $codes$
declare r record;
begin
  -- One at a time, so each new code is checked against the ones just given out.
  for r in select id from public.customers where code !~ '^[0-9]{6}$' loop
    update public.customers set code = public.gen_customer_code() where id = r.id;
  end loop;
end $codes$;

alter table public.customers drop constraint if exists customers_code_check;
alter table public.customers add constraint customers_code_check check (code ~ '^[0-9]{6}$');
