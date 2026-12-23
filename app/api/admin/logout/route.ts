import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import {
  ADMIN_SESSION_COOKIE,
  adminSessionCookieOptions,
  getAdminSession,
} from "@/lib/admin/session";
import {
  AUDIT_ACTIONS,
  auditActor,
  auditSubject,
  recordSensitiveAudit,
} from "@/lib/audit/sensitive";

export async function POST() {
  const session = await getAdminSession();
  const jar = await cookies();
  jar.set(ADMIN_SESSION_COOKIE, "", {
    ...adminSessionCookieOptions(),
    maxAge: 0,
  });
  if (session) {
    await recordSensitiveAudit({
      actor: auditActor("admin"),
      action: AUDIT_ACTIONS.authAdminLogout,
      subject: auditSubject("auth", "admin"),
      metadata: { outcome: "success" },
    });
  }
  return NextResponse.json({ ok: true });
}
