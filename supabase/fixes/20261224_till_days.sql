-- One-off fix for live Dots, Dec 24 2026 (not a migration). Run once, after 20261224040000_till_day_fix.
-- Zaky's till (opened Dec 23, 4:33 PM Cairo) was stamped Dec 24 and Nour's (Dec 24, 1:23 AM) Dec 25, because
-- Dec 23 was closed early at 6:08 AM and Dec 24 at 00:08. This puts them back on the day each shift started.
-- nour_day: '2026-12-23' (same night as Zaky's; the business day then ends at 6 AM so later nights stay on the evening's day)
-- or '2026-12-24' (the day splits at midnight, as the setting is now).
do $fix$
declare
  nour_day date := '2026-12-24';
  zaky_till uuid := '70322e1e-6057-48af-8a50-031dfbe0c021';
  nour_till uuid := '6e25dcb1-ada0-4a92-b30b-494b8ca7b8f8';
  z public.tills; c24 public.cash_days; c23 public.cash_days;
begin
  if nour_day not in ('2026-12-23', '2026-12-24') then raise exception 'nour_day must be Dec 23 or Dec 24'; end if;
  if (select count(*) from public.tills) <> 2 or not exists (select 1 from public.tills where id = zaky_till and business_day = '2026-12-24')
     or not exists (select 1 from public.tills where id = nour_till and business_day = '2026-12-25') then
    raise exception 'tills changed since Dec 24, 4:40 AM: check before fixing';
  end if;
  select * into z from public.tills where id = zaky_till;
  select * into c24 from public.cash_days where business_day = '2026-12-24';
  select * into c23 from public.cash_days where business_day = '2026-12-23';

  -- Zaky's evening: Dec 24 -> Dec 23.
  update public.tills set business_day = '2026-12-23' where id = zaky_till;
  update public.payments set business_day = '2026-12-23' where business_day = '2026-12-24';
  update public.bills set business_day = '2026-12-23' where business_day = '2026-12-24';
  update public.cash_outs set business_day = '2026-12-23' where business_day = '2026-12-24';
  update public.expenses set business_day = '2026-12-23' where business_day = '2026-12-24';
  -- Nour's night: Dec 25 -> nour_day.
  update public.tills set business_day = nour_day where id = nour_till;
  update public.payments set business_day = nour_day where business_day = '2026-12-25';
  update public.bills set business_day = nour_day where business_day = '2026-12-25';
  update public.cash_outs set business_day = nour_day where business_day = '2026-12-25';
  update public.expenses set business_day = nour_day where business_day = '2026-12-25';

  -- Drawers: Dec 23 now holds Zaky's evening too. Keep both close notes.
  delete from public.cash_days where business_day = '2026-12-24';
  if nour_day = '2026-12-24' then
    update public.cash_days set closed_at = z.closed_at, closed_by = z.closed_by, closing_counted = z.closing_cash,
      expected_cash = public.day_expected_cash('2026-12-23'),
      note = concat_ws(' / ', nullif(c23.note, ''), nullif(c24.note, ''))
    where business_day = '2026-12-23';
    update public.cash_days set business_day = '2026-12-24' where business_day = '2026-12-25';
  else
    update public.cash_days set closed_at = null, closed_by = null, closing_counted = null, expected_cash = null,
      note = concat_ws(' / ', nullif(c23.note, ''), nullif(c24.note, ''))
    where business_day = '2026-12-23';
    delete from public.cash_days where business_day = '2026-12-25';
    update public.settings set day_rollover_hour = 6 where id = 1;
  end if;
  perform public.audit('fix_till_days', 'tills', nour_till::text, jsonb_build_object('zaky_till', '2026-12-23', 'nour_till', nour_day));
end $fix$;
