-- Rollback for supabase/single-voucher-enforcement.sql.
-- Restores the pre-enforcement schema while strictly preserving PR #46 security hardening
-- (immutable search_path = '' and revoked PUBLIC/anon/authenticated EXECUTE).
--
-- NON-DESTRUCTIVE GUARD: Aborts immediately with an exception if public.late_payment_exceptions
-- contains any rows OR if public.event_gifts contains contributions_closed_at / contributions_close_at data.
-- Never an install step; not run by CI.

do $$
declare
  exc_exists boolean := false;
  close_data_exists boolean := false;
begin
  if to_regclass('public.late_payment_exceptions') is not null then
    execute 'select exists (select 1 from public.late_payment_exceptions)' into exc_exists;
    if exc_exists then
      raise exception 'rollback_aborted_late_payment_exceptions_not_empty: Refusing destructive rollback because public.late_payment_exceptions contains data. Export/resolve exceptions before rolling back.';
    end if;
  end if;

  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public'
      and table_name = 'event_gifts'
      and column_name = 'contributions_closed_at'
  ) then
    execute 'select exists (select 1 from public.event_gifts where contributions_closed_at is not null)' into close_data_exists;
    if close_data_exists then
      raise exception 'rollback_aborted_contributions_close_data_exists: Refusing destructive rollback because public.event_gifts.contributions_closed_at contains data. Preserve timestamps before rolling back.';
    end if;
  end if;

  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public'
      and table_name = 'event_gifts'
      and column_name = 'contributions_close_at'
  ) then
    execute 'select exists (select 1 from public.event_gifts where contributions_close_at is not null)' into close_data_exists;
    if close_data_exists then
      raise exception 'rollback_aborted_contributions_close_data_exists: Refusing destructive rollback because public.event_gifts.contributions_close_at contains data. Preserve timestamps before rolling back.';
    end if;
  end if;
end;
$$;

drop table if exists public.late_payment_exceptions;

drop index if exists public.vouchers_single_active_per_gift_uidx;

drop function if exists public.gift_contributions_are_closed(timestamptz, timestamptz);
drop function if exists public.voucher_pending_order_count(uuid, uuid);
drop function if exists public.voucher_single_enforcement_version();

alter table public.event_gifts
  drop column if exists contributions_closed_at,
  drop column if exists contributions_closed_by,
  drop column if exists contributions_close_at;

-- Restore pilot-demo-voucher-guard.sql behavior while preserving PR #46 immutable search_path = ''
create or replace function public.vouchers_guard_issue()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  available numeric;
begin
  if tg_op = 'UPDATE' then
    if new.amount is distinct from old.amount
      or new.event_id is distinct from old.event_id
      or new.gift_id is distinct from old.gift_id
      or new.store_id is distinct from old.store_id
      or new.code is distinct from old.code
      or new.qr_secret is distinct from old.qr_secret
      or new.view_token is distinct from old.view_token
      or new.idempotency_key is distinct from old.idempotency_key
      or new.issued_at is distinct from old.issued_at
      or new.expires_at is distinct from old.expires_at
      or new.demo_only is distinct from old.demo_only
    then
      raise exception 'voucher_immutable';
    end if;

    if new.remaining_amount > old.remaining_amount then
      raise exception 'voucher_amount_invalid';
    end if;

    if old.status = 'CANCELLED' and new.status is distinct from 'CANCELLED' then
      raise exception 'voucher_status_invalid';
    end if;

    if old.status = 'REDEEMED'
      and new.status not in ('REDEEMED', 'SETTLEMENT_PENDING', 'SETTLED') then
      raise exception 'voucher_status_invalid';
    end if;

    return new;
  end if;

  if coalesce(new.demo_only, false) then
    if pg_catalog.round(coalesce(new.amount, 0), 2) <= 0 then
      raise exception 'voucher_amount_invalid';
    end if;
    return new;
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext('lolo-voucher-gift'),
    pg_catalog.hashtext(new.gift_id::text)
  );

  available := pg_catalog.round(
    public.voucher_paid_amount(new.gift_id, new.event_id)
      - public.voucher_committed_amount(new.gift_id, new.id),
    2
  );

  if new.status is distinct from 'CANCELLED' and pg_catalog.round(new.amount, 2) > available then
    raise exception 'voucher_over_issue';
  end if;

  return new;
end;
$$;

