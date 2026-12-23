-- Rollback for supabase/security-hardening-functions.sql
-- NOT an install step and never run by CI.
-- Restores the exact pre-hardening search_path and EXECUTE grants observed in Production:
--   - public.rls_auto_enable(): restores PUBLIC EXECUTE (keeps search_path = 'pg_catalog' untouched)
--   - order_item_matches_event(), set_updated_at(), stores_set_updated_at():
--     resets search_path, revokes the explicit service_role grant added by the forward migration,
--     and restores default PUBLIC EXECUTE
--   - voucher_issue_payload, vouchers_block_delete, redemptions_guard_update,
--     vouchers_set_updated_at, settlements_block_delete:
--     resets search_path ONLY (never grants PUBLIC/anon/authenticated; keeps postgres + service_role)

do $$
begin
  if to_regprocedure('public.rls_auto_enable()') is not null then
    grant execute on function public.rls_auto_enable() to public;
  end if;

  if to_regprocedure('public.order_item_matches_event()') is not null then
    alter function public.order_item_matches_event() reset search_path;
    revoke execute on function public.order_item_matches_event() from service_role;
    grant execute on function public.order_item_matches_event() to public;
  end if;

  if to_regprocedure('public.set_updated_at()') is not null then
    alter function public.set_updated_at() reset search_path;
    revoke execute on function public.set_updated_at() from service_role;
    grant execute on function public.set_updated_at() to public;
  end if;

  if to_regprocedure('public.stores_set_updated_at()') is not null then
    alter function public.stores_set_updated_at() reset search_path;
    revoke execute on function public.stores_set_updated_at() from service_role;
    grant execute on function public.stores_set_updated_at() to public;
  end if;

  if to_regprocedure('public.voucher_issue_payload(uuid, numeric, numeric, text, boolean)') is not null then
    alter function public.voucher_issue_payload(uuid, numeric, numeric, text, boolean) reset search_path;
  end if;

  if to_regprocedure('public.vouchers_block_delete()') is not null then
    alter function public.vouchers_block_delete() reset search_path;
  end if;

  if to_regprocedure('public.redemptions_guard_update()') is not null then
    alter function public.redemptions_guard_update() reset search_path;
  end if;

  if to_regprocedure('public.vouchers_set_updated_at()') is not null then
    alter function public.vouchers_set_updated_at() reset search_path;
  end if;

  if to_regprocedure('public.settlements_block_delete()') is not null then
    alter function public.settlements_block_delete() reset search_path;
  end if;
end
$$;
