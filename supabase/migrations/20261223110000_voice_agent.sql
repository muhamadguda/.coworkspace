-- Voice ordering agent (phase 1): owner switch (off by default), FAQ text, free-tier quota guard,
-- abuse limits, a log row per attempt and the owner's daily summary. Raw audio is never stored here.

alter table public.settings
  add column if not exists voice_enabled boolean not null default false,
  add column if not exists voice_faq text not null default '',
  add column if not exists voice_rpm int not null default 10,
  add column if not exists voice_rpd int not null default 500,
  add column if not exists voice_cap_usd numeric(8,2) not null default 1,
  add column if not exists voice_paused_until timestamptz,
  add column if not exists voice_quota_alert_on date;

alter table public.settings drop constraint if exists settings_voice_limits;
alter table public.settings add constraint settings_voice_limits check (
  length(voice_faq) <= 8000 and voice_rpm between 1 and 1000 and voice_rpd between 1 and 100000 and voice_cap_usd between 0 and 1000
);

-- Spoken names for an item ("لاتيه, لاتية, latte"), comma separated. Helps the model match speech to the menu.
alter table public.menu_items add column if not exists aliases text not null default '';
alter table public.menu_items drop constraint if exists menu_items_aliases_len;
alter table public.menu_items add constraint menu_items_aliases_len check (length(aliases) <= 300);

create table if not exists public.voice_log (
  id uuid primary key default gen_random_uuid(),
  at timestamptz not null default now(),
  kind text not null default 'menu' check (kind in ('menu', 'live', 'pad')),
  ip_hash text,
  phone text,
  place_id uuid references public.places(id) on delete set null,
  outcome text not null default 'started',
  intent text,
  transcript text,
  draft jsonb,
  flag text,
  model text,
  prompt_version text,
  latency_ms int,
  tokens_in int,
  tokens_out int,
  cost_usd numeric(10,6) not null default 0,
  error text,
  order_id uuid
);
create index if not exists voice_log_at on public.voice_log (at desc);
create index if not exists voice_log_ip on public.voice_log (ip_hash, at desc);
create index if not exists voice_log_phone on public.voice_log (phone, at desc) where phone is not null;

alter table public.voice_log enable row level security;
drop policy if exists owner_read on public.voice_log;
create policy owner_read on public.voice_log for select to authenticated using (public.is_owner());

-- Google resets free-tier daily quotas at midnight Pacific; our own cap and report use the Cairo day.
create or replace function public.voice_pacific_day_start() returns timestamptz
language sql stable set search_path = public as $$
  select date_trunc('day', now() at time zone 'America/Los_Angeles') at time zone 'America/Los_Angeles';
$$;

create or replace function public.voice_cairo_day_start() returns timestamptz
language sql stable set search_path = public as $$
  select date_trunc('day', now() at time zone 'Africa/Cairo') at time zone 'Africa/Cairo';
$$;

create or replace function public.voice_secret_ok(p_secret text) returns boolean
language sql stable security definer set search_path = public as $$
  select p_secret is not null and p_secret = (select push_secret from public.app_secrets where id = 1);
$$;

-- Why voice is unavailable right now, or null when it can take a request. Shared by the public status and the gate.
create or replace function public.voice_block_reason() returns text
language plpgsql stable security definer set search_path = public as $$
declare s public.settings;
begin
  select * into s from public.settings where id = 1;
  if not coalesce(s.voice_enabled, false) then return 'off'; end if;
  if s.voice_paused_until is not null and s.voice_paused_until > now() then return 'paused'; end if;
  if (select count(*) from public.voice_log where at >= public.voice_pacific_day_start()) >= s.voice_rpd then return 'quota'; end if;
  if s.voice_cap_usd > 0 and (select coalesce(sum(cost_usd), 0) from public.voice_log where at >= public.voice_cairo_day_start()) >= s.voice_cap_usd then return 'quota'; end if;
  return null;
end $$;

-- Public: should the menu page show the mic at all?
create or replace function public.voice_status() returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object('on', public.voice_block_reason() is null);
$$;

