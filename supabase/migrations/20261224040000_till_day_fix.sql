-- A till's day is the day its shift starts: the planned shift's day, or the clock day (rollover hour).
-- A day closed early no longer pushes the next till a day ahead, and the day can't be closed while a till is open.

-- The plain clock day: Cairo date of (time - rollover hours). No early-close skip.
create or replace function public.clock_day(ts timestamptz) returns date
language sql stable set search_path = public as $$
  select ((ts at time zone 'Africa/Cairo') - make_interval(hours => coalesce((select day_rollover_hour from public.settings where id = 1), 0)))::date;
$$;
revoke all on function public.clock_day(timestamptz) from public, anon;
grant execute on function public.clock_day(timestamptz) to authenticated;

do $$
declare d text;
begin
  d := pg_get_functiondef('public.staff_till_op(jsonb)'::regprocedure);
  if position('public.clock_day(v_at)' in d) > 0 then return; end if;
  if position('where id = v_shift), public.business_day_by_clock(v_at)), v_last);' in d) = 0 then raise exception 'patch staff_till_op failed'; end if;
  d := replace(d, 'where id = v_shift), public.business_day_by_clock(v_at)), v_last);', 'where id = v_shift), public.clock_day(v_at)), v_last);');
  execute d;
end $$;

do $$
declare d text;
begin
  d := pg_get_functiondef('public.staff_op(jsonb)'::regprocedure);
  if position('''till_open_close_first''' in d) > 0 then return; end if;
  if position(E'when ''close_day'' then\n    v_day := (p->>''business_day'')::date;' in d) = 0 then raise exception 'patch close_day failed'; end if;
  d := replace(d, E'when ''close_day'' then\n    v_day := (p->>''business_day'')::date;',
    E'when ''close_day'' then\n    v_day := (p->>''business_day'')::date;\n    if exists (select 1 from public.tills where closed_at is null) then raise exception ''till_open_close_first''; end if;');
  execute d;
end $$;
