# LOLO — חיבורי Sandbox לסליקה: Tranzila Finance ו-PayMe

מסמך זה מתעד את שכבת ה-Sandbox עבור שני ספקי הסליקה המועמדים — **Tranzila Finance** ו-**PayMe (ישראל)** — על בסיס הממשקים הקיימים ב-LOLO, **ללא בחירת ספק סופי וללא הפעלת כסף אמיתי**.

## עקרונות אבטחה ובידוד (Guardrails)
- `REAL_PROVIDER_ALLOWLIST` ו-`LIVE_ADAPTERS.payments` נשארים ריקים — אין שום חיוב או העברת כספים אמיתית.
- כל מתאם Sandbox נכשל סגור (`SandboxProviderNotConfiguredError`) כאשר אחד ממשתני הסביבה הנדרשים חסר.
- כל מתאם חוסם במפורש הרצה במצב `LOLO_PAYMENTS_MODE=live|production` או פנייה לשרתי Production (`live.payme.io`, `ng.payme.io`, שרת Tranzila שאינו Sandbox).
- קריאות רשת חיצוניות כבויות כברירת מחדל בבדיקות האוטומטיות (`sandbox_network_disabled`) ופועלות עם `SandboxHttpTransport` מוזרק ודטרמיניסטי.
- **LOLO אינה מחזיקה כספי לקוחות** (`loloHoldsFunds: false` כאילוץ ריצה). שחרור כספים לבית עסק נחסם ללא `legalArrangementRef` מאושר וללא רשומת מימוש (`redemptionId`) בפועל.

---

## מטריצת התאמה מול 7 הדרישות העסקיות

