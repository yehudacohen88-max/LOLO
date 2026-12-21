-- Rollback for supabase/settlements.sql (PR #28 file, applied with PR #34).
-- NEEDS APPROVAL BEFORE APPLYING. Not run on deploy.
-- Removes the settlement tables, triggers and functions. Run
-- settlement-exclude-demo-rollback.sql first if that file was applied.
-- Does not change redemptions, vouchers or stores rows.
--
-- Guard: refuses if any settlement exists, because dropping the tables would
-- delete the money ledger. To discard on purpose (test copies only): set
-- lolo.rollback_discard_data = 'on' in the session.
-- Run as one transaction (SQL Editor, or psql -1 -v ON_ERROR_STOP=1).

do $$
declare
  has_rows boolean := false;
begin
  if to_regprocedure('public.settlement_rounding_rule()') is not null then
    raise exception 'rollback_blocked_run_exclude_demo_rollback_first';
  end if;
  if to_regclass('public.settlements') is not null then
    execute 'select exists (select 1 from public.settlements)' into has_rows;
  end if;
  if has_rows and coalesce(current_setting('lolo.rollback_discard_data', true), '') <> 'on' then
    raise exception 'rollback_blocked_settlements_exist';
  end if;
end;
$$;

drop trigger if exists redemptions_sync_voucher_settlement on public.redemptions;

drop table if exists public.settlement_lines;
drop table if exists public.settlements;

drop function if exists public.create_store_settlement(uuid, uuid);
drop function if exists public.mark_settlement_paid(uuid, text, text);
drop function if exists public.cancel_settlement(uuid);
drop function if exists public.settlement_lines_guard();
drop function if exists public.settlement_lines_claim();
drop function if exists public.settlement_lines_release();
drop function if exists public.settlements_guard_row();
drop function if exists public.settlements_apply_status();
drop function if exists public.settlements_require_lines();
drop function if exists public.settlements_block_delete();
drop function if exists public.redemptions_sync_voucher_settlement();
drop function if exists public.sync_voucher_settlement_status(uuid);
drop function if exists public.settlement_payload(uuid, boolean);
drop function if exists public.settlement_split(numeric, numeric);
drop function if exists public.settlement_commission_percent(numeric);
drop function if exists public.settlement_payment_terms_days(integer);
drop function if exists public.settlement_rounding_rule();
