-- Rollback for supabase/settlement-exclude-demo.sql (PR #34).
-- NEEDS APPROVAL BEFORE APPLYING. Not run on deploy.
-- Puts back settlement_split, settlement_lines_guard and create_store_settlement
-- exactly as supabase/settlements.sql defines them, removes the three helper
-- functions, and drops the three platform_settings columns with their checks.
-- Leaves the settlement tables and their rows alone.
-- Safe to re-run.
--
-- Guard: refuses while any of the three settings columns holds a value, so a
-- saved commission, payment term or rounding choice is never discarded
-- silently. To discard on purpose: set lolo.rollback_discard_data = 'on'.
-- Run as one transaction (SQL Editor, or psql -1 -v ON_ERROR_STOP=1).

do $$
declare
  has_values boolean := false;
begin
  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'platform_settings'
      and column_name in ('default_commission_percent', 'default_payment_terms_days', 'money_rounding')
    group by table_name
    having count(*) = 3
  ) then
    execute 'select exists (select 1 from public.platform_settings
      where default_commission_percent is not null
         or default_payment_terms_days is not null
         or money_rounding is not null)' into has_values;
  end if;
  if has_values and coalesce(current_setting('lolo.rollback_discard_data', true), '') <> 'on' then
    raise exception 'rollback_blocked_settlement_settings_have_values';
  end if;
end;
$$;

-- Original definitions, copied unchanged from supabase/settlements.sql.

create or replace function public.settlement_split(p_gross numeric, p_percent numeric)
returns table (
  gross_amount numeric,
  commission_amount numeric,
  payable_amount numeric
)
language plpgsql
immutable
set search_path = public
as $$
declare
  v_gross numeric(14, 2);
  v_percent numeric(5, 2);
  v_commission numeric(14, 2);
begin
  if p_gross is null or p_gross <= 0 then
    raise exception 'settlement_amount_invalid';
  end if;
  v_percent := round(coalesce(p_percent, 0), 2);
  if v_percent < 0 or v_percent > 100 then
    raise exception 'settlement_amount_invalid';
  end if;
  v_gross := round(p_gross, 2);
  v_commission := round(v_gross * v_percent / 100, 2);
  gross_amount := v_gross;
  commission_amount := v_commission;
  payable_amount := v_gross - v_commission;
  return next;
end;
$$;

create or replace function public.settlement_lines_guard()
returns trigger
language plpgsql
set search_path = public
set timezone = 'UTC'
as $$
declare
  redemption public.redemptions%rowtype;
  parent_store uuid;
  parent_status text;
  v_gross numeric;
  v_commission numeric;
  v_payable numeric;
  expected_due timestamptz;
