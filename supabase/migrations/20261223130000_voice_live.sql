-- Voice ordering, phase 2: live two-way talk (Gemini Live). A second owner switch, off by default,
-- because a live call costs more than push-to-talk; and a cap on how long one call may run.

alter table public.settings
  add column if not exists voice_live_enabled boolean not null default false,
  add column if not exists voice_live_seconds int not null default 180;
alter table public.settings drop constraint if exists settings_voice_live_seconds;
alter table public.settings add constraint settings_voice_live_seconds check (voice_live_seconds between 30 and 900);

-- Public: show the mic? And the live talk button?
create or replace function public.voice_status() returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'on', public.voice_block_reason() is null,
    'live', public.voice_block_reason() is null and coalesce((select voice_live_enabled from public.settings where id = 1), false),
    'live_seconds', (select voice_live_seconds from public.settings where id = 1)
  );
$$;

grant execute on function public.voice_status() to anon, authenticated;

-- Same gate; a live call also needs the live switch, and one phone or network gets at most 5 calls an hour.
create or replace function public.voice_gate(p_secret text, p_kind text, p_ip_hash text, p_phone text, p_place uuid) returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare s public.settings; v_reason text; v_id uuid; v_phone text := nullif(left(coalesce(p_phone, ''), 20), '');
begin
  if not public.voice_secret_ok(p_secret) then raise exception 'forbidden'; end if;
  select * into s from public.settings where id = 1;
  v_reason := public.voice_block_reason();
  if v_reason is not null then return jsonb_build_object('ok', false, 'reason', v_reason); end if;
  if p_kind = 'live' and not coalesce(s.voice_live_enabled, false) then return jsonb_build_object('ok', false, 'reason', 'off'); end if;
  if (select count(*) from public.voice_log where flag = 'abuse' and at > now() - interval '24 hours'
        and (ip_hash = p_ip_hash or (v_phone is not null and phone = v_phone))) >= 3 then
    return jsonb_build_object('ok', false, 'reason', 'blocked');
  end if;
  -- Same hourly limits as the chat change (20261223125000): model calls apart from free rule answers.
  if v_phone is not null and (
       (select count(*) from public.voice_log where phone = v_phone and at > now() - interval '1 hour' and path is distinct from 'bot') >= 15
    or (select count(*) from public.voice_log where phone = v_phone and at > now() - interval '1 hour') >= 60) then
    return jsonb_build_object('ok', false, 'reason', 'slow_down');
  end if;
  if (select count(*) from public.voice_log where ip_hash = p_ip_hash and at > now() - interval '1 hour' and path is distinct from 'bot') >= 40
     or (select count(*) from public.voice_log where ip_hash = p_ip_hash and at > now() - interval '1 hour') >= 200 then
    return jsonb_build_object('ok', false, 'reason', 'slow_down');
  end if;
  if p_kind = 'live' and (select count(*) from public.voice_log where kind = 'live' and at > now() - interval '1 hour'
        and (ip_hash = p_ip_hash or (v_phone is not null and phone = v_phone))) >= 5 then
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
    'live_seconds', s.voice_live_seconds,
    'aliases', coalesce((select jsonb_object_agg(id, aliases) from public.menu_items where aliases <> '' and active and archived_at is null), '{}'::jsonb)
  );
end $$;

grant execute on function public.voice_gate(text, text, text, text, uuid) to anon, authenticated;
