import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { profiles, skippedSql } from "./local-db-order.mjs";

const root = path.resolve(new URL("..", import.meta.url).pathname);

const FORWARD_PATH = "supabase/security-hardening-functions.sql";
const ROLLBACK_PATH = "supabase/security-hardening-functions-rollback.sql";

const SEARCH_PATH_FUNCTIONS = [
  "public.order_item_matches_event()",
  "public.set_updated_at()",
  "public.stores_set_updated_at()",
  "public.voucher_issue_payload(uuid, numeric, numeric, text, boolean)",
  "public.vouchers_block_delete()",
  "public.redemptions_guard_update()",
  "public.vouchers_set_updated_at()",
  "public.settlements_block_delete()",
];

const PUBLIC_REVOKE_FUNCTIONS = [
  "public.rls_auto_enable()",
  "public.order_item_matches_event()",
  "public.set_updated_at()",
  "public.stores_set_updated_at()",
];

const OPEN_TRIGGER_FUNCTIONS = [
  "public.order_item_matches_event()",
  "public.set_updated_at()",
  "public.stores_set_updated_at()",
];

const ALREADY_RESTRICTED_FUNCTIONS = [
  "public.voucher_issue_payload(uuid, numeric, numeric, text, boolean)",
  "public.vouchers_block_delete()",
  "public.redemptions_guard_update()",
  "public.vouchers_set_updated_at()",
  "public.settlements_block_delete()",
];

describe("Supabase function security hardening SQL", () => {
  const forward = fs.readFileSync(path.join(root, FORWARD_PATH), "utf8");
  const rollback = fs.readFileSync(path.join(root, ROLLBACK_PATH), "utf8");

  it("marks the forward migration as not applied to Production and avoids destructive DDL", () => {
    assert.match(forward, /NOT APPLIED to Production/);
    assert.doesNotMatch(forward, /\bdrop\s+(table|function|trigger|schema)\b/i);
    assert.doesNotMatch(forward, /\btruncate\b/i);
    assert.doesNotMatch(forward, /\bdelete\s+from\b/i);
    assert.doesNotMatch(forward, /\bcreate\s+policy\b/i);
  });

  it("revokes PUBLIC, anon, and authenticated EXECUTE on rls_auto_enable and open triggers", () => {
    for (const sig of PUBLIC_REVOKE_FUNCTIONS) {
      assert.equal(
        forward.includes(`to_regprocedure('${sig}')`),
        true,
        `missing to_regprocedure guard for ${sig}`,
      );
      assert.equal(
        forward.includes(`revoke all on function ${sig} from public, anon, authenticated;`),
        true,
        `missing REVOKE for ${sig}`,
      );
    }
  });

  it("locks search_path = '' on all 8 advisor-flagged functions", () => {
    for (const sig of SEARCH_PATH_FUNCTIONS) {
      assert.equal(
        forward.includes(`to_regprocedure('${sig}')`),
        true,
        `missing to_regprocedure guard for ${sig}`,
      );
      assert.equal(
        forward.includes(`alter function ${sig} set search_path = '';`),
        true,
        `missing SET search_path = '' for ${sig}`,
      );
    }
  });

  it("has a complete reversible rollback file that restores exact Production grants and is skipped by CI", () => {
    assert.equal(Object.hasOwn(skippedSql, ROLLBACK_PATH), true);
    assert.equal(profiles.ci.includes(ROLLBACK_PATH), false);
    assert.equal(profiles.full.includes(ROLLBACK_PATH), false);
    assert.equal(profiles.seed.includes(ROLLBACK_PATH), false);

    assert.equal(profiles.ci.includes(FORWARD_PATH), true);
    assert.equal(profiles.full.includes(FORWARD_PATH), true);

    for (const sig of SEARCH_PATH_FUNCTIONS) {
      assert.equal(
        rollback.includes(`alter function ${sig} reset search_path;`),
        true,
        `rollback missing RESET search_path for ${sig}`,
      );
    }
    for (const sig of PUBLIC_REVOKE_FUNCTIONS) {
      assert.equal(
        rollback.includes(`grant execute on function ${sig} to public;`),
        true,
        `rollback missing GRANT EXECUTE TO PUBLIC for ${sig}`,
      );
    }
    for (const sig of OPEN_TRIGGER_FUNCTIONS) {
      assert.equal(
        rollback.includes(`revoke execute on function ${sig} from service_role;`),
        true,
        `rollback missing REVOKE service_role for ${sig}`,
      );
    }
    for (const sig of ALREADY_RESTRICTED_FUNCTIONS) {
      assert.equal(
        rollback.includes(`grant execute on function ${sig} to public;`),
        false,
        `rollback must NOT grant PUBLIC on already-restricted function ${sig}`,
      );
    }
    assert.equal(
      rollback.includes("alter function public.rls_auto_enable() reset search_path;"),
      false,
      "rollback must preserve rls_auto_enable search_path = 'pg_catalog'",
    );
  });
});
