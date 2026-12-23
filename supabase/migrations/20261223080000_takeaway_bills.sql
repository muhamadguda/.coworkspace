-- Takeaway bills: a bill with no phone number, an optional label ("Ahmed, black car"), items only.
--
-- Like a station account, the bill's customer is a hidden account row: phone 'takeaway-' + the first
-- 12 hex digits of its id, name = the label. So every bill, order, cancel, edit, move and checkout
-- rule applies to it unchanged, and it can never be reached by a phone or code lookup (is_account).
-- The counter queues one op, open_takeaway {id, customer_id, label}, so it works offline too.
--
-- Safe in either order with the app: the old app never sends open_takeaway, and the new app's
-- Takeaway button only fails to sync until this runs.

alter table public.customers drop constraint customers_phone_check;
alter table public.customers add constraint customers_phone_check
  check (phone ~ '^[0-9]{8,15}$' or (is_account and phone ~ '^(station|takeaway)-[0-9a-f]{12}$'));

-- The counter's snapshot keeps takeaway customers only while they matter (open bill, the last two
-- days, or money owed), so a busy takeaway counter doesn't grow the snapshot for 120 days.
create or replace function public.snapshot_customer_ids() returns setof uuid
language sql stable security definer set search_path = public as $$
  select c.id from public.customers c
  where c.phone not like 'takeaway-%' and (
        c.created_at > now() - interval '120 days'
     or exists (select 1 from public.bills b where b.customer_id = c.id and (b.status = 'open' or b.opened_at > now() - interval '120 days'))
     or exists (select 1 from public.bookings k where k.customer_id = c.id and k.starts_at > now() - interval '1 day' and k.status in ('pending', 'confirmed'))
     or exists (select 1 from public.customer_bundles u where u.customer_id = c.id and u.voided_at is null and u.expires_at > now() and u.minutes_total > u.minutes_used)
     or public.customer_outstanding(c.id) > 0)
  union all
  select c.id from public.customers c
  where c.phone like 'takeaway-%' and (
        exists (select 1 from public.bills b where b.customer_id = c.id and (b.status = 'open' or b.opened_at > now() - interval '2 days'))
     or public.customer_outstanding(c.id) > 0);
$$;
revoke execute on function public.snapshot_customer_ids() from public, anon, authenticated;

-- open_takeaway, handled in staff_op9 before the older chain (which doesn't know it).
do $$
declare d text; anchor text := E'  if v_type = ''open_bill'' then\n    select id into v_bid';
begin
  d := pg_get_functiondef('public.staff_op9(jsonb)'::regprocedure);
  if position('open_takeaway' in d) > 0 then return; end if;
  if position(anchor in d) = 0 then raise exception 'patch staff_op9 failed'; end if;
  d := replace(d, anchor, $blk$  -- Takeaway: its own hidden customer row and an open counter bill, in one op.
  if v_type = 'open_takeaway' then
    v_cid := nullif(p->>'customer_id', '')::uuid;
    v_bid := nullif(p->>'id', '')::uuid;
    if v_cid is null or v_bid is null then raise exception 'bad_op'; end if;
    insert into public.customers (id, phone, name, code, is_account)
    values (v_cid, 'takeaway-' || left(replace(v_cid::text, '-', ''), 12), left(coalesce(trim(p->>'label'), ''), 80), public.gen_customer_code(), true);
    insert into public.bills (id, customer_id, place_id, session_id, status, opened_at, opened_by)
    values (v_bid, v_cid, null, null, 'open', coalesce((op->>'at')::timestamptz, now()), v_uid);
    insert into public.applied_ops (op_id, type, actor) values ((op->>'id')::uuid, v_type, v_uid);
    perform public.audit('open_takeaway', 'bills', v_bid::text, p);
    return jsonb_build_object('ok', true, 'bill_id', v_bid, 'customer_id', v_cid);
  end if;
$blk$ || anchor);
  execute d;
end $$;
revoke all on function public.staff_op9(jsonb) from public, anon;
grant execute on function public.staff_op9(jsonb) to authenticated;

-- Owner report: closed takeaway bills in the range.
do $$
declare d text; anchor text := '''by_day'', coalesce(';
begin
  d := pg_get_functiondef('public.owner_report(date,date)'::regprocedure);
  if position('''takeaway''' in d) > 0 then return; end if;
  if position(anchor in d) = 0 then raise exception 'patch owner_report failed'; end if;
  d := replace(d, anchor, $blk$'takeaway', (select jsonb_build_object('count', count(*), 'total', coalesce(sum(b.total), 0))
      from public.bills b join public.customers c on c.id = b.customer_id
      where b.status = 'closed' and b.business_day between p_from and p_to and c.phone like 'takeaway-%'),
    $blk$ || anchor);
  execute d;
end $$;
