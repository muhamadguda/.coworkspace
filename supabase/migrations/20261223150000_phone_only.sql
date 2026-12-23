-- Phone-only sign-in for customers (Dec 23). The code stays, but a customer rarely has to type it.
-- Each browser gets a random device id, plus a soft fingerprint of the phone it runs on. A known
-- phone number hands this browser its code when nothing points to someone else:
--   * a device already tied to this customer: yes
--   * a device tied to another customer (Mohamed logged out, then typed Hamza's number): code needed
--   * a new device whose fingerprint was seen with another customer, not this one: code needed
--   * customers who can run up money on an account (station members, pay-later limit): code needed
--   * otherwise: yes, and the device is tied to this customer
-- A correct code always ties the device. Limits stop anyone from collecting codes in bulk.

create table if not exists public.customer_devices (
  device_id text primary key check (device_id ~ '^[A-Za-z0-9-]{16,64}$'),
  customer_id uuid not null references public.customers(id) on delete cascade,
  fp text check (fp is null or fp ~ '^[a-f0-9]{16,64}$'),
  created_at timestamptz not null default now(),
  last_seen timestamptz not null default now()
);
create index if not exists customer_devices_customer_idx on public.customer_devices (customer_id);
create index if not exists customer_devices_fp_idx on public.customer_devices (fp);
alter table public.customer_devices enable row level security;
-- No policies: only the function below reads or writes it.

create table if not exists public.device_pass_log (
  at timestamptz not null default now(),
  ip text not null default '',
  customer_id uuid,
  granted boolean not null
);
create index if not exists device_pass_log_ip_idx on public.device_pass_log (ip, at);
alter table public.device_pass_log enable row level security;
revoke all on public.customer_devices, public.device_pass_log from anon, authenticated;

create or replace function public.customer_device_pass(p_phone text, p_code text, p_device text, p_fp text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_phone text := public.normalize_phone(p_phone);
  v_code text := nullif(trim(coalesce(p_code, '')), '');
  v_fp text := case when coalesce(p_fp, '') ~ '^[a-f0-9]{16,64}$' then p_fp end;
  v_key text := 'bill:' || public.normalize_phone(p_phone);
  v_h json := coalesce(nullif(current_setting('request.headers', true), ''), '{}')::json;
  v_ip text := left(coalesce(nullif(v_h->>'cf-connecting-ip', ''), nullif(v_h->>'x-real-ip', ''), nullif(trim(split_part(coalesce(v_h->>'x-forwarded-for', ''), ',', 1)), ''), ''), 64);
  c public.customers; v_dev uuid;
begin
  if v_phone !~ '^[0-9]{8,15}$' or coalesce(p_device, '') !~ '^[A-Za-z0-9-]{16,64}$' then return jsonb_build_object('error', 'bad_request'); end if;
  select * into c from public.customers where phone = v_phone and not is_account;
  -- A new number: nothing to tie yet. Their first order or booking makes the account.
  if not found then return jsonb_build_object('known', false); end if;

  select customer_id into v_dev from public.customer_devices where device_id = p_device;

  if v_code is not null then
    if not public.throttle_check(v_key) then return jsonb_build_object('error', 'too_many_attempts'); end if;
    if c.code is distinct from v_code then
      insert into public.lookup_attempts (key, ok) values (v_key, false);
      return jsonb_build_object('error', 'customer_not_found');
    end if;
  else
    if v_dev is distinct from c.id then
      if v_dev is not null then return jsonb_build_object('error', 'code_required', 'why', 'device'); end if;
      if v_fp is not null
         and exists (select 1 from public.customer_devices where fp = v_fp and customer_id <> c.id and last_seen > now() - interval '180 days')
         and not exists (select 1 from public.customer_devices where fp = v_fp and customer_id = c.id) then
        return jsonb_build_object('error', 'code_required', 'why', 'fingerprint');
      end if;
      if exists (select 1 from public.station_members where customer_id = c.id) or coalesce(c.debt_limit, 0) > 0 then
        return jsonb_build_object('error', 'code_required', 'why', 'account');
      end if;
      -- No bulk collecting: 3 new devices per number a day, and 30 an hour per network (the venue's Wi-Fi is one network).
      if (select count(*) from public.customer_devices where customer_id = c.id and created_at > now() - interval '1 day') >= 3
         or (v_ip <> '' and (select count(*) from public.device_pass_log where ip = v_ip and granted and at > now() - interval '1 hour') >= 30) then
        return jsonb_build_object('error', 'code_required', 'why', 'limit');
      end if;
      insert into public.device_pass_log (ip, customer_id, granted) values (v_ip, c.id, true);
      delete from public.device_pass_log where at < now() - interval '7 days';
    end if;
  end if;

  -- Tie this device to them (a correct code also moves a device from someone else).
  insert into public.customer_devices (device_id, customer_id, fp) values (p_device, c.id, v_fp)
  on conflict (device_id) do update set customer_id = excluded.customer_id, fp = coalesce(excluded.fp, customer_devices.fp), last_seen = now();
  return jsonb_build_object('known', true, 'code', c.code, 'name', c.name);
end $$;
revoke all on function public.customer_device_pass(text, text, text, text) from public;
grant execute on function public.customer_device_pass(text, text, text, text) to anon, authenticated;
