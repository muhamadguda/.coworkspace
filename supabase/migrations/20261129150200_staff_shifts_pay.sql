-- Owner-only staff admin: monthly salary, shifts with attendance, and a money ledger
-- (advances, loans, loan repayments, deductions, bonuses). Staff can't read any of it.

-- An earlier, unused clock-in table (empty) took this name; replace it.
drop table if exists public.staff_shifts cascade;

create table public.staff_pay (
  user_id uuid primary key references public.staff_profiles(user_id) on delete cascade,
  monthly_salary numeric(10,2) not null default 0 check (monthly_salary >= 0),
  updated_at timestamptz not null default now()
);

-- A planned shift on a day (Cairo date). ends < starts means it ends after midnight.
create table public.staff_shifts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.staff_profiles(user_id) on delete cascade,
  day date not null,
  starts time not null,
  ends time not null,
  status text not null default 'planned' check (status in ('planned','present','late','absent','excused')),
  clock_in time,
  clock_out time,
  note text check (length(note) <= 200),
  created_at timestamptz not null default now()
);
create index staff_shifts_day_idx on public.staff_shifts (day);
create index staff_shifts_user_day_idx on public.staff_shifts (user_id, day);

-- Every entry belongs to a pay month (first day of the month).
-- Net pay = salary + bonus - advance - deduction - repayment. Loan balance = loans - repayments.
create table public.staff_money (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.staff_profiles(user_id) on delete cascade,
  kind text not null check (kind in ('advance','loan','repayment','deduction','bonus')),
  amount numeric(10,2) not null check (amount > 0),
  month date not null check (extract(day from month) = 1),
  note text check (length(note) <= 200),
  created_at timestamptz not null default now(),
  created_by uuid default auth.uid() references auth.users(id) on delete set null
);
create index staff_money_user_month_idx on public.staff_money (user_id, month);
create index staff_money_month_idx on public.staff_money (month);
create index staff_money_created_by_idx on public.staff_money (created_by);

alter table public.staff_pay enable row level security;
alter table public.staff_shifts enable row level security;
alter table public.staff_money enable row level security;

create policy owner_all on public.staff_pay for all to authenticated using (public.is_owner()) with check (public.is_owner());
create policy owner_all on public.staff_shifts for all to authenticated using (public.is_owner()) with check (public.is_owner());
create policy owner_all on public.staff_money for all to authenticated using (public.is_owner()) with check (public.is_owner());

revoke all on public.staff_pay, public.staff_shifts, public.staff_money from anon;
