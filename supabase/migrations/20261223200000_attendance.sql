-- Attendance on planned shifts. Shifts can't overlap (one person on the counter at a time). Opening a till
-- clocks in and handing off clocks out (see shift tills). A shift still clocked in an hour after its planned
-- end is clocked out at that end and flagged for the owner. Every change to a shift is logged.

alter table public.staff_shifts add column if not exists auto_out boolean not null default false;
alter table public.staff_shifts add column if not exists span tstzrange generated always as (
  tstzrange((day + starts) at time zone 'Africa/Cairo',
            ((day + case when ends <= starts then 1 else 0 end) + ends) at time zone 'Africa/Cairo', '[)')) stored;
alter table public.staff_shifts add constraint staff_shifts_no_overlap
  exclude using gist (span with &&) where (status not in ('absent', 'excused'));

create or replace function public.shift_range(p_day date, p_starts time, p_ends time) returns tstzrange
language sql immutable set search_path = public as $$
  select tstzrange((p_day + p_starts) at time zone 'Africa/Cairo',
                   ((p_day + case when p_ends <= p_starts then 1 else 0 end) + p_ends) at time zone 'Africa/Cairo', '[)');
$$;

create or replace function public.shift_at(p_uid uuid, p_ts timestamptz) returns uuid
language sql stable set search_path = public as $$
  select s.id from public.staff_shifts s
  where s.user_id = p_uid and s.status not in ('absent', 'excused')
    and p_ts >= lower(s.span) - interval '3 hours' and p_ts < upper(s.span)
  order by abs(extract(epoch from lower(s.span) - p_ts))
  limit 1;
$$;

-- Forgot to clock out: an hour past the planned end, clock out at the planned end and tell the owner.
create or replace function public.attendance_sweep() returns integer
language plpgsql security definer set search_path = public as $$
declare v_names text; v_n int;
begin
  with x as (
    update public.staff_shifts set clock_out = ends, auto_out = true
    where day >= current_date - 3 and clock_in is not null and clock_out is null and now() > upper(span) + interval '1 hour'
    returning user_id
  )
  select count(*), string_agg(distinct sp.name, '، ') into v_n, v_names from x join public.staff_profiles sp on sp.user_id = x.user_id;
  if v_n > 0 then
    perform public.push_send(public.staff_push_messages(
      array['خروج تلقائي: ' || v_names, 'Clocked out automatically: ' || v_names],
      array['الشيفت خلص ومحدش سجل خروج. راجع الوقت.', 'The shift ended with no clock out. Check the time.'],
      '/staff#pay', 'auto-out', true));
  end if;
  return v_n;
end $$;
revoke all on function public.attendance_sweep() from public, anon;
grant execute on function public.attendance_sweep() to authenticated;

-- Every change to a shift goes to the audit log, with who made it and the before and after.
create or replace function public.staff_shifts_log() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'UPDATE' and new.auto_out and not old.auto_out then
    insert into public.audit_log (actor, action, entity, entity_id, details)
    values (null, 'shift_auto_out', 'staff_shifts', new.id::text, jsonb_build_object('old', to_jsonb(old) - 'span', 'new', to_jsonb(new) - 'span'));
    return new;
  end if;
  if tg_op = 'UPDATE' and (to_jsonb(old) - 'span') = (to_jsonb(new) - 'span') then return new; end if;
  insert into public.audit_log (actor, action, entity, entity_id, details)
  values (auth.uid(), 'shift_' || lower(tg_op), 'staff_shifts', coalesce(new.id, old.id)::text,
          jsonb_build_object('old', case when tg_op <> 'INSERT' then to_jsonb(old) - 'span' end, 'new', case when tg_op <> 'DELETE' then to_jsonb(new) - 'span' end));
  return coalesce(new, old);
end $$;
create trigger staff_shifts_log after insert or update or delete on public.staff_shifts
for each row execute function public.staff_shifts_log();