-- Server only (needs the shared secret): every check before a model call, then a log row to fill in later.
create or replace function public.voice_gate(p_secret text, p_kind text, p_ip_hash text, p_phone text, p_place uuid) returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare s public.settings; v_reason text; v_id uuid; v_phone text := nullif(left(coalesce(p_phone, ''), 20), '');
begin
  if not public.voice_secret_ok(p_secret) then raise exception 'forbidden'; end if;
  select * into s from public.settings where id = 1;
  v_reason := public.voice_block_reason();
  if v_reason is not null then return jsonb_build_object('ok', false, 'reason', v_reason); end if;
  -- Three abuse flags in a day block that IP or phone for 24 hours.
  if (select count(*) from public.voice_log where flag = 'abuse' and at > now() - interval '24 hours'
        and (ip_hash = p_ip_hash or (v_phone is not null and phone = v_phone))) >= 3 then
    return jsonb_build_object('ok', false, 'reason', 'blocked');
  end if;
  if v_phone is not null and (select count(*) from public.voice_log where phone = v_phone and at > now() - interval '1 hour') >= 10 then
    return jsonb_build_object('ok', false, 'reason', 'slow_down');
  end if;
  if (select count(*) from public.voice_log where ip_hash = p_ip_hash and at > now() - interval '1 hour') >= 20 then
    return jsonb_build_object('ok', false, 'reason', 'slow_down');
  end if;
  if (select count(*) from public.voice_log where at > now() - interval '1 minute') >= s.voice_rpm then
    return jsonb_build_object('ok', false, 'reason', 'busy');
  end if;
  insert into public.voice_log (kind, ip_hash, phone, place_id)
  values (case when p_kind in ('menu', 'live', 'pad') then p_kind else 'menu' end, left(p_ip_hash, 64), v_phone,
          (select id from public.places where id = p_place))
  returning id into v_id;
  return jsonb_build_object(
    'ok', true,
    'id', v_id,
    'faq', s.voice_faq,
    'aliases', coalesce((select jsonb_object_agg(id, aliases) from public.menu_items where aliases <> '' and active and archived_at is null), '{}'::jsonb)
  );
end $$;

-- Server only: fill in the log row; pause on repeated failures; tell the owner about abuse and a nearly used quota.
create or replace function public.voice_done(p_secret text, p_id uuid, p jsonb) returns void
language plpgsql volatile security definer set search_path = public as $$
declare s public.settings; v_flag text := nullif(p->>'flag', 'none'); v_outcome text := coalesce(p->>'outcome', 'ok'); v_used int; v_pday date;
begin
  if not public.voice_secret_ok(p_secret) then raise exception 'forbidden'; end if;
  update public.voice_log set
    outcome = left(v_outcome, 20),
    intent = left(p->>'intent', 20),
    transcript = left(p->>'transcript', 500),
    draft = case when jsonb_typeof(p->'draft') in ('array', 'object') then p->'draft' else null end,
    flag = left(v_flag, 20),
    model = left(p->>'model', 60),
    prompt_version = left(p->>'prompt_version', 20),
    latency_ms = least(greatest(coalesce((p->>'latency_ms')::int, 0), 0), 600000),
    tokens_in = greatest(coalesce((p->>'tokens_in')::int, 0), 0),
    tokens_out = greatest(coalesce((p->>'tokens_out')::int, 0), 0),
    cost_usd = least(greatest(coalesce((p->>'cost_usd')::numeric, 0), 0), 10),
    error = left(p->>'error', 300)
  where id = p_id and outcome = 'started';
  if not found then return; end if;

  select * into s from public.settings where id = 1;

  -- Three Google errors or quota refusals in 5 minutes: voice off for 10 minutes, so customers tap instead of waiting.
  if v_outcome in ('error', 'google_quota')
     and (select count(*) from public.voice_log where outcome in ('error', 'google_quota') and at > now() - interval '5 minutes') >= 3
     and (s.voice_paused_until is null or s.voice_paused_until < now()) then
    update public.settings set voice_paused_until = now() + interval '10 minutes' where id = 1;
    perform public.push_send(public.staff_push_messages(
      array['المساعد الصوتي متوقف ١٠ دقايق', 'Voice ordering paused for 10 minutes'],
      array['جوجل رفض أو وقع أكتر من مرة. الطلب باللمس شغال عادي.', 'Google failed or refused several times. Tap ordering works as usual.'],
      '/staff#settings', 'voice-paused', true));
  end if;

  -- Abuse: at most one push every 30 minutes.
  if v_flag = 'abuse' and not exists (select 1 from public.voice_log where flag = 'abuse' and id <> p_id and at > now() - interval '30 minutes') then
    perform public.push_send(public.staff_push_messages(
      array['محاولة إساءة في الطلب الصوتي', 'Voice ordering: abuse flagged'],
      array[left(coalesce(p->>'transcript', ''), 120), left(coalesce(p->>'transcript', ''), 120)],
      '/staff#settings', 'voice-abuse', true));
  end if;

  -- 80% of the free daily quota: one push per Pacific day.
  v_pday := (now() at time zone 'America/Los_Angeles')::date;
  select count(*) into v_used from public.voice_log where at >= public.voice_pacific_day_start();
  if v_used >= ceil(s.voice_rpd * 0.8) and s.voice_quota_alert_on is distinct from v_pday then
    update public.settings set voice_quota_alert_on = v_pday where id = 1;
    perform public.push_send(public.staff_push_messages(
      array['المساعد الصوتي قرب يخلص حصة اليوم', 'Voice ordering near today''s limit'],
      array[format('%s من %s طلب النهارده', v_used, s.voice_rpd), format('%s of %s requests today', v_used, s.voice_rpd)],
      '/staff#settings', 'voice-quota', true));
  end if;
