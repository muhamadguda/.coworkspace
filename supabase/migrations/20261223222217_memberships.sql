-- Memberships: a bundle plan can be an unlimited day, week or month pass, and can be limited to
-- shared areas or private workspaces. This is already live (applied Nov 28 with the old PR 9); this file
-- brings the repo to the same state, so every step is safe to run again on the live database.

alter table public.bundle_plans
  add column if not exists unlimited boolean not null default false,
  add column if not exists place_kind text;
alter table public.customer_bundles
  add column if not exists unlimited boolean not null default false,
  add column if not exists place_kind text;

do $c$
begin
  if not exists (select 1 from pg_constraint where conname = 'bundle_plans_place_kind_check') then
    alter table public.bundle_plans add constraint bundle_plans_place_kind_check check (place_kind in ('room', 'area'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'customer_bundles_place_kind_check') then
    alter table public.customer_bundles add constraint customer_bundles_place_kind_check check (place_kind in ('room', 'area'));
  end if;
end $c$;

-- A pass bought from a plan copies its kind; an unlimited pass gets a balance nobody can use up (10M minutes).
create or replace function public.trg_bundle_from_plan() returns trigger
language plpgsql security definer set search_path = public as $$
declare pl public.bundle_plans;
begin
  if new.plan_id is not null then
    select * into pl from public.bundle_plans where id = new.plan_id;
    if found then
      new.unlimited := pl.unlimited;
      new.place_kind := pl.place_kind;
    end if;
  end if;
  if new.unlimited then new.minutes_total := 10000000; end if;
  return new;
end $$;

drop trigger if exists bundle_from_plan on public.customer_bundles;
create trigger bundle_from_plan before insert on public.customer_bundles for each row execute function public.trg_bundle_from_plan();

-- The home page and My bill show passes: add the two fields where they aren't there yet (prod already has them).
do $p$
declare d text;
begin
  d := pg_get_functiondef('public.public_catalog2()'::regprocedure);
  if position('''unlimited''' in d) = 0 then
    if position('''mode_id'', b.mode_id) order by b.sort, b.hours)' in d) = 0 then raise exception 'patch public_catalog2 (memberships) failed'; end if;
    d := replace(d, '''mode_id'', b.mode_id) order by b.sort, b.hours)', '''mode_id'', b.mode_id, ''unlimited'', b.unlimited, ''place_kind'', b.place_kind) order by b.unlimited, b.sort, b.hours)');
    execute d;
  end if;
  -- My bill's bundles come from customer_bill2 here; prod's customer_bill4 already overrides them with passes.
  d := pg_get_functiondef('public.customer_bill4(text, text)'::regprocedure);
  if position('''unlimited''' in d) = 0 then
    d := pg_get_functiondef('public.customer_bill2(text, text)'::regprocedure);
    if position('''unlimited''' in d) = 0 then
      if position('''source'', b.source) order by b.expires_at)' in d) = 0 then raise exception 'patch customer_bill2 (memberships) failed'; end if;
      d := replace(d, '''source'', b.source) order by b.expires_at)', '''source'', b.source, ''unlimited'', b.unlimited, ''place_kind'', b.place_kind) order by b.unlimited desc, b.expires_at)');
      execute d;
    end if;
  end if;
end $p$;
