-- Voice ordering: bot layer first, model only on a miss. Each attempt records its path
-- ('bot', 'ai_text', 'ai_audio'); Google's free quota and the per-minute limit count model calls only.
-- Nudges (one at most per reply) can be turned off by the owner; "goes well with" comes from real orders.

alter table public.voice_log add column if not exists path text;
alter table public.settings add column if not exists voice_nudges boolean not null default true;

create or replace function public.voice_block_reason() returns text
language plpgsql stable security definer set search_path = public as $$
declare s public.settings;
begin
  select * into s from public.settings where id = 1;
  if not coalesce(s.voice_enabled, false) then return 'off'; end if;
  if s.voice_paused_until is not null and s.voice_paused_until > now() then return 'paused'; end if;
  if (select count(*) from public.voice_log where at >= public.voice_pacific_day_start() and path is distinct from 'bot') >= s.voice_rpd then return 'quota'; end if;
  if s.voice_cap_usd > 0 and (select coalesce(sum(cost_usd), 0) from public.voice_log where at >= public.voice_cairo_day_start()) >= s.voice_cap_usd then return 'quota'; end if;
  return null;
end $$;

-- Same checks as before; the per-minute limit now counts model calls only, and the reply says whether nudges are on.
create or replace function public.voice_gate(p_secret text, p_kind text, p_ip_hash text, p_phone text, p_place uuid) returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare s public.settings; v_reason text; v_id uuid; v_phone text := nullif(left(coalesce(p_phone, ''), 20), '');
begin
  if not public.voice_secret_ok(p_secret) then raise exception 'forbidden'; end if;
  select * into s from public.settings where id = 1;
  v_reason := public.voice_block_reason();
  if v_reason is not null then return jsonb_build_object('ok', false, 'reason', v_reason); end if;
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
  if (select count(*) from public.voice_log where at > now() - interval '1 minute' and path is distinct from 'bot') >= s.voice_rpm then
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
    'nudges', s.voice_nudges,
    'aliases', coalesce((select jsonb_object_agg(id, aliases) from public.menu_items where aliases <> '' and active and archived_at is null), '{}'::jsonb)
  );
end $$;

-- Record the path on top of everything voice_done already does.
create or replace function public.voice_set_path(p_secret text, p_id uuid, p_path text) returns void
language plpgsql volatile security definer set search_path = public as $$
begin
  if not public.voice_secret_ok(p_secret) then raise exception 'forbidden'; end if;
  update public.voice_log set path = case when p_path in ('bot', 'ai_text', 'ai_audio', 'live') then p_path else null end where id = p_id;
end $$;

-- "Goes well with": for each item, the items most often on the same order in the last 60 days (cancelled lines left out).
-- Item ids and counts only; nothing about who ordered.
create or replace function public.voice_pairings(p_items uuid[]) returns jsonb
language sql stable security definer set search_path = public as $$
  with mine as (select unnest(p_items[1:10]) as item_id),
  pairs as (
    select a.menu_item_id as item_id, b.menu_item_id as other_id, count(distinct a.order_id) as n
    from public.order_items a
    join public.order_items b on b.order_id = a.order_id and b.menu_item_id <> a.menu_item_id
    join public.orders o on o.id = a.order_id
    where a.menu_item_id in (select item_id from mine) and a.voided_at is null and b.voided_at is null
      and o.created_at > now() - interval '60 days' and o.status not in ('cancelled', 'rejected')
    group by 1, 2
    having count(distinct a.order_id) >= 2
  ),
  ranked as (select item_id, other_id, row_number() over (partition by item_id order by n desc, other_id) as r from pairs)
  select coalesce(jsonb_object_agg(item_id, others), '{}'::jsonb)
  from (select item_id, jsonb_agg(other_id order by r) as others from ranked where r <= 3 group by item_id) x;
$$;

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
    'quota_used', (select count(*) from public.voice_log where at >= public.voice_pacific_day_start() and path is distinct from 'bot'),
    'quota', s.voice_rpd,
    'paused_until', s.voice_paused_until,
    'status', coalesce(public.voice_block_reason(), 'on'),
    'by_path', coalesce((select jsonb_object_agg(p, jsonb_build_object('n', n, 'cost_usd', round(c, 4))) from (
      select coalesce(path, 'unknown') as p, count(*) as n, coalesce(sum(cost_usd), 0) as c
      from public.voice_log where at >= v_day group by 1) x), '{}'::jsonb),
    'flags', coalesce((select jsonb_agg(f order by f.at desc) from (
      select v.at, v.flag, v.transcript, coalesce(p.name_en, '') as place_en, coalesce(p.name_ar, '') as place_ar
      from public.voice_log v left join public.places p on p.id = v.place_id
      where v.flag is not null and v.at > now() - interval '24 hours' order by v.at desc limit 50) f), '[]'::jsonb)
  );
end $$;

revoke execute on function public.voice_block_reason() from public, anon, authenticated;
grant execute on function public.voice_gate(text, text, text, text, uuid) to anon, authenticated;
grant execute on function public.voice_set_path(text, uuid, text) to anon, authenticated;
grant execute on function public.voice_pairings(uuid[]) to anon, authenticated;
revoke execute on function public.owner_voice_summary() from public, anon;
grant execute on function public.owner_voice_summary() to authenticated;
