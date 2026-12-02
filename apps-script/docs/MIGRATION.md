# خطة الترحيل وجدول المقارنة: n8n ← Google Apps Script

## 1. ما تم فحصه في النسخة الأصلية

فُحص المستودع على `main` (الدمج `f2021e7`، PR #1): الكود في `src/` (المنطق الفعلي المختبر)، مولّد الـ workflows `scripts/build-workflows.js` والـ 8 workflows الناتجة، مخطط ودوال PostgreSQL في `database/migrations/`، الوثائق في `docs/`، والاختبارات (`tests/unit`، `tests/workflows`، `tests/db`، `tests/e2e`) وتقرير الاختبارات `reports/test-report.md`.

لم يُعتبر أي شيء منفذًا لمجرد وجود ملف: كل وظيفة في الجدول أدناه رُبطت بالدالة التي تنفذها فعلًا في النسخة القديمة وبالاختبار الذي يغطيها.

**مراجعة ما قبل الدمج (2 ديسمبر 2026):** لم تُعتبر الوظيفة مكتملة لمجرد وجود اختبار لها. لكل صف قُرئ كود النسختين ومُسح المسار الفعلي (من المشغّل إلى رسالة Telegram)، وجُرّب على المحاكاة سيناريو الفشل المقابل، ولأهم الضمانات (التفويض، منع التكرار، عدم استدعاء AI، المطابقة) عُطّل الكود عمدًا للتأكد أن الاختبار يفشل فعلًا. نتيجة المراجعة: نُقل الصفان 20 و23 (كانا ⛔)، وأصبح الصف 19 مكتملًا، وأُضيف الصف 36، وأُصلحت مشكلتان لم تغطهما الاختبارات: رسالة Gmail لا يمكن تحليلها كانت تسد القائمة، وانتهاء مهلة Telegram كان يُعاد تلقائيًا فقد يكرر الإشعار. ملاحظة: النسخة القديمة أيضًا **لم تُختبر مع الخدمات الحقيقية** (حسب تقريرها: «No real Google, Gemini, OpenAI or Telegram API calls were made»).

## 2. ما تغيّر جذريًا ولماذا

| في n8n | في Apps Script | السبب |
|---|---|---|
| PostgreSQL (طوابير، لقطات، سجل أحداث كامل) | Script Properties (مؤشرات وقوائم صغيرة محدودة) + ملف حالة واحد في مجلد بيانات التطبيق في Drive | لا قاعدة بيانات مستضافة. المطلوب: عدم تخزين تاريخ الأحداث كاملًا. |
| خادم دائم + Webhook لـ Telegram عبر HTTPS (Caddy) | مشغّل زمني كل 5 دقائق + Polling (`getUpdates`) | لا خادم. Web App في Apps Script غير مناسب كـ Webhook (إعادة توجيه 302، ولا يمكن التحقق من الترويسة السرية). |
| OAuth عبر n8n (عميل Web في Google Cloud) | تفويض Apps Script المدمج | لا حاجة لمشروع Google Cloud أو Client Secret. |
| Polling كل دقيقة | كل 5 دقائق افتراضيًا (قابل للتغيير) | حصة 90 دقيقة تشغيل يوميًا للحسابات الشخصية. |
| ملخص يومي بـ Cron 21:00 | فحص في كل تشغيل: أول تشغيل بعد 21:00 | المشغّل اليومي في Apps Script ينفذ «في وقت ما خلال الساعة»؛ الفحص الدوري أدق (خلال 5 دقائق). |
| صلاحيات `gmail.readonly` + `drive.readonly`/metadata عبر n8n | `gmail.readonly` + `drive.metadata.readonly` + `drive.appdata` | أقل صلاحيات ممكنة. |
| إشعار بدون AI = مقتطف Gmail فقط | مقتطف Gmail + استخراج محلي للطلبات والمواعيد | المطلوب الجديد: الإشعار يتضمن الطلبات والمواعيد حتى بدون AI، دون إرسال المحتوى لأي جهة. |

## 3. جدول ربط الوظائف

الحالة: ✅ منفذة ومختبرة آليًا · 🟡 منفذة بشكل مختلف أو جزئي · ⛔ غير منقولة (مع السبب).

| # | الوظيفة في النظام القديم | أين كانت (n8n) | التنفيذ الجديد (apps-script/src) | الاختبار الآلي | الحالة |
|---|---|---|---|---|---|
| 1 | مراقبة كل البريد الوارد عبر History API | WF 01، `src/gmail/history.js` | `11_gmail.gs` `gmailCollect_`، `extractAddedIds_` | gmail: pagination، exactly once | ✅ |
| 2 | عدم إرسال البريد القديم عند أول تشغيل | WF 08 baseline | `gmailInit_` (historyId الحالي) | gmail: first run | ✅ |
| 3 | منع التكرار | جداول PostgreSQL + dedupe_key | قائمة انتظار + حلقة `ring.gmail.seen` + علامة in-flight | gmail: exactly once، crash cases | ✅ |
| 4 | استرجاع بعد انتهاء historyId (404) | WF 08 backfill | `gmailRecover_` (messages.list منذ آخر مزامنة) | gmail: expired history | ✅ |
| 5 | تحليل HTML وPlain Text، العربية والإنجليزية، الترميزات | `src/gmail/parse.js`، `src/common/text.js` | `10_gmail_parse.gs`، `01_text.gs` (Utilities بدل TextDecoder) | gmail: parse ×6 | ✅ |
| 6 | المرفقات: العدد والأسماء فقط، بدون تنزيل | `parse.js` | `walkParts_`/`attachmentName_` | gmail parse، ai: attachments | ✅ |
| 7 | استبعاد المسودات والمرسل وSpam/Trash | `isIncoming` | `isIncoming_` + إعدادات | gmail: isIncoming، skipped | ✅ |
| 8 | قالب إشعار Gmail العربي | `src/notifications/format.js` | `40_format.gs` `formatGmailNotification_` | gmail، ai | ✅ (أُضيفت الطلبات والمواعيد المحلية) |
| 9 | ملخص AI عبر Gemini/OpenAI، مزود واحد، 12,000 حرف، معطل افتراضيًا | WF 03، `src/ai/*` | `30_ai.gs` | ai ×12 | ✅ |
| 10 | الرجوع لمقتطف Gmail عند فشل AI | `fallbackSummary` | `localSummary_` | ai: failure | ✅ |
| 11 | مراقبة My Drive بكل المجلدات عبر Changes API | WF 02، `src/drive/classify.js` | `21_drive.gs` | drive ×15 | ✅ |
| 12 | تصنيف العمليات (12 نوعًا) | `classifyChange` | `20_drive_classify.gs` (نفس المنطق) | drive: detects… | ✅ |
| 13 | لقطات الملفات للمقارنة | جدول `drive_files` | ملف الحالة في appDataFolder (مضغوط) | drive: token persists، baseline | ✅ |
| 14 | تسجيل الملفات الحالية بصمت | WF 08 | `driveBaselineStep_` (قابل للاستئناف) | drive: silent، large baseline | ✅ |
| 15 | مسار المجلد | دالة SQL | `folderPath_` | drive: create/move | ✅ |
| 16 | تجميع الدفعات الكبيرة | WF 02 burst | `formatDriveBurst_` | drive: 1,250 changes | ✅ |
| 17 | تهدئة تعديلات Docs | `modify_cooldown_minutes` | `applyCooldown_` | drive: cooldown | ✅ |
| 18 | استبعاد Shared Drives | `includeItemsFromAllDrives=false` | `CHANGE_LIST_ARGS` + فلترة `driveId` | drive: Shared Drive filter | ✅ |
| 19 | رمز صفحة Drive غير صالح | WF 08 `recover_drive` + مطابقة كاملة | `driveTokenReset_`: رمز جديد، اللقطات تبقى، مطابقة كاملة فورية + تنبيه | reconcile: rejected page token؛ drive: invalid token | ✅ (كان 🟡 في المراجعة الأولى) |
| 20 | مطابقة دورية يومية 03:30 (Drive + Gmail 48 ساعة) | WF 08 reconcile | `22_drive_reconcile.gs`: `driveReconcileStep_` (قائمة كاملة ← تحقق من الغائب بـ files.get) و`gmailReconcileStep_` (`12_gmail_ledger.gs`: سجل تسليم + صفحات بنقاط استئناف، بلا حد للعدد منذ 2.2.0)؛ قابلة للاستئناف؛ `DAILY_RECONCILE_TIME` | reconcile ×9، gmail-reconcile ×8 (500 رسالة) | ✅ فرق واحد: الحذف يُؤكَّد بـ 404 قبل الإشعار. حذف البيانات القديمة (`purge_old`) غير لازم |
| 21 | البوت: مالك واحد، رفض الغرباء بمعدل محدود | WF 07، `src/telegram/router.js` | `50_telegram.gs` `routeUpdate_`، `shouldAnswerStranger_` | telegram ×11 | ✅ |
| 22 | الأوامر `/start /status /today /gmail /drive /help` + أسماء عربية | `views.js` | `viewStart_`…`viewDrive_` | telegram: every command | ✅ |
| 23 | زر «التفاصيل» وأوامر `/g_<id>` `/d_<id>` | WF 07 callback | `55_details.gs`: زر inline، `callback_query` عبر Polling، سجل محدود في appDataFolder (200 لكل نوع، 14 يومًا)، إعادة بناء تفاصيل Gmail من Gmail محليًا | details ×11 | ✅ الرد خلال دقائق وليس فورًا؛ تفاصيل Drive الأقدم من 14 يومًا غير متاحة؛ لا زر على الرسالة المجمّعة |
| 24 | استقبال الأوامر عبر Webhook موثق بـ secret token | WF 07 | Polling بـ `getUpdates` بدون رابط عام | telegram: offset، 409 | 🟡 أكثر أمانًا، والرد خلال دقائق |
| 25 | إعادة المحاولة ومعالجة أخطاء Telegram | WF 04 dispatcher | `fetchJson_` (429 retry_after، 5xx) + نص عادي عند خطأ HTML | telegram: 429 | ✅ |
| 26 | الملخص اليومي 21:00 القاهرة، مرة واحدة | WF 05، `dailyDue` | `61_digest.gs` `digestDue_` + علامة in-flight | digest ×8 | ✅ (+ إرسال متأخر إذا فات) |
| 27 | تنبيهات الأخطاء بالعربية مع تقليل التكرار | WF 06، `errors.js` | `recordFailure_` (بعد 3 مرات، مرة كل 6 ساعات) + رسالة تعافي | runtime: alerts | ✅ |
| 28 | فحص صحة دوري (تراكم الطوابير) | WF 06 health_check | `/status` يعرض الطوابير والأخطاء والمطابقة والإشعارات غير المؤكدة؛ التنبيه بعد 3 إخفاقات متتالية؛ رسالة لا يمكن تحليلها لا تسد القائمة | telegram: status؛ runtime: alerts؛ gmail: unparsable | 🟡 لا يمكن لـ Apps Script التنبيه إذا لم يعمل أصلًا (مشغّل محذوف أو حصة منتهية طوال اليوم)، بينما كان WF 06 منفصلًا |
| 29 | إخفاء الأسرار من الأخطاء | `redact` | `redact_` (+ مفاتيح Gemini `AIza`) | runtime: redacted، ai: keys | ✅ |
| 30 | فحص الأسرار في CI | `scripts/secret-scan.js` | نفس الأداة + اختبار للمجلد الجديد + CI مستقل | repository: secrets | ✅ |
| 31 | النسخ الاحتياطي والاستعادة (pg_dump) | `scripts/backup.sh` | لا يلزم؛ الحالة قابلة لإعادة البناء | — | 🟡 انظر OPERATIONS |
| 32 | إيقاف/تشغيل (`aswan-ctl.sh`) | Docker | `pauseMonitoring` / `resumeMonitoring` / `skipBacklogAndResumeFromNow` / `uninstall` | runtime | ✅ |
| 33 | حقول AI الإضافية (`important_info`، `important_dates`، `response_requests`) | `SUMMARY_SCHEMA` | حُذفت من المخطط (تظهر الإجراءات والمواعيد وطلب الرد فقط) | ai: validate | 🟡 مخرجات أقصر = تكلفة أقل؛ المطلوب الجديد لا يحتاجها |
| 34 | منع تشغيلين متزامنين | أقفال PostgreSQL | `LockService` | runtime: lock ×3 | ✅ |
| 35 | حدود التنفيذ والحصص | غير مطلوب في n8n | `hasTime_`، `QuotaError`، دفعات محدودة | runtime: budget، quota | ✅ جديد |
| 36 | إعادة إرسال الإشعارات الفاشلة | WF 04 `delivery_retry_candidates` | العنصر يبقى في القائمة حتى يؤكد Telegram الاستلام؛ 3 محاولات في التشغيل ثم تراجع 10←60 دقيقة؛ عدادات التسليم في `/status`؛ انتهاء المهلة يُعد «غير مؤكد» ولا يُعاد | telegram-delivery ×5، runtime: timeout، network down | ✅ (المهلة الملتبسة: فقد محتمل بدل تكرار، موثق) |

## 4. خطوات الترحيل الموصى بها

1. **لا تحذف شيئًا من نسخة n8n.** هي باقية في المستودع كما هي.
2. ثبّت نسخة Apps Script حسب [INSTALL.md](INSTALL.md). يمكنك استخدام **نفس بوت Telegram** أو بوت جديد للتجربة.
   - **بوت جديد (موصى به للتجربة):** يعمل بالتوازي مع n8n دون تعارض. ستصلك الإشعارات مرتين خلال فترة التجربة.
   - **نفس البوت:** `setup` يلغي Webhook الخاص بـ n8n، فتتوقف أوامر n8n. أوقف n8n أولًا (`docker compose stop n8n`) لتجنب أن يعيد n8n تسجيل الـ Webhook عند إعادة تشغيله.
3. شغّل `runIntegrationTests` ثم اختبر عمليًا (بريد بمرفق، ملف جديد، إعادة تسمية، نقل، مشاركة، حذف، الأوامر).
4. راقب يومًا كاملًا حتى يصل الملخص اليومي.
5. عند الاطمئنان: أوقف نسخة n8n (`docker compose down`) وألغِ الخادم إن أردت. لا تحذف بياناتها حتى تتأكد.

## الرجوع إلى نسخة n8n

1. في Apps Script شغّل `uninstall` (يوقف المشغّل).
2. شغّل نسخة n8n كالمعتاد (`docker compose up -d`). عند بدء التشغيل تعيد n8n تسجيل الـ Webhook الخاص بها على البوت.
3. نسخة n8n تكمل من نقاط متابعتها في PostgreSQL. أي رسائل وصلت أثناء عمل نسخة Apps Script ستُرسل منها أيضًا إذا كانت ضمن نافذة الاسترجاع (قد يحدث تكرار لهذه الفترة فقط).

لا يوجد تحويل بيانات بين النسختين: كل نسخة تحتفظ بحالتها الخاصة، فالرجوع لا يتطلب أي ترحيل بيانات.
