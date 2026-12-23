-- VIP customers. The owner marks a customer VIP; their name shows a crown, for staff and for the customer.
-- A VIP bill gets an automatic discount at checkout, worked out here so offline tablets and the server agree:
--   time:          vip time %  of the bill's room fee share
--   food & drinks: vip F&B %   of its menu lines (hour packs are not menu lines and get nothing)
-- Rates are shop-wide (settings); a customer can have their own rates that replace them.
-- No stacking: the VIP discount and a typed discount or voucher never add up. The bigger one wins
-- (VIP on a tie), and a voucher that loses is not used up. Happy hour and custom-menu prices are prices,
-- so VIP comes off them as charged. VIP needs no reason and no owner approval, and staff can't set it.

alter table public.settings
  add column vip_time_pct numeric not null default 0 check (vip_time_pct between 0 and 100),
  add column vip_fnb_pct numeric not null default 0 check (vip_fnb_pct between 0 and 100);

alter table public.customers
  add column vip boolean not null default false,
  add column vip_time_pct numeric check (vip_time_pct between 0 and 100),
  add column vip_fnb_pct numeric check (vip_fnb_pct between 0 and 100);

alter table public.bills
  add column vip_time_off numeric not null default 0,
  add column vip_fnb_off numeric not null default 0;

alter table public.bills drop constraint bills_discount_kind_check;
alter table public.bills add constraint bills_discount_kind_check check (discount_kind = any (array['amount', 'percent', 'vip']));

-- The rates a customer gets, or null when they are not VIP (accounts never are).
create or replace function public.customer_vip_rates(p_customer uuid) returns jsonb
language sql stable security definer set search_path = public as $$
  select case when c.vip and not c.is_account then
    jsonb_build_object('time_pct', coalesce(c.vip_time_pct, s.vip_time_pct), 'fnb_pct', coalesce(c.vip_fnb_pct, s.vip_fnb_pct)) end
  from public.customers c cross join public.settings s
  where c.id = p_customer and s.id = 1;
$$;