-- Owner: the shift changes logged in a range of days.
create or replace function public.owner_shift_log(p_from date, p_to date) returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_owner() then raise exception 'not_owner'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object('at', a.at, 'action', a.action, 'by', sp.name, 'shift_id', a.entity_id, 'old', a.details->'old', 'new', a.details->'new') order by a.at desc)
    from public.audit_log a left join public.staff_profiles sp on sp.user_id = a.actor
    where a.entity = 'staff_shifts'
      and coalesce((a.details->'new'->>'day')::date, (a.details->'old'->>'day')::date) between p_from and p_to), '[]'::jsonb);
end $$;
revoke all on function public.owner_shift_log(date, date) from public, anon;
grant execute on function public.owner_shift_log(date, date) to authenticated;

-- Shift tills: a new till only closes the drawer of the day it took over from, never an older day left open.
do $$
declare d text;
begin
  d := pg_get_functiondef('public.staff_till_op(jsonb)'::regprocedure);
  if position('d.business_day >= prev.business_day' in d) > 0 then return; end if;
  if position('where d.business_day < v_day and d.closed_at is null;' in d) = 0 then raise exception 'patch staff_till_op failed'; end if;
  d := replace(d, 'where d.business_day < v_day and d.closed_at is null;',
    'where d.business_day < v_day and d.closed_at is null and prev.id is not null and d.business_day >= prev.business_day;');
  d := replace(d, 'if exists (select 1 from public.cash_days where business_day < v_day and closed_at is null) then',
    'if prev.id is not null and exists (select 1 from public.cash_days where business_day < v_day and business_day >= prev.business_day and closed_at is null) then');
  execute d;
end $$;

-- Counter entry point: sweep missed clock outs on every op (cheap: recent days only).
do $$
declare d text;
begin
  d := pg_get_functiondef('public.staff_op10(jsonb)'::regprocedure);
  if position('attendance_sweep' in d) > 0 then return; end if;
  d := replace(d, E'  if v_type in (''till_open'', ''till_handoff'', ''till_receive'') then return public.staff_till_op(op); end if;',
    E'  perform public.attendance_sweep();\n  if v_type in (''till_open'', ''till_handoff'', ''till_receive'') then return public.staff_till_op(op); end if;');
  if position('attendance_sweep' in d) = 0 then raise exception 'patch staff_op10 failed'; end if;
  execute d;
end $$;

-- Snapshot: my shift now (or starting within 3 hours), and who's on next, so the handoff can default to them.
create or replace function public.staff_snapshot3() returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare v_open uuid; v_mine public.staff_shifts;
begin
  select id into v_open from public.tills where closed_at is null;
  select * into v_mine from public.staff_shifts where id = public.shift_at(auth.uid(), now());
  return public.staff_snapshot2() || jsonb_build_object(
    'tills', coalesce((select jsonb_agg(to_jsonb(t) order by t.opened_at) from public.tills t
        where t.closed_at is null or t.received_at is null or t.opened_at > now() - interval '36 hours'), '[]'::jsonb),
    'till_totals', case when v_open is null then null else public.till_totals(v_open) end,
    'team', coalesce((select jsonb_agg(jsonb_build_object('user_id', user_id, 'name', name, 'role', role) order by created_at)
        from public.staff_profiles where active), '[]'::jsonb),
    'my_shift', case when v_mine.id is null then null else jsonb_build_object(
        'id', v_mine.id, 'day', v_mine.day, 'starts', v_mine.starts, 'ends', v_mine.ends, 'status', v_mine.status,
        'clock_in', v_mine.clock_in, 'clock_out', v_mine.clock_out, 'start_at', lower(v_mine.span), 'end_at', upper(v_mine.span)) end,
    'next_shift', case when v_mine.id is null then null else (
        select jsonb_build_object('user_id', n.user_id, 'start_at', lower(n.span)) from public.staff_shifts n
        where n.user_id <> v_mine.user_id and n.status not in ('absent', 'excused')
          and lower(n.span) between upper(v_mine.span) - interval '3 hours' and upper(v_mine.span) + interval '3 hours'
        order by abs(extract(epoch from lower(n.span) - upper(v_mine.span))) limit 1) end
  );
end $$;
