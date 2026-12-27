import { cookies } from "next/headers";
import { logAccessDenied } from "@/lib/monitoring/access-log";
import { NextResponse } from "next/server";
import { adminPasswordMatches } from "@/lib/admin/password";
import {
  ADMIN_SESSION_COOKIE,
  adminSessionCookieOptions,
  createAdminSessionToken,
} from "@/lib/admin/session";
import {
  AUDIT_ACTIONS,
  auditActor,
  auditSubject,
  recordSensitiveAudit,
} from "@/lib/audit/sensitive";
import {
  clearLoginFailures,
  clientIpFromRequest,
  LOGIN_LIMIT_MESSAGE,
  loginAttemptAllowed,
  loginRetryAfterSeconds,
  recordLoginFailure,
} from "@/lib/security/login-limit";
import {
  isServiceUnavailable,
  serviceUnavailableMessage,
} from "@/lib/security/required-secret";

const GENERIC_ERROR = "קוד הניהול שגוי.";

function limitedResponse(ip: string) {
  const retryAfter = loginRetryAfterSeconds("admin", ip);
  logAccessDenied({ scope: "admin", route: "/api/admin/login", status: 429 });
  return NextResponse.json(
    { error: LOGIN_LIMIT_MESSAGE },
    {
      status: 429,
      headers: retryAfter ? { "Retry-After": String(retryAfter) } : undefined,
    },
  );
}

export async function POST(request: Request) {
  const ip = clientIpFromRequest(request);
  if (!loginAttemptAllowed("admin", ip)) {
    return limitedResponse(ip);
  }

  try {
    const body = (await request.json()) as { password?: unknown };
    const password = typeof body.password === "string" ? body.password : "";
    if (!adminPasswordMatches(password)) {
      recordLoginFailure("admin", ip);
      await recordSensitiveAudit({
        actor: auditActor("anonymous"),
        action: AUDIT_ACTIONS.authAdminLoginFailed,
        subject: auditSubject("auth", "admin"),
        metadata: { outcome: "invalid_credentials" },
      });
      logAccessDenied({ scope: "admin", route: "/api/admin/login", status: 401 });
      return NextResponse.json({ error: GENERIC_ERROR }, { status: 401 });
    }

    const token = createAdminSessionToken();
    const jar = await cookies();
    jar.set(ADMIN_SESSION_COOKIE, token, adminSessionCookieOptions());
    clearLoginFailures("admin", ip);
    await recordSensitiveAudit({
      actor: auditActor("admin"),
      action: AUDIT_ACTIONS.authAdminLogin,
      subject: auditSubject("auth", "admin"),
      metadata: { outcome: "success" },
    });
    return NextResponse.json({ ok: true });
  } catch (error) {
    if (isServiceUnavailable(error)) {
      return NextResponse.json(
        { error: serviceUnavailableMessage(error) },
        { status: 503 },
      );
    }
    console.error("[LOLO] admin login", {
      message: error instanceof Error ? error.message : "unknown",
    });
    recordLoginFailure("admin", ip);
    await recordSensitiveAudit({
      actor: auditActor("anonymous"),
      action: AUDIT_ACTIONS.authAdminLoginFailed,
      subject: auditSubject("auth", "admin"),
      metadata: { outcome: "error" },
    });
    logAccessDenied({ scope: "admin", route: "/api/admin/login", status: 401 });
      return NextResponse.json({ error: GENERIC_ERROR }, { status: 401 });
  }
}