begin
  if tg_op = 'UPDATE' then
    if new.settlement_id is distinct from old.settlement_id
      or new.redemption_id is distinct from old.redemption_id
      or new.voucher_id is distinct from old.voucher_id
      or new.gross_amount is distinct from old.gross_amount
      or new.commission_percent is distinct from old.commission_percent
      or new.commission_specified is distinct from old.commission_specified
      or new.commission_amount is distinct from old.commission_amount
      or new.payable_amount is distinct from old.payable_amount
      or new.payment_terms_days is distinct from old.payment_terms_days
      or new.terms_specified is distinct from old.terms_specified
      or new.redeemed_at is distinct from old.redeemed_at
      or new.due_at is distinct from old.due_at
      or new.voucher_code is distinct from old.voucher_code
      or new.gift_title is distinct from old.gift_title
      or new.event_title is distinct from old.event_title
      or new.created_at is distinct from old.created_at
    then
      raise exception 'settlement_line_immutable';
    end if;

    if old.released_at is not null and new.released_at is distinct from old.released_at then
      raise exception 'settlement_line_immutable';
    end if;

    if old.released_at is null and new.released_at is not null then
      perform 1
      from public.settlements
      where id = new.settlement_id
        and status = 'CANCELLED';
      if not found then
        raise exception 'settlement_line_immutable';
      end if;
    end if;

    return new;
  end if;

  if new.released_at is not null then
    raise exception 'settlement_line_immutable';
  end if;

  select *
    into redemption
  from public.redemptions
  where id = new.redemption_id
  for update;

  if redemption.id is null then
    raise exception 'settlement_redemption_taken';
  end if;

  select store_id, status
    into parent_store, parent_status
  from public.settlements
  where id = new.settlement_id;

  if parent_status is distinct from 'PENDING' then
    raise exception 'settlement_closed';
  end if;
  if redemption.store_id is distinct from parent_store
    or redemption.voucher_id is distinct from new.voucher_id
  then
    raise exception 'settlement_store_mismatch';
  end if;
  if redemption.settlement_status is distinct from 'UNSETTLED' then
    raise exception 'settlement_redemption_taken';
  end if;

  select split_row.gross_amount, split_row.commission_amount, split_row.payable_amount
    into v_gross, v_commission, v_payable
  from public.settlement_split(
    redemption.amount,
    redemption.commission_percent_snapshot
  ) as split_row;

  if new.gross_amount is distinct from v_gross
    or new.commission_amount is distinct from v_commission
    or new.payable_amount is distinct from v_payable
    or new.commission_percent is distinct from coalesce(redemption.commission_percent_snapshot, 0)
    or new.commission_specified is distinct from (redemption.commission_percent_snapshot is not null)
    or new.payment_terms_days is distinct from coalesce(redemption.payment_terms_days_snapshot, 0)
    or new.terms_specified is distinct from (redemption.payment_terms_days_snapshot is not null)
    or new.redeemed_at is distinct from redemption.redeemed_at
  then
    raise exception 'settlement_amount_invalid';
  end if;

  expected_due := redemption.redeemed_at + make_interval(
    days => coalesce(redemption.payment_terms_days_snapshot, 0)
  );
  if new.due_at is distinct from expected_due then
    raise exception 'settlement_due_invalid';
  end if;

  return new;
end;
$$;

