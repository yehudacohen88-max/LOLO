import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getAdminSession } from "@/lib/admin/session";
import { loadCommercialReadiness } from "@/lib/readiness/load";

export const metadata: Metadata = { title: "מוכנות מסחרית | LOLO" };
export const dynamic = "force-dynamic";

const OWNER_LABELS: Record<string, string> = {
  founder: "החלטת מייסד",
  external: "ספק חיצוני",
  legal: "משפטי",
  code: "קוד",
};

export default async function AdminReadinessPage() {
  const session = await getAdminSession();
  if (!session) {
    redirect("/admin");
  }

  const readiness = await loadCommercialReadiness();

  return (
    <main dir="rtl" className="mx-auto flex w-full max-w-6xl flex-1 flex-col px-5 py-10 sm:px-8">
      <header>
        <h1 className="text-2xl font-bold sm:text-4xl">מוכנות מסחרית</h1>
        <p className="mt-2 text-base text-muted">
          מה עוד חוסם אירוע מסחרי אמיתי. העמוד לקריאה בלבד ואינו מציג ערכי הגדרות או סודות.
        </p>
      </header>

      <section
        aria-label="סיכום מוכנות להשקה"
        className="mt-6 grid gap-3 rounded-3xl border border-border bg-white p-5 sm:grid-cols-4"
      >
        <div>
          <p className="text-sm text-muted">מוכן להשקה מסחרית</p>
          <p className={`text-xl font-bold ${readiness.launchReady ? "text-emerald-700" : "text-brand"}`}>
            {readiness.launchReady ? "כן" : "לא"}
          </p>
        </div>
        <div>
          <p className="text-sm text-muted">פריטים מוכנים</p>
          <p className="text-xl font-bold">{readiness.readyCount}</p>
        </div>
        <div>
          <p className="text-sm text-muted">חסמים פתוחים</p>
          <p className="text-xl font-bold">{readiness.blockerCount}</p>
        </div>
        <div>
          <p className="text-sm text-muted">מוכנות הקוד</p>
          <p className="text-xl font-bold">{readiness.codeReady ? "מוכן" : "חסר קוד"}</p>
          <p className="text-xs text-muted">
            {readiness.externalOrFounderBlocked
              ? "החסמים הנותרים חיצוניים, משפטיים או החלטות מייסד"
              : "אין חסמים חיצוניים"}
          </p>
        </div>
      </section>

      <section aria-label="ספקי שירות" className="mt-8">
        <h2 className="text-xl font-bold">ספקי שירות</h2>
        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          {readiness.providers.map((provider) => (
            <article key={provider.pillar} className="rounded-3xl border border-border bg-white p-5">
              <div className="flex items-center justify-between gap-3">
                <h3 className="font-bold">{provider.label}</h3>
                <span
                  className={`rounded-full px-3 py-1 text-xs font-semibold ${
                    provider.liveReady ? "bg-emerald-50 text-emerald-700" : "bg-brand-soft text-brand"
                  }`}
                >
                  {provider.liveReady ? "מוכן לפעילות חיה" : "חסום לפעילות חיה"}
                </span>
              </div>
              <p className="mt-2 text-sm text-muted">מצב פעיל: {provider.modeLabel}</p>
              <ul className="mt-3 flex flex-col gap-1 text-sm">
                {provider.checks.map((check) => (
                  <li key={check.label}>
                    <span className={check.ok ? "text-emerald-700" : "text-brand"}>
                      {check.ok ? "✓" : "✗"}
                    </span>{" "}
                    {check.label}
                  </li>
                ))}
              </ul>
            </article>
          ))}
        </div>
      </section>

      {readiness.groups.map((group) => (
        <section key={group.id} aria-label={group.title} className="mt-8">
          <h2 className="text-xl font-bold">{group.title}</h2>
          <ul className="mt-4 flex flex-col gap-2">
            {group.items.map((entry) => (
              <li
                key={entry.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-border bg-white px-4 py-3 text-sm"
              >
                <span className="font-semibold">{entry.label}</span>
                <span className="flex items-center gap-2">
                  {!entry.ready ? (
                    <span className="rounded-full bg-brand-soft px-2 py-0.5 text-xs text-muted">
                      {OWNER_LABELS[entry.owner]}
                    </span>
                  ) : null}
                  <span className={entry.ready ? "text-emerald-700" : "text-brand"}>
                    {entry.ready ? "מוכן" : "חסם"} · {entry.detail}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </main>
  );
}
