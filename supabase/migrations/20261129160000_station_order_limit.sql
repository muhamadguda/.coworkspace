-- Station orders respect the station's pay-later limit.
-- A member's order is refused ('station_limit') when what the station already owes, plus its open tab,
-- plus orders still waiting, plus this order, would go over the limit. A limit of 0 means no cap on
-- ordering (the counter still decides at checkout). Counter (staff) orders are never blocked.
do $$
declare d text;
begin
  d := pg_get_functiondef('public.customer_place_order2(uuid,text,text,text,text,jsonb,text,boolean)'::regprocedure);
  if position('  perform public.insert_order_items(p_order_id, p_items, false);
  return jsonb_build_object(''order_id'', p_order_id, ''station''' in d) = 0 then raise exception 'patch customer_place_order2 failed'; end if;
  d := replace(d, '  perform public.insert_order_items(p_order_id, p_items, false);
  return jsonb_build_object(''order_id'', p_order_id, ''station''', '  perform public.insert_order_items(p_order_id, p_items, false);
  if (select debt_limit from public.customers where id = o.account_customer_id) > 0
     and public.customer_outstanding(o.account_customer_id)
       + coalesce((select public.bill_items_total(b.id) from public.bills b where b.customer_id = o.account_customer_id and b.status = ''open''), 0)
       + coalesce((select sum(oi.qty * oi.unit_price) from public.orders x join public.order_items oi on oi.order_id = x.id
                   where x.customer_id = o.account_customer_id and x.status = ''new'' and oi.voided_at is null), 0)
       > (select debt_limit from public.customers where id = o.account_customer_id) + 0.009 then
    raise exception ''station_limit'';
  end if;
  return jsonb_build_object(''order_id'', p_order_id, ''station''');
  execute d;
end $$;