create or replace function public.issue_gift_voucher(
  p_event_id uuid,
  p_gift_id uuid,
  p_store_id uuid,
  p_code text,
  p_qr_secret text,
  p_view_token text,
  p_idempotency_key uuid,
  p_validity_days integer,
  p_allow_partial boolean,
  p_allow_topup boolean,
  p_redemption_method text,
  p_validity_is_default boolean,
  p_partial_is_default boolean,
  p_topup_is_default boolean,
  p_method_is_default boolean,
  p_expected_amount numeric
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  gift_title text;
  gift_event uuid;
  gift_store uuid;
  event_title text;
  linked_active boolean;
  store_name text;
  store_logo text;
  store_active boolean;
  paid numeric;
  committed numeric;
  simulated numeric;
  demo_committed numeric;
  uncovered numeric;
  available numeric;
  demo_available numeric;
  issue_amount numeric;
  issue_demo boolean;
  issued_at timestamptz;
  expires_at timestamptz;
  created_id uuid;
  existing public.vouchers%rowtype;
begin
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext('lolo-voucher-gift'),
    pg_catalog.hashtext(p_gift_id::text)
  );

  select g.title, g.event_id, g.store_id, e.title
    into gift_title, gift_event, gift_store, event_title
  from public.event_gifts g
  join public.events e on e.id = g.event_id
  where g.id = p_gift_id;

  if gift_event is null or gift_event <> p_event_id then
    raise exception 'voucher_gift_not_found';
  end if;

  select *
    into existing
  from public.vouchers
  where gift_id = p_gift_id
    and idempotency_key = p_idempotency_key;

  if found then
    return public.voucher_issue_payload(
      existing.id,
      existing.amount,
      existing.remaining_amount,
      existing.status,
      true
    );
  end if;

  select s.name, s.logo_url, s.active
    into store_name, store_logo, store_active
  from public.stores s
  where s.id = p_store_id;

  if store_active is distinct from true then
    raise exception 'voucher_store_inactive';
  end if;

  if gift_store is not null then
    select s.active
      into linked_active
    from public.stores s
    where s.id = gift_store;

    if linked_active is true and gift_store <> p_store_id then
      raise exception 'voucher_store_mismatch';
    end if;
  end if;

  if p_validity_days is null
    or p_validity_days < 1
    or p_validity_days > 3650
    or p_allow_partial is null
    or p_allow_topup is null
    or p_redemption_method is null
    or pg_catalog.char_length(pg_catalog.btrim(p_redemption_method)) = 0
    or pg_catalog.char_length(p_redemption_method) > 80
    or p_code is null
    or p_code !~ '^[A-Z0-9]{4}(-[A-Z0-9]{4}){3}$'
    or p_qr_secret is null
    or pg_catalog.char_length(p_qr_secret) < 32
    or pg_catalog.char_length(p_qr_secret) > 80
    or p_view_token is null
    or pg_catalog.char_length(p_view_token) < 32
    or pg_catalog.char_length(p_view_token) > 80
  then
    raise exception 'voucher_terms_invalid';
  end if;

  paid := public.voucher_paid_amount(p_gift_id, p_event_id);
  committed := public.voucher_committed_amount(p_gift_id, null);
  simulated := public.voucher_simulated_amount(p_gift_id, p_event_id);
  demo_committed := public.voucher_demo_committed_amount(p_gift_id, null);
  uncovered := greatest(0, pg_catalog.round(committed - paid, 2));
  available := pg_catalog.round(paid - committed, 2);
  demo_available := pg_catalog.round(simulated - demo_committed - uncovered, 2);
  if available < 0 then
    available := 0;
  end if;
  if demo_available < 0 then
    demo_available := 0;
  end if;

  issue_demo := false;
  issue_amount := available;
  if available <= 0 then
    if demo_available <= 0 then
      raise exception 'voucher_none_available';
    end if;
    issue_demo := true;
    issue_amount := demo_available;
  end if;

  if p_expected_amount is not null and pg_catalog.round(p_expected_amount, 2) <> issue_amount then
    raise exception 'voucher_amount_changed';
  end if;

  issued_at := pg_catalog.timezone('utc', now());
  expires_at := issued_at + pg_catalog.make_interval(days => p_validity_days);

  begin
    insert into public.vouchers (
      event_id, gift_id, store_id, code, qr_secret, view_token,
      amount, remaining_amount, status, issued_at, expires_at,
      idempotency_key, event_title, gift_title, store_name, store_logo_url,
      validity_days, allow_partial_redemption, allow_customer_topup,
      redemption_method, validity_is_default, partial_is_default,
      topup_is_default, method_is_default, demo_only
    )
    values (
      p_event_id, p_gift_id, p_store_id, p_code, p_qr_secret, p_view_token,
      issue_amount, issue_amount, 'ISSUED', issued_at, expires_at,
      p_idempotency_key, coalesce(event_title, ''), coalesce(gift_title, ''),
      coalesce(store_name, ''), store_logo,
      p_validity_days, p_allow_partial, p_allow_topup,
      pg_catalog.btrim(p_redemption_method), coalesce(p_validity_is_default, false),
      coalesce(p_partial_is_default, false), coalesce(p_topup_is_default, false),
      coalesce(p_method_is_default, false), issue_demo
    )
    returning id into created_id;
  exception
    when unique_violation then
      select *
        into existing
      from public.vouchers
      where gift_id = p_gift_id
        and idempotency_key = p_idempotency_key;

      if found then
        return public.voucher_issue_payload(
          existing.id, existing.amount, existing.remaining_amount,
          existing.status, true
        );
      end if;

      raise exception 'voucher_code_collision';
  end;

  return public.voucher_issue_payload(
    created_id, issue_amount, issue_amount, 'ISSUED', false
  );
end;
$$;

-- Enforce PR #46 hardening (search_path = '' and strict ACLs) on all touched/related voucher functions
do $$
declare
  fn regprocedure;
begin
  if to_regprocedure('public.voucher_issue_payload(uuid, numeric, numeric, text, boolean)') is not null then
    alter function public.voucher_issue_payload(uuid, numeric, numeric, text, boolean) set search_path = '';
  end if;

  for fn in
    select p.oid::regprocedure
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in ('vouchers_guard_issue', 'issue_gift_voucher', 'voucher_issue_payload')
  loop
    execute format('revoke all on function %s from public, anon, authenticated', fn);
    execute format('grant execute on function %s to service_role', fn);
  end loop;
end;
$$;