end $$;

-- The customer's app links a sent order to the voice attempt that drafted it (cost per sent voice order).
create or replace function public.voice_mark_sent(p_request uuid, p_order uuid) returns void
language sql volatile security definer set search_path = public as $$
  update public.voice_log v set order_id = p_order
  where v.id = p_request and v.order_id is null and v.at > now() - interval '30 minutes'
    and exists (select 1 from public.orders o where o.id = p_order and o.created_at > now() - interval '30 minutes');
$$;

-- Owner: today's voice use, spend, quota and flags.
create or replace function public.owner_voice_summary() returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare s public.settings; v_day timestamptz := public.voice_cairo_day_start(); v_cost numeric; v_sent int;
begin
  if not public.is_owner() then raise exception 'not_owner'; end if;
  select * into s from public.settings where id = 1;
  select coalesce(sum(cost_usd), 0), count(distinct order_id) into v_cost, v_sent from public.voice_log where at >= v_day;
  return jsonb_build_object(
    'attempts', (select count(*) from public.voice_log where at >= v_day),
    'ok', (select count(*) from public.voice_log where at >= v_day and outcome = 'ok'),
    'failed', (select count(*) from public.voice_log where at >= v_day and outcome not in ('ok', 'started', 'empty')),
    'sent_orders', v_sent,
    'cost_usd', round(v_cost, 4),
    'cost_per_order_usd', case when v_sent > 0 then round(v_cost / v_sent, 4) else null end,
    'quota_used', (select count(*) from public.voice_log where at >= public.voice_pacific_day_start()),
    'quota', s.voice_rpd,
    'paused_until', s.voice_paused_until,
    'status', coalesce(public.voice_block_reason(), 'on'),
    'flags', coalesce((select jsonb_agg(f order by f.at desc) from (
      select v.at, v.flag, v.transcript, coalesce(p.name_en, '') as place_en, coalesce(p.name_ar, '') as place_ar
      from public.voice_log v left join public.places p on p.id = v.place_id
      where v.flag is not null and v.at > now() - interval '24 hours' order by v.at desc limit 50) f), '[]'::jsonb)
  );
end $$;

revoke execute on function public.voice_secret_ok(text) from public, anon, authenticated;
revoke execute on function public.voice_block_reason() from public, anon, authenticated;
revoke execute on function public.voice_pacific_day_start() from public, anon, authenticated;
revoke execute on function public.voice_cairo_day_start() from public, anon, authenticated;
grant execute on function public.voice_status() to anon, authenticated;
grant execute on function public.voice_gate(text, text, text, text, uuid) to anon, authenticated;
grant execute on function public.voice_done(text, uuid, jsonb) to anon, authenticated;
grant execute on function public.voice_mark_sent(uuid, uuid) to anon, authenticated;
revoke execute on function public.owner_voice_summary() from public, anon;
grant execute on function public.owner_voice_summary() to authenticated;
