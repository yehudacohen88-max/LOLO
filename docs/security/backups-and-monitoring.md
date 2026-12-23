# Backups and monitoring

Nothing in this change buys a backup add-on, a log drain, or an error tracker. Nothing here queries Production or changes a Supabase setting.

## What was observed

The Production project ref is `fafvveudrlovaozazkny`. The Supabase connection available while writing this note does not include that project, so this document does not claim a plan, a backup list, or a point-in-time recovery setting for it. No SQL was run against it.

## What Supabase publishes

From the Supabase database backups guide (read 24 November 2026, https://supabase.com/docs/guides/platform/backups):

- Pro, Team, and Enterprise projects get daily physical backups. Retention in the dashboard is 7 days on Pro, 14 on Team, and up to 30 on Enterprise.
- Free projects do not get those dashboard backups. Supabase's guidance for the free tier is to export with the Supabase CLI `db dump` command and keep copies off the platform.
- Point-in-time recovery is a paid add-on for Pro, Team, and Enterprise, and it needs at least a Small compute add-on. While it is on, daily backups are not also taken. The published list price starts near 100 USD per month for 7 days of recovery.
- Database backups do not include Storage objects. Restoring a backup does not put back a file deleted from Storage after that backup.
- Deleting a project deletes its backups.

A person with access to that project should open Database, then Backups, and write down whether any backup is listed and whether point-in-time recovery is on. That check is read-only. This repository does not perform it and does not recommend turning the add-on on.

If the project is on the Free plan, there is no automatic backup until someone chooses to pay or a person takes an off-site dump from a trusted machine. Do not commit a dump. Do not run a dump from GitHub Actions. Do not point `supabase db dump` at Production from the scripts in this repo. Those scripts refuse any host that is not loopback.

Restore, if a backup exists, is a dashboard action by a person. The project is unavailable while it restores. This repo cannot restore Production, and CI must not try.

## Monitoring

The repo has no Sentry project, no OpenTelemetry exporter, and no health route beyond the app itself. There is nothing to purchase in this change.

What exists today:

- Vercel keeps deployment and runtime logs for the hosted app.
- Supabase keeps API and database logs in its dashboard for the project.
- Missing schema is already fail-closed in the app: checkout, vouchers, and settlements return a Hebrew unavailable or "not enabled yet" message and log a server-side code. The audit helper does the same kind of fail-soft skip when `audit_events` is absent, and it does not log the row.

A later monitoring pass, still without buying a product until someone asks, can be:

1. A person looks at Vercel runtime errors for 5xx on `/api/payments`, `/api/store/redeem`, and `/api/admin` after a deploy.
2. A person exports Supabase advisors read-only before any new SQL that pins `search_path` on existing functions. Do not add `supabase/function-search-path.sql` until that export lists the functions. The new audit trigger functions in `supabase/audit-events.sql` already set `search_path` to empty.
3. Treat a log line `[LOLO] audit_events insert skipped` with reason `unavailable` as the signal that the audit file is still not applied. The user-facing action should still succeed.
4. Leave rate limits as they are: in-memory limits are active, and the Vercel Firewall rules named in `docs/upload-rate-limit-proposal.md` stay unpublished until someone with firewall access creates them.

## When something looks wrong

- Hebrew "השירות אינו זמין כרגע" on a page that needs the database usually means a required env var is missing, or the service role was removed. Preview should fail that way rather than use Production. See `docs/security/preview-environment.md`.
- "הנפקת השוברים עדיין לא הופעלה." means `supabase/vouchers.sql` is not on that database.
- "ההתחשבנות עדיין לא הופעלה." means `supabase/settlements.sql` is not on that database. That is still the Production state. Do not apply it from CI.
- Do not re-run `supabase/schema.sql` on a database that already had `supabase/events-anon-read.sql`. That reopens anonymous reads. Run the anonymous-read file again afterwards if it happens.
- The 24 Nov 2026 Production read already has no policies on events and event gifts. `supabase/events-anon-read.sql` is not a pending Production migration. It stays in the local and CI order.
- Do not restore Production from a laptop, and do not run `supabase/demo-seed.sql` or `supabase/demo-cleanup.sql` against it.


## Structured monitor events & zero-silent-loss audit policy

All operational monitor alerts emit one single-line JSON object to `console.error` with `"lolo": "monitor"` (via `lib/audit/monitor-log.ts`) so log filters and alerts can match fixed keys cleanly without exposing secrets or PII:

- **`audit_write_failed`** (`severity: "critical" | "warning"`): emitted on **every** failed write to `audit_events` (no per-instance suppression), including `recordAuditEvent`, `recordSensitiveAudit` (including unexpected throws), `requireCriticalAuditWriteAhead`, and `recordDeskAudit`. Fields: `action`, `actorRole` (prefix before `:`), `subjectType`, `subjectId`, `errorCode` (`^[A-Z0-9]{0,10}$`), `reason`, `timestamp`. Never logs metadata, DB error text, IPs, emails, tokens, JWTs, `pbkdf2$`, or redemption codes.
- **`access_denied`** (`severity: "warning"`): emitted from protected admin/store/host/beta login and API 401/403/429 paths (`lib/monitoring/access-log.ts`), rate-capped to at most 1 log per 60 seconds per `scope|route|status` per instance, reporting `suppressedCount`. Uses static route templates only (never raw URLs, query params, IPs, or credentials).
- **`shared_limit_degraded`** (`severity: "warning"`): emitted when Vercel Firewall shared rate-limit checks fail (`lib/security/guest-shared-limit.ts` and `lib/security/upload-shared-limit.ts`), throttled to at most 1 log per 5 minutes per limit `id` with `suppressedCount`, while keeping fail-open + in-memory fallback behavior.

### Write-ahead fail-closed policy for critical mutations

Every `AUDIT_ACTIONS` entry is classified in `AUDIT_CRITICALITY` (`lib/audit/sensitive.ts`):

- **14 critical mutations** (`settings.guest_fee.update`, `settings.settlement.update`, `store.create`, `store.update`, `store.active.toggle`, `store.redemption_code.rotate`, `settlement.create`, `settlement.pay`, `settlement.cancel`, `voucher.cancel`, `order.cancel`, `order.refund`, `voucher.redeem`, `voucher.issue`) execute `requireCriticalAuditWriteAhead` (`lib/audit/critical.ts`) **before** performing the mutation, writing `<action>.requested`. If write-ahead fails, a critical `audit_write_failed` event is logged, the mutation is skipped, and the route returns HTTP 503. Support notes (`lib/desk/notes.ts`) remain fail-closed (503) and emit the same structured `audit_write_failed` event.
- **Standard flows** (auth logins/logout, notification/document retries) remain fail-safe so user flows succeed while every audit failure logs a `warning` `audit_write_failed` event.
- **Redemption code rotation edge case:** if `store.redemption_code.rotate.requested` succeeded and rotation completed, but the post-rotation completion audit row fails, the route still returns the newly rotated code with `auditCompletionRecorded: false` and emits a critical `audit_write_failed` log.

### Operational health & beta gate

- `/api/health` includes a read-only `components.audit` (`"ok" | "unavailable" | "not_configured"`) via a bounded `GET /rest/v1/audit_events?select=id&limit=1` probe. It does not change the overall HTTP status and exposes no row counts, IDs, or configuration.
- `/admin/audit` displays a read-only status strip showing whether `audit_events` is reachable and the last check timestamp.
- `proxy.ts` allows only the platform-internal `/.well-known/vercel/rate-limit-api/<id>` path through the beta gate so `@vercel/firewall` shared rate-limit checks do not fail with HTTP 307 while all application routes remain gated.

### Optional alert webhook (`LOLO_ALERT_WEBHOOK_URL`)

- Optional and **unset by default** (completely inert when unset).
- When set to a valid `https://` URL, `emitMonitorEvent` sends a best-effort `POST` with a 2-second timeout carrying the exact scrubbed JSON payload; failures are ignored and never block or throw.
