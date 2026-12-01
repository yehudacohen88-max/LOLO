-- Rollback for supabase/payments-attempts.sql.
-- Run this entire file. It is one transaction and it is safe to run twice.
--
-- Undoes only what payments-attempts.sql adds:
--   * public.payment_refunds and public.payment_attempts
--     (constraints, indexes, comments, row-level security, and grants
--     go with the tables)
--   * the four platform_settings columns refund_window_days,
--     refund_approver, refund_allow_partial, refund_blocks_issued_voucher
--     and the check constraints on those columns
--
-- payments-attempts.sql creates no functions, policies, or types. Policies
-- on the two tables are dropped if a later edit added one. Grants are
-- revoked before the tables are dropped.
--
-- Does not change orders, vouchers, guest-fee columns, or any refund
-- or commission value. Dropping the tables deletes attempt and refund rows.

begin;

do $$
declare
  pol record;
  role_name text;
begin
  if to_regclass('public.payment_attempts') is not null
     or to_regclass('public.payment_refunds') is not null then
    for pol in
      select policyname, tablename
      from pg_policies
      where schemaname = 'public'
        and tablename in ('payment_attempts', 'payment_refunds')
    loop
      execute format(
        'drop policy if exists %I on public.%I',
        pol.policyname,
        pol.tablename
      );
    end loop;
  end if;

  foreach role_name in array ARRAY['anon', 'authenticated', 'service_role']
  loop
    if exists (select 1 from pg_roles where rolname = role_name) then
      if to_regclass('public.payment_attempts') is not null then
        execute format(
          'revoke all privileges on table public.payment_attempts from %I',
          role_name
        );
      end if;
      if to_regclass('public.payment_refunds') is not null then
        execute format(
          'revoke all privileges on table public.payment_refunds from %I',
          role_name
        );
      end if;
    end if;
  end loop;

  if to_regclass('public.payment_attempts') is not null then
    revoke all privileges on table public.payment_attempts from public;
  end if;
  if to_regclass('public.payment_refunds') is not null then
    revoke all privileges on table public.payment_refunds from public;
  end if;
end;
$$;

drop index if exists public.payment_attempts_provider_reference_uidx;
drop index if exists public.payment_attempts_provider_event_uidx;
drop index if exists public.payment_attempts_one_capture_uidx;
drop index if exists public.payment_refunds_provider_reference_uidx;

drop table if exists public.payment_refunds;
drop table if exists public.payment_attempts;

do $$
begin
  if to_regclass('public.platform_settings') is null then
    return;
  end if;
  execute $sql$
    alter table public.platform_settings
      drop constraint if exists platform_settings_refund_window_nonnegative,
      drop constraint if exists platform_settings_refund_approver,
      drop column if exists refund_window_days,
      drop column if exists refund_approver,
      drop column if exists refund_allow_partial,
      drop column if exists refund_blocks_issued_voucher
  $sql$;
end;
$$;

do $$
begin
  if to_regclass('public.payment_attempts') is not null then
    raise exception 'rollback_incomplete: payment_attempts still exists';
  end if;
  if to_regclass('public.payment_refunds') is not null then
    raise exception 'rollback_incomplete: payment_refunds still exists';
  end if;
  if exists (
    select 1
    from pg_indexes
    where schemaname = 'public'
      and indexname in (
        'payment_attempts_provider_reference_uidx',
        'payment_attempts_provider_event_uidx',
        'payment_attempts_one_capture_uidx',
        'payment_refunds_provider_reference_uidx'
      )
  ) then
    raise exception 'rollback_incomplete: payment indexes still exist';
  end if;
  if exists (
    select 1
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'platform_settings'
      and column_name in (
        'refund_window_days',
        'refund_approver',
        'refund_allow_partial',
        'refund_blocks_issued_voucher'
      )
  ) then
    raise exception 'rollback_incomplete: refund columns remain on platform_settings';
  end if;
  if exists (
    select 1
    from pg_proc
    where pronamespace = 'public'::regnamespace
      and proname in (
        'payment_attempts',
        'payment_refunds'
      )
  ) then
    raise exception 'rollback_incomplete: a payment function remains';
  end if;
end;
$$;

commit;
