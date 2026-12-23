import { NextResponse } from "next/server";
import { getAdminSession } from "@/lib/admin/session";
import type { AuditWriter } from "@/lib/audit/record";
import {
  AUDIT_ACTIONS,
  auditActor,
  auditSubject,
  recordSensitiveAudit,
} from "@/lib/audit/sensitive";
import { isUuid, jsonAdminError, parseListLimit } from "@/lib/notifications/http";
import {
  listDocuments,
  loadDocumentOrder,
  loadDocumentSettings,
  orderHasRecordedRefund,
  SupabaseDocumentStore,
} from "./repository";
import {
  DocumentRetryError,
  retryOrderDocument,
  type DocumentRetryAction,
  type DocumentRetryDeps,
} from "./retry";
import { DocumentConfigError } from "./settings";
import type { StoredDocument } from "./types";

export async function handleDocumentsList(
  request: Request,
  deps?: {
    listDocs?: (query: { limit: number; orderId?: string }) => Promise<StoredDocument[]>;
  },
) {
  const session = await getAdminSession();
  if (!session) {
    return NextResponse.json({ error: "אין הרשאה." }, { status: 401 });
  }

  const url = new URL(request.url);
  const orderId = url.searchParams.get("orderId")?.trim() ?? "";
  if (orderId && !isUuid(orderId)) {
    return NextResponse.json({ error: "מזהה הזמנה אינו תקין." }, { status: 400 });
  }

  try {
    const listFn = deps?.listDocs ?? listDocuments;
    const documents = await listFn({
      limit: parseListLimit(url.searchParams.get("limit")),
      orderId: orderId || undefined,
    });
    return NextResponse.json({ documents });
  } catch (error) {
    return jsonAdminError(error, "טעינת המסמכים נכשלה.");
  }
}

export async function handleDocumentRetry(
  request: Request,
  deps?: DocumentRetryDeps & { auditWriter?: AuditWriter },
) {
  const session = await getAdminSession();
  if (!session) {
    return NextResponse.json({ error: "אין הרשאה." }, { status: 401 });
  }

  let body: { orderId?: unknown; action?: unknown };
  try {
    body = (await request.json()) as { orderId?: unknown; action?: unknown };
  } catch {
    return NextResponse.json({ error: "בקשה אינה תקינה." }, { status: 400 });
  }

  const orderId = typeof body.orderId === "string" ? body.orderId.trim() : "";
  if (!isUuid(orderId)) {
    return NextResponse.json({ error: "מזהה הזמנה אינו תקין." }, { status: 400 });
  }
  const action: DocumentRetryAction | null =
    body.action === "issue" || body.action === "credit" ? body.action : null;
  if (!action) {
    return NextResponse.json({ error: "פעולת מסמך אינה תקינה." }, { status: 400 });
  }

  try {
    const resolved: DocumentRetryDeps = deps ?? {
      store: new SupabaseDocumentStore(),
      loadOrder: loadDocumentOrder,
      loadSettings: loadDocumentSettings,
      hasRecordedRefund: orderHasRecordedRefund,
    };
    const result = await retryOrderDocument({ orderId, action }, resolved);
    await recordSensitiveAudit(
      {
        actor: auditActor("admin"),
        action: AUDIT_ACTIONS.documentRetry,
        subject: auditSubject("order", orderId),
        metadata: {
          documentId: result.document.id,
          retryAction: action,
          kind: result.document.kind,
          status: result.document.status,
          idempotent: result.idempotent,
        },
      },
      deps?.auditWriter ? { writer: deps.auditWriter } : undefined,
    );
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof DocumentRetryError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
    }
    if (error instanceof DocumentConfigError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    return jsonAdminError(error, "ניסיון הפקת המסמך נכשל.");
  }
}
