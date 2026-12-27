-- Single-voucher enforcement, contributions close gate (manual + automatic schedule),
-- pending-payment settlement gate, and structured late-payment exception workflow.
-- NOT APPLIED to Production — requires separate explicit approval before running on Production.
--
-- Prerequisites:
--   supabase/vouchers.sql
--   supabase/payments-attempts.sql
--   supabase/pilot-demo-voucher-guard.sql
--
-- Safe to re-run (idempotent).
-- Rollback: supabase/single-voucher-enforcement-rollback.sql

-- 1. Contributions close state (manual + automatic scheduled timestamp) on event_gifts
alter table public.event_gifts
  add column if not exists contributions_closed_at timestamptz;

alter table public.event_gifts
  add column if not exists contributions_closed_by text;

alter table public.event_gifts
  add column if not exists contributions_close_at timestamptz;

-- 2. Strictly one non-cancelled voucher per gift
create unique index if not exists vouchers_single_active_per_gift_uidx
  on public.vouchers (gift_id)
  where status <> 'CANCELLED';

-- 3. Structured late-payment exceptions table (zero orphaned money, zero second vouchers)
create table if not exists public.late_payment_exceptions (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events (id) on delete restrict,
  gift_id uuid not null references public.event_gifts (id) on delete restrict,
  voucher_id uuid not null references public.vouchers (id) on delete restrict,
  order_id uuid not null references public.orders (id) on delete restrict,
  payment_attempt_id uuid references public.payment_attempts (id) on delete set null,
  amount numeric(12, 2) not null check (amount > 0),
  currency text not null default 'ILS',
  payment_provider text not null,
  provider_capability text not null
    check (provider_capability in ('auto_refund_supported', 'manual_refund_only', 'demo_only')),
  status text not null default 'pending_review'
    check (status in ('pending_review', 'approved_for_refund', 'refund_executed', 'resolved_manually', 'dismissed')),
  recommended_action text not null,
  reviewed_by text,
  reviewed_at timestamptz,
  review_note text,
  refund_id uuid references public.payment_refunds (id) on delete set null,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

create unique index if not exists late_payment_exceptions_order_gift_uidx
  on public.late_payment_exceptions (order_id, gift_id);

create index if not exists late_payment_exceptions_status_created_idx
  on public.late_payment_exceptions (status, created_at desc);

create index if not exists late_payment_exceptions_event_idx
  on public.late_payment_exceptions (event_id);

create index if not exists late_payment_exceptions_voucher_idx
  on public.late_payment_exceptions (voucher_id);

drop trigger if exists late_payment_exceptions_set_updated_at on public.late_payment_exceptions;
create trigger late_payment_exceptions_set_updated_at
before update on public.late_payment_exceptions
for each row
execute procedure public.set_updated_at();

alter table public.late_payment_exceptions enable row level security;
alter table public.late_payment_exceptions force row level security;

revoke all on table public.late_payment_exceptions from public, anon, authenticated;
grant select, insert, update on table public.late_payment_exceptions to service_role;

-- 4. Effective closure helper: manual close OR reached automatic scheduled timestamp
create or replace function public.gift_contributions_are_closed(
  p_closed_at timestamptz,
  p_close_at timestamptz
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select p_closed_at is not null
    or (p_close_at is not null and pg_catalog.timezone('utc', now()) >= p_close_at);
$$;

-- 5. Pending/in-flight payment count for a gift
create or replace function public.voucher_pending_order_count(
  p_gift_id uuid,
  p_event_id uuid
)
returns integer
language sql
stable
security definer
set search_path = ''
as $$
  select count(distinct o.id)::integer
  from public.order_items i
  join public.orders o on o.id = i.order_id
  where i.gift_id = p_gift_id
    and o.event_id = p_event_id
    and (
      o.payment_status = 'pending'
      or (
        o.payment_status not in ('paid', 'failed', 'cancelled')
        and exists (
          select 1
          from public.payment_attempts pa
          where pa.order_id = o.id
            and pa.status = 'started'
        )
      )
    );
$$;

-- 6. Hardened voucher guard trigger: enforces single active voucher per gift + immutability
create or replace function public.vouchers_guard_issue()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  available numeric;
  other_active boolean;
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

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext('lolo-voucher-gift'),
    pg_catalog.hashtext(new.gift_id::text)
  );

  if new.status is distinct from 'CANCELLED' then
    select exists (
      select 1
      from public.vouchers v
      where v.gift_id = new.gift_id
        and v.status <> 'CANCELLED'
        and v.id is distinct from new.id
    ) into other_active;

    if other_active then
      raise exception 'voucher_already_issued';
    end if;
  end if;

  if coalesce(new.demo_only, false) then
    if pg_catalog.round(coalesce(new.amount, 0), 2) <= 0 then
      raise exception 'voucher_amount_invalid';
    end if;
    return new;
  end if;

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

-- 7. Hardened issue_gift_voucher: row-level lock + single-voucher + closed (manual or auto) + 0 pending + reconciliation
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
  gift_closed_at timestamptz;
  gift_close_at timestamptz;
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
  has_active_voucher boolean;
  pending_count integer;
begin
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext('lolo-voucher-gift'),
    pg_catalog.hashtext(p_gift_id::text)
  );

  -- Row-level lock on event_gifts prevents concurrent issuance races
  select g.title, g.event_id, g.store_id, g.contributions_closed_at, g.contributions_close_at, e.title
    into gift_title, gift_event, gift_store, gift_closed_at, gift_close_at, event_title
  from public.event_gifts g
  join public.events e on e.id = g.event_id
  where g.id = p_gift_id
  for update of g;

  if gift_event is null or gift_event <> p_event_id then
    raise exception 'voucher_gift_not_found';
  end if;

  -- Idempotent replay of the exact same issuance request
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

  -- Gate 1: Strictly one non-cancelled voucher per gift
  select exists (
    select 1
    from public.vouchers v
    where v.gift_id = p_gift_id
      and v.status <> 'CANCELLED'
  ) into has_active_voucher;

  if has_active_voucher then
    raise exception 'voucher_already_issued';
  end if;

  -- Gate 2: Contributions must be closed (manually or by reaching scheduled contributions_close_at)
  if not public.gift_contributions_are_closed(gift_closed_at, gift_close_at) then
    raise exception 'voucher_contributions_open';
  end if;

  -- Gate 3: All in-flight / pending payments must be settled before issuance
  pending_count := public.voucher_pending_order_count(p_gift_id, p_event_id);
  if pending_count > 0 then
    raise exception 'voucher_pending_payments';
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

  -- Gate 4: Financial reconciliation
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
      event_id,
      gift_id,
      store_id,
      code,
      qr_secret,
      view_token,
      amount,
      remaining_amount,
      status,
      issued_at,
      expires_at,
      idempotency_key,
      event_title,
      gift_title,
      store_name,
      store_logo_url,
      validity_days,
      allow_partial_redemption,
      allow_customer_topup,
      redemption_method,
      validity_is_default,
      partial_is_default,
      topup_is_default,
      method_is_default,
      demo_only
    )
    values (
      p_event_id,
      p_gift_id,
      p_store_id,
      p_code,
      p_qr_secret,
      p_view_token,
      issue_amount,
      issue_amount,
      'ISSUED',
      issued_at,
      expires_at,
      p_idempotency_key,
      coalesce(event_title, ''),
      coalesce(gift_title, ''),
      coalesce(store_name, ''),
      store_logo,
      p_validity_days,
      p_allow_partial,
      p_allow_topup,
      pg_catalog.btrim(p_redemption_method),
      coalesce(p_validity_is_default, false),
      coalesce(p_partial_is_default, false),
      coalesce(p_topup_is_default, false),
      coalesce(p_method_is_default, false),
      issue_demo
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
          existing.id,
          existing.amount,
          existing.remaining_amount,
          existing.status,
          true
        );
      end if;

      if exists (
        select 1
        from public.vouchers v
        where v.gift_id = p_gift_id
          and v.status <> 'CANCELLED'
      ) then
        raise exception 'voucher_already_issued';
      end if;

      raise exception 'voucher_code_collision';
  end;

  return public.voucher_issue_payload(
    created_id,
    issue_amount,
    issue_amount,
    'ISSUED',
    false
  );
end;
$$;

create or replace function public.voucher_single_enforcement_version()
returns integer
language sql
stable
security definer
set search_path = ''
as $$
  select 1;
$$;

comment on function public.voucher_single_enforcement_version() is
  'Returns 1 once single-voucher enforcement, contributions close gate (manual + automatic), pending-payment gate, and late_payment_exceptions are installed.';

-- 8. Revoke EXECUTE from public, anon, authenticated; grant only to service_role
do $$
declare
  fn regprocedure;
begin
  for fn in
    select p.oid::regprocedure
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in (
        'gift_contributions_are_closed',
        'voucher_pending_order_count',
        'voucher_single_enforcement_version',
        'vouchers_guard_issue',
        'issue_gift_voucher'
      )
  loop
    execute format('revoke all on function %s from public, anon, authenticated', fn);
    execute format('grant execute on function %s to service_role', fn);
  end loop;
end;
$$;