create or replace function public.create_store_settlement(
  p_store_id uuid,
  p_idempotency_key uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
set timezone = 'UTC'
as $$
declare
  existing public.settlements%rowtype;
  store_name text;
  store_method text;
  redemption record;
  v_gross numeric(14, 2);
  v_commission numeric(14, 2);
  v_payable numeric(14, 2);
  applied_percent numeric(5, 2);
  applied_days integer;
  line_due timestamptz;
  min_due timestamptz;
  total_gross numeric(14, 2) := 0;
  total_commission numeric(14, 2) := 0;
  total_payable numeric(14, 2) := 0;
  redemption_ids uuid[] := '{}';
  voucher_ids uuid[] := '{}';
  grosses numeric(14, 2)[] := '{}';
  percents numeric(5, 2)[] := '{}';
  percent_flags boolean[] := '{}';
  commissions numeric(14, 2)[] := '{}';
  payables numeric(14, 2)[] := '{}';
  term_days integer[] := '{}';
  term_flags boolean[] := '{}';
  redeemed_ats timestamptz[] := '{}';
  due_ats timestamptz[] := '{}';
  codes text[] := '{}';
  gifts text[] := '{}';
  events text[] := '{}';
  settlement_id uuid;
  i integer;
begin
  if p_store_id is null or p_idempotency_key is null then
    raise exception 'settlement_terms_invalid';
  end if;

  perform pg_advisory_xact_lock(
    hashtext('lolo-settlement-store'),
    hashtext(p_store_id::text)
  );

  select *
    into existing
  from public.settlements
  where store_id = p_store_id
    and idempotency_key = p_idempotency_key;

  if found then
    return public.settlement_payload(existing.id, true);
  end if;

  select s.name, s.settlement_method
    into store_name, store_method
  from public.stores s
  where s.id = p_store_id
  for share;

  if not found then
    raise exception 'settlement_store_not_found';
  end if;

  for redemption in
    select
      r.id,
      r.voucher_id,
      r.amount,
      r.commission_percent_snapshot,
      r.payment_terms_days_snapshot,
      r.redeemed_at,
      v.code as voucher_code,
      v.gift_title,
      v.event_title
    from public.redemptions r
    join public.vouchers v on v.id = r.voucher_id
    where r.store_id = p_store_id
      and r.settlement_status = 'UNSETTLED'
    order by r.redeemed_at asc, r.id asc
    for update of r
  loop
    select split_row.gross_amount, split_row.commission_amount, split_row.payable_amount
      into v_gross, v_commission, v_payable
    from public.settlement_split(
      redemption.amount,
      redemption.commission_percent_snapshot
    ) as split_row;

    applied_percent := coalesce(redemption.commission_percent_snapshot, 0);
    applied_days := coalesce(redemption.payment_terms_days_snapshot, 0);
    line_due := redemption.redeemed_at + make_interval(days => applied_days);
    if min_due is null or line_due < min_due then
      min_due := line_due;
    end if;

    total_gross := total_gross + v_gross;
    total_commission := total_commission + v_commission;
    total_payable := total_payable + v_payable;
    redemption_ids := array_append(redemption_ids, redemption.id);
    voucher_ids := array_append(voucher_ids, redemption.voucher_id);
    grosses := array_append(grosses, v_gross);
    percents := array_append(percents, applied_percent);
    percent_flags := array_append(percent_flags, redemption.commission_percent_snapshot is not null);
    commissions := array_append(commissions, v_commission);
    payables := array_append(payables, v_payable);
    term_days := array_append(term_days, applied_days);
    term_flags := array_append(term_flags, redemption.payment_terms_days_snapshot is not null);
    redeemed_ats := array_append(redeemed_ats, redemption.redeemed_at);
    due_ats := array_append(due_ats, line_due);
    codes := array_append(codes, left(coalesce(redemption.voucher_code, ''), 32));
    gifts := array_append(gifts, left(coalesce(redemption.gift_title, ''), 200));
    events := array_append(events, left(coalesce(redemption.event_title, ''), 200));
  end loop;

  if coalesce(array_length(redemption_ids, 1), 0) = 0 then
    raise exception 'settlement_none';
  end if;

  insert into public.settlements (
    store_id,
    status,
    idempotency_key,
    store_name,
    settlement_method,
    gross_amount,
    commission_amount,
    payable_amount,
    due_at
  )
  values (
    p_store_id,
    'PENDING',
    p_idempotency_key,
    left(coalesce(store_name, ''), 120),
    store_method,
    total_gross,
    total_commission,
    total_payable,
    min_due
  )
  returning id into settlement_id;

  for i in 1 .. array_length(redemption_ids, 1) loop
    insert into public.settlement_lines (
      settlement_id,
      redemption_id,
      voucher_id,
      gross_amount,
      commission_percent,
      commission_specified,
      commission_amount,
      payable_amount,
      payment_terms_days,
      terms_specified,
      redeemed_at,
      due_at,
      voucher_code,
      gift_title,
      event_title
    )
    values (
      settlement_id,
      redemption_ids[i],
      voucher_ids[i],
      grosses[i],
      percents[i],
      percent_flags[i],
      commissions[i],
      payables[i],
      term_days[i],
      term_flags[i],
      redeemed_ats[i],
      due_ats[i],
      codes[i],
      gifts[i],
      events[i]
    );
  end loop;

  return public.settlement_payload(settlement_id, false);
exception
  when unique_violation then
    select *
      into existing
    from public.settlements
    where store_id = p_store_id
      and idempotency_key = p_idempotency_key;

    if found then
      return public.settlement_payload(existing.id, true);
    end if;
    raise exception 'settlement_redemption_taken';
end;
$$;

comment on function public.create_store_settlement(uuid, uuid) is null;

drop function if exists public.settlement_commission_percent(numeric);
drop function if exists public.settlement_payment_terms_days(integer);
drop function if exists public.settlement_rounding_rule();

alter table public.platform_settings drop constraint if exists platform_settings_default_commission_range;
alter table public.platform_settings drop constraint if exists platform_settings_default_terms_range;
alter table public.platform_settings drop constraint if exists platform_settings_money_rounding_known;

alter table public.platform_settings drop column if exists default_commission_percent;
alter table public.platform_settings drop column if exists default_payment_terms_days;
alter table public.platform_settings drop column if exists money_rounding;

revoke all on function public.settlement_split(numeric, numeric) from public, anon, authenticated;
revoke all on function public.settlement_lines_guard() from public, anon, authenticated;
revoke all on function public.create_store_settlement(uuid, uuid) from public, anon, authenticated;
grant execute on function public.settlement_split(numeric, numeric) to service_role;
grant execute on function public.settlement_lines_guard() to service_role;
grant execute on function public.create_store_settlement(uuid, uuid) to service_role;
