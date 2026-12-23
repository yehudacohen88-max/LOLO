-- Supabase security hardening: SECURITY DEFINER permissions and immutable search_path
-- NOT APPLIED to Production — requires separate explicit approval before running on Production.
--
-- Fixes all Supabase Security Advisor WARN findings in public:
--   1. anon_security_definer_function_executable (0028) &
--      authenticated_security_definer_function_executable (0029):
--      Revokes EXECUTE on public.rls_auto_enable() from PUBLIC, anon, authenticated.
--   2. function_search_path_mutable (0011):
--      Sets immutable search_path = '' on all 8 flagged functions in public and
--      revokes unnecessary PUBLIC/anon/authenticated EXECUTE on trigger functions.
--
-- Idempotent: safe to re-run. Each statement guards on to_regprocedure(...) so it
-- succeeds in local CI (without settlements or hosted rls_auto_enable), full local,
-- and Production alike.
-- Rollback: supabase/security-hardening-functions-rollback.sql
--
-- Note: The 10 INFO findings for rls_enabled_no_policy are intentional deny-by-default
-- RLS posture (all app access uses server-side service_role routes).

do $$
begin
  -- 1. SECURITY DEFINER event trigger function (hosted Supabase auto-RLS)
  if to_regprocedure('public.rls_auto_enable()') is not null then
    revoke all on function public.rls_auto_enable() from public, anon, authenticated;
  end if;

  -- 2. Trigger functions with mutable search_path and default PUBLIC EXECUTE
  if to_regprocedure('public.order_item_matches_event()') is not null then
    alter function public.order_item_matches_event() set search_path = '';
    revoke all on function public.order_item_matches_event() from public, anon, authenticated;
    grant execute on function public.order_item_matches_event() to service_role;
  end if;

  if to_regprocedure('public.set_updated_at()') is not null then
    alter function public.set_updated_at() set search_path = '';
    revoke all on function public.set_updated_at() from public, anon, authenticated;
    grant execute on function public.set_updated_at() to service_role;
  end if;

  if to_regprocedure('public.stores_set_updated_at()') is not null then
    alter function public.stores_set_updated_at() set search_path = '';
    revoke all on function public.stores_set_updated_at() from public, anon, authenticated;
    grant execute on function public.stores_set_updated_at() to service_role;
  end if;

  -- 3. Remaining functions with mutable search_path (already restricted to postgres + service_role)
  if to_regprocedure('public.voucher_issue_payload(uuid, numeric, numeric, text, boolean)') is not null then
    alter function public.voucher_issue_payload(uuid, numeric, numeric, text, boolean) set search_path = '';
  end if;

  if to_regprocedure('public.vouchers_block_delete()') is not null then
    alter function public.vouchers_block_delete() set search_path = '';
  end if;

  if to_regprocedure('public.redemptions_guard_update()') is not null then
    alter function public.redemptions_guard_update() set search_path = '';
  end if;

  if to_regprocedure('public.vouchers_set_updated_at()') is not null then
    alter function public.vouchers_set_updated_at() set search_path = '';
  end if;

  if to_regprocedure('public.settlements_block_delete()') is not null then
    alter function public.settlements_block_delete() set search_path = '';
  end if;
end
$$;