| # | דרישה עסקית | Tranzila Finance (Sandbox) | PayMe Israel (Sandbox) | מימוש ב-LOLO |
|---|---|---|---|---|
| 1 | מספר אורחים משלמים עבור מתנה משותפת (+ השלמת מארח) | **API מובנה** — Handshake V2 (`/v2/handshake/create`) הנועל סכום ל-20 דקות (`thtk`) + DirectNG iFrame | **API מובנה** — `/generate-sale` באגורות עם `transaction_id`, `seller_payme_id` ו-`custom_data` | `createCheckoutSession` עם תמיכה ב-`guest` ו-`host_top_up` |
| 2 | שובר אחד בלבד לבית העסק הנבחר (PR #52) | **נתמך** דרך שער השובר היחיד של LOLO | **נתמך** דרך שער השובר היחיד של LOLO | `evaluateGroupGiftSingleVoucherFunding` המחובר ל-`evaluateSingleVoucherGate` |
| 3 | ניהול כספי הלקוחות אצל גורם מורשה בכפוף להסדר משפטי | **דורש אישור ספק בכתב** (`requires_vendor_confirmation`, `writtenConfirmationReceived: false`) — נדרש אישור כתוב מ-Tranzila Finance להסדר החזקה אצל גורם מורשה | **דורש אישור ספק בכתב** (`requires_vendor_confirmation`, `writtenConfirmationReceived: false`) — נדרש אישור כתוב מ-PayMe להחזקת כספי מתנה משותפת אצל גורם מורשה | `CustodyHoldingRecord` (`loloHoldsFunds: false`), חוסם שחרור ללא `legalArrangementRef` |
| 4 | שחרור כספים לבית העסק רק על פי מימוש בפועל | **דורש אישור ספק בכתב** (`requires_vendor_confirmation`) — ה-API הציבורי מתעד סליקה ו-MASAV; ב-Sandbox מופקת רק הוראת תשלום מבוקרת (`masav_batch_instruction_prepared`) | **דורש אישור ספק בכתב** (`requires_vendor_confirmation`) — `/withdraw-balance` מדומה ב-Sandbox בלבד; טרם אושר בכתב כמנגנון שחרור לפי מימוש | `computeRedemptionPayout` + `releasePayoutForRedemption` |
| 5 | מימושים חלקיים והעברות חלקיות | **דורש אישור ספק בכתב** (`requires_vendor_confirmation`) — חישוב והוראת העברה חלקית מנוהלים ב-LOLO; נדרש אישור ממשק העברות חלקיות מול Tranzila Finance / MASAV | **דורש אישור ספק בכתב** (`requires_vendor_confirmation`) — משיכות חלקיות דרך `/withdraw-balance` מדומות ב-Sandbox; טרם אושרו בכתב מול PayMe | בדיקת יתרה מצטברת ואי-חריגה מעל הסכום שמומש בפועל |
| 6 | עמלת LOLO לפי המודל העסקי המאושר | **מובנה ב-LOLO** — קריאה דינמית מ-`store` / `platform_settings` ללא ערכים קשיחים | **מובנה ב-LOLO** — קריאה דינמית מ-`store` / `platform_settings` ללא ערכים קשיחים | `resolveCommissionPercent` + `splitCommission` (נכשל סגור אם חסרים הגדרות) |
| 7 | החזרים, Webhooks חתומים, התאמות ודוחות | **API מובנה** — `/v1/transaction/credit_card/create` (`txn_type: "credit"`), HMAC-SHA256, `/v1/transaction/get` | **API מובנה** — `/refund-sale`, חתימת `payme_signature` (דחיית `sale-create` לא חתום), `/get-transactions` + `/get-withdrawals` | `createRefund` (כולל שער אישור ל-`late_payment_exceptions`), `verifyWebhook`, `reconcileProviderReport` |

> **סטטוס אישור ספקים:** יכולות החזקת הכספים (custody), שחרור הכספים לפי מימוש והעברות חלקיות לבתי עסק **אינן מאושרות** עבור אף אחד משני הספקים. בקוד ובפלט ה-readiness (`sandboxCandidates[].capabilities` ו-`sandboxCandidates[].vendorFundsConfirmation`) הן מסומנות `requires_vendor_confirmation` עם `writtenConfirmationReceived: false`, עד לקבלת אישור **בכתב** מהספק. סימולציית Sandbox של קריאת API אינה מהווה אישור ספק.

---

## משתני סביבה נדרשים ל-Sandbox (Fail-Closed)

### Tranzila Finance Sandbox (`tranzila_finance_sandbox`)
- `TRANZILA_SANDBOX_TERMINAL`
- `TRANZILA_SANDBOX_APP_KEY`
- `TRANZILA_SANDBOX_SECRET`
- `TRANZILA_SANDBOX_WEBHOOK_SECRET`
- אופציונלי: `TRANZILA_SANDBOX_API_BASE_URL` (חייב להיות host של Sandbox), `TRANZILA_SANDBOX_MASAV_INSTITUTION_CODE`

### PayMe Israel Sandbox (`payme_sandbox`)
- `PAYME_SANDBOX_CLIENT_KEY`
- `PAYME_SANDBOX_SELLER_ID`
- `PAYME_SANDBOX_CALLBACK_SECRET`
- אופציונלי: `PAYME_SANDBOX_API_BASE_URL` (ברירת מחדל `https://sandbox.payme.io/api`; חוסם שרתי Production)

---

## חסמים מסחריים/טכניים אמיתיים שנותרו מול הספקים (לפני מעבר ל-Live)
1. **פתיחת חשבונות ומפתחות Sandbox רשמיים** משני הספקים (Tranzila Finance ו-PayMe) לצורך בדיקות קצה-לקצה מול שרתי ה-Sandbox האמיתיים.
2. **אישור משפטי ומסחרי להסדר החזקת הכספים** אצל גורם מורשה עבור מתנות משותפות עד למימוש השובר (ללא החזקת כספים אצל LOLO).
3. **אימות מנגנון העברת הכספים החלקית לבתי העסק**:
   - מול **Tranzila Finance**: אישור האם קיים ממשק API להעברות חלקיות לבתי עסק (split/payout) או שנדרש קוד מוסד MASAV והסדר סליקה ייעודי.
   - מול **PayMe**: אישור תצורת חשבון פלטפורמה (Partner) להחזקת כספי מתנה משותפת ושחרור משיכות חלקיות (`withdraw-balance`) לפי מימוש שובר.