-- What VIP takes off an open bill right now. Mirrors vipOff() in src/lib/vip.ts.
create or replace function public.bill_vip_off(p_bill uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare b public.bills; r jsonb; v_fnb numeric; v_t numeric; v_f numeric;
begin
  select * into b from public.bills where id = p_bill;
  if not found then return jsonb_build_object('vip', false, 'time', 0, 'fnb', 0, 'total', 0); end if;
  r := public.customer_vip_rates(b.customer_id);
  if r is null then return jsonb_build_object('vip', false, 'time', 0, 'fnb', 0, 'total', 0); end if;
  select public.money(coalesce(sum(oi.qty * oi.unit_price), 0)) into v_fnb
  from public.orders o join public.order_items oi on oi.order_id = o.id
  where o.bill_id = b.id and o.status in ('accepted', 'served') and oi.voided_at is null and oi.menu_item_id is not null;
  v_t := public.money(public.money(b.room_fee_share) * (r->>'time_pct')::numeric / 100);
  v_f := public.money(v_fnb * (r->>'fnb_pct')::numeric / 100);
  return r || jsonb_build_object('vip', true, 'time', v_t, 'fnb', v_f, 'total', public.money(v_t + v_f));
end $$;

revoke all on function public.customer_vip_rates(uuid) from public, anon;
revoke all on function public.bill_vip_off(uuid) from public, anon;

-- Owner only: turn VIP on or off; own rates are optional (null = the shop's rates).
create or replace function public.owner_set_vip(p_customer uuid, p_vip boolean, p_time_pct numeric default null, p_fnb_pct numeric default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_cid uuid;
begin
  if not public.is_owner() then raise exception 'not_owner'; end if;
  v_cid := public.resolve_customer(p_customer);
  if not exists (select 1 from public.customers where id = v_cid) then raise exception 'customer_not_found'; end if;
  if exists (select 1 from public.customers where id = v_cid and is_account) then raise exception 'vip_account'; end if;
  if (p_time_pct is not null and (p_time_pct < 0 or p_time_pct > 100)) or (p_fnb_pct is not null and (p_fnb_pct < 0 or p_fnb_pct > 100)) then
    raise exception 'bad_percent';
  end if;
  update public.customers set vip = coalesce(p_vip, false),
    vip_time_pct = case when p_vip then round(p_time_pct, 2) end,
    vip_fnb_pct = case when p_vip then round(p_fnb_pct, 2) end
  where id = v_cid;
  perform public.audit('set_vip', 'customers', v_cid::text, jsonb_build_object('vip', p_vip, 'time_pct', p_time_pct, 'fnb_pct', p_fnb_pct));
  return jsonb_build_object('ok', true);
end $$;
revoke all on function public.owner_set_vip(uuid, boolean, numeric, numeric) from public, anon;
grant execute on function public.owner_set_vip(uuid, boolean, numeric, numeric) to authenticated;

-- A reopened bill loses its VIP lines with the rest of its discount; checkout works them out again.
create or replace function public.trg_bill_vip_reopen() returns trigger
language plpgsql set search_path = public as $$
begin
  if old.status = 'closed' and new.status = 'open' then
    new.vip_time_off := 0;
    new.vip_fnb_off := 0;
  end if;
  return new;
end $$;
drop trigger if exists bill_vip_reopen on public.bills;
create trigger bill_vip_reopen before update of status on public.bills for each row execute function public.trg_bill_vip_reopen();

-- Checkout in staff_op9: work out VIP before the chain, and let the bigger discount win.
do $$
declare d text;
begin
  d := pg_get_functiondef('public.staff_op9(jsonb)'::regprocedure);
  if position('v_bid uuid; v_src public.bills; v_orders uuid[]; v_shares jsonb;' in d) = 0
     or position('  perform public.staff_op_guard(v_type, p, v_uid);' in d) = 0
     or position('  if coalesce((v_res->>''duplicate'')::boolean, false) then return v_res; end if;' in d) = 0
     or position('v_vip_won' in d) > 0 then
    raise exception 'patch staff_op9 (vip) failed';
  end if;
  d := replace(d, 'v_bid uuid; v_src public.bills; v_orders uuid[]; v_shares jsonb;',
    'v_bid uuid; v_src public.bills; v_orders uuid[]; v_shares jsonb;
  v_vip jsonb; v_vip_won boolean := false; v_vb public.bills; v_vsub numeric; v_other numeric; v_vk text; v_vv numeric; v_cap_pct numeric; v_cap_amt numeric;');
  d := replace(d, '  perform public.staff_op_guard(v_type, p, v_uid);',
'  -- VIP: an automatic discount, worked out here. Bigger discount wins; VIP never stacks with a typed one or a voucher.
  if v_type = ''checkout'' then
    select * into v_vb from public.bills where id = nullif(p->>''bill_id'', '''')::uuid;
    if found and v_vb.status = ''open'' then
      v_vip := public.bill_vip_off(v_vb.id);
      if (v_vip->>''total'')::numeric > 0 then
        v_vsub := public.money(public.bill_items_total(v_vb.id) + v_vb.room_fee_share);
        v_other := 0;
        if coalesce(trim(p->>''voucher_code''), '''') <> '''' then
          select kind, value into v_vk, v_vv from public.vouchers
          where code = upper(trim(p->>''voucher_code'')) and active
            and (expires_on is null or expires_on >= public.business_day(now()))
            and (max_uses is null or uses < max_uses) and v_vsub >= min_bill;
          if found then
            v_other := case when v_vk = ''amount'' then least(public.money(v_vv), v_vsub) else public.money(v_vsub * v_vv / 100) end;
          end if;
        elsif p->>''discount_kind'' = ''amount'' then
          v_other := least(public.money(coalesce((p->>''discount_value'')::numeric, 0)), v_vsub);
        elsif p->>''discount_kind'' = ''percent'' then
          if coalesce((p->>''discount_value'')::numeric, 0) between 0 and 100 then
            v_other := public.money(v_vsub * coalesce((p->>''discount_value'')::numeric, 0) / 100);
          else
            v_other := null; -- a bad percent: let checkout refuse it as before
          end if;
        end if;
        if v_other is not null and (v_vip->>''total'')::numeric >= v_other then
          v_vip_won := true;
          p := (p - ''voucher_code'') || jsonb_build_object(''discount_kind'', ''amount'', ''discount_value'', (v_vip->>''total'')::numeric, ''discount_reason'', ''VIP'');
          op := jsonb_set(op, ''{payload}'', p);
        end if;
      end if;
    end if;
  end if;

  perform public.staff_op_guard(v_type, p, v_uid);');
  d := replace(d, '  v_res := public.staff_op8(op);
  if coalesce((v_res->>''duplicate'')::boolean, false) then return v_res; end if;',
'  if v_vip_won then
    -- VIP needs no owner approval: lift the staff cap for this one call, as a voucher does (same transaction).
    select staff_discount_max_percent, staff_discount_max_amount into v_cap_pct, v_cap_amt from public.settings where id = 1 for update;
    update public.settings set staff_discount_max_percent = 100, staff_discount_max_amount = 99999999 where id = 1;
    v_res := public.staff_op8(op);
    update public.settings set staff_discount_max_percent = v_cap_pct, staff_discount_max_amount = v_cap_amt where id = 1;
  else
    v_res := public.staff_op8(op);
  end if;
  if coalesce((v_res->>''duplicate'')::boolean, false) then return v_res; end if;
  if v_type = ''checkout'' and v_vb.id is not null then
    update public.bills set
      discount_kind = case when v_vip_won then ''vip'' else discount_kind end,
      discount_value = case when v_vip_won then null else discount_value end,
      vip_time_off = case when v_vip_won then (v_vip->>''time'')::numeric else 0 end,
      vip_fnb_off = case when v_vip_won then (v_vip->>''fnb'')::numeric else 0 end
    where id = v_vb.id and status = ''closed'';
    if v_vip_won then
      v_res := v_res || jsonb_build_object(''vip'', true, ''vip_time'', (v_vip->>''time'')::numeric, ''vip_fnb'', (v_vip->>''fnb'')::numeric);
    end if;
  end if;');
  if position('v_vip_won := true;' in d) = 0 or position('if v_vip_won then
    -- VIP needs' in d) = 0 then
    raise exception 'patch staff_op9 (vip) incomplete';
  end if;
  execute d;
end $$;

-- Staff snapshot: customers carry their VIP flag and own rates (the shop's rates come with settings).
do $$
declare d text;
begin
  d := pg_get_functiondef('public.staff_snapshot2()'::regprocedure);
  if position('''offers_opt_in'', c.offers_opt_in))' in d) = 0 then raise exception 'patch staff_snapshot2 (vip) failed'; end if;
  d := replace(d, '''offers_opt_in'', c.offers_opt_in))',
    '''offers_opt_in'', c.offers_opt_in, ''vip'', c.vip, ''vip_time_pct'', c.vip_time_pct, ''vip_fnb_pct'', c.vip_fnb_pct))');
  execute d;
end $$;

-- Customer pages: the crown and their rates. customer_bill4 also gets what the food and drinks come to so far.
do $$
declare d text;
begin
  d := pg_get_functiondef('public.customer_menus2(text, text, text)'::regprocedure);
  if position('''known'', v_cid is not null,' in d) = 0 then raise exception 'patch customer_menus2 (vip) failed'; end if;
  d := replace(d, '''known'', v_cid is not null,', '''known'', v_cid is not null,
    ''vip'', case when v_cid is not null then public.customer_vip_rates(v_cid) end,');
  execute d;

  d := pg_get_functiondef('public.customer_bill4(text, text)'::regprocedure);
  if position('return r || jsonb_build_object(' in d) = 0 then raise exception 'patch customer_bill4 (vip) failed'; end if;
  d := replace(d, 'return r || jsonb_build_object(', 'return r || jsonb_build_object(
    ''vip'', case when public.customer_vip_rates(c.id) is not null then public.customer_vip_rates(c.id) || jsonb_build_object(''fnb_total'',
      coalesce((select public.money(sum(oi.qty * oi.unit_price)) from public.bills b join public.orders o on o.bill_id = b.id join public.order_items oi on oi.order_id = o.id
        where b.customer_id = c.id and b.status = ''open'' and o.status in (''accepted'', ''served'') and oi.voided_at is null and oi.menu_item_id is not null), 0)) end,');
  execute d;
end $$;
