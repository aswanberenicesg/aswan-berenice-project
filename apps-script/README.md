# مشروع أسوان برنيس – إصدار Google Apps Script

**Aswan Berenice Project – Google Apps Script edition**

إشعارات عربية على Telegram لكل رسالة Gmail جديدة ولتغييرات Google Drive (My Drive)، مع ملخص يومي الساعة 9 مساءً بتوقيت القاهرة، ويعمل بالكامل داخل حساب Google الخاص بك: **بدون خادم VPS، بدون Docker، بدون n8n، بدون PostgreSQL، وبدون بطاقة بنكية.**

> هذا الإصدار مستقل في المجلد `apps-script/`. نسخة n8n الأصلية في جذر المستودع لم تُحذف ولم تُعدّل، ويمكن الرجوع إليها في أي وقت.

## ماذا يفعل

| الوظيفة | التفاصيل |
|---|---|
| 📧 Gmail | إشعار لكل رسالة واردة جديدة: المرسل وبريده، العنوان، ملخص عربي، الطلبات والإجراءات، المواعيد النهائية، وقت الاستلام، عدد المرفقات وأسماؤها، رابط فتح الرسالة. لا يُرسل نص الرسالة كاملًا، ولا تُفتح المرفقات أبدًا. |
| 📁 Google Drive | إنشاء، تعديل، إعادة تسمية، نقل، سلة المهملات، استعادة، حذف نهائي، إنشاء وإعادة تسمية المجلدات، المشاركة وتغيير الصلاحيات، في My Drive بكل مجلداته الفرعية. مع اسم الملف ونوعه والعملية والمسار والوقت والرابط. |
| 🤖 بوت Telegram | مالك واحد فقط. الأوامر: `/start` `/status` `/today` `/gmail` `/drive` `/help`، وزر «ℹ️ التفاصيل» تحت كل إشعار (والأوامر `/g_…` و`/d_…`). الردود خلال دقائق (بلا خادم). أي شخص آخر يُرفض دون كشف أي بيانات. |
| 🔄 المطابقة اليومية | الساعة 03:30: مقارنة كل ملفات My Drive بآخر حالة معروفة لكشف ما فات سجل التغييرات، ومراجعة بريد آخر 48 ساعة بدفعات قابلة للاستئناف دون حد للعدد ودون تكرار. وتعمل فورًا إذا رفضت Google رمز متابعة Drive. |
| 📊 الملخص اليومي | الساعة 9:00 مساءً بتوقيت القاهرة (يصل خلال دقائق من الموعد): عدد الرسائل والتغييرات، أهم الرسائل، الإجراءات، المواعيد النهائية. ملخص واحد فقط في اليوم. |
| 🧠 الذكاء الاصطناعي (اختياري) | **معطّل افتراضيًا.** عند تفعيله: Gemini (افتراضي، `gemini-3.5-flash-lite`) أو OpenAI (`gpt-6-luna`)، مزود واحد فقط، وبحد أقصى 12,000 حرف. عند فشله يُستخدم ملخص احتياطي محلي ولا يتوقف الإشعار. |

## البدء السريع (حوالي 20 دقيقة)

1. أنشئ بوت Telegram من **@BotFather** واحفظ الرمز ([الدليل](docs/INSTALL.md#2-إنشاء-بوت-telegram)).
2. افتح [script.google.com](https://script.google.com) ← **مشروع جديد**.
3. من **إعدادات المشروع** فعّل «إظهار ملف البيان appsscript.json»، ثم الصق محتوى [`dist/appsscript.json`](dist/appsscript.json).
4. احذف محتوى `Code.gs` والصق محتوى [`dist/Code.gs`](dist/Code.gs) بالكامل، ثم احفظ.
5. من **إعدادات المشروع ← خصائص النص البرمجي (Script properties)** أضف `TELEGRAM_BOT_TOKEN`.
6. أرسل `/start` للبوت، ثم شغّل الدالة `getMyTelegramId` وانسخ الرقم إلى `TELEGRAM_OWNER_ID`.
7. شغّل الدالة `setup` ووافق على الصلاحيات. ستصلك رسالة «تم الإعداد بنجاح» على Telegram.
8. (اختياري) شغّل `runIntegrationTests` للتحقق الحقيقي من Gmail وDrive وTelegram.

التفاصيل خطوة بخطوة في [docs/INSTALL.md](docs/INSTALL.md).

## الوثائق

| الملف | المحتوى |
|---|---|
| [docs/INSTALL.md](docs/INSTALL.md) | التثبيت الكامل لغير المبرمجين: المشروع، الخدمات المتقدمة، Telegram، الخصائص، الصلاحيات، التشغيل الأول، الذكاء الاصطناعي، التحديث |
| [docs/CONFIGURATION.md](docs/CONFIGURATION.md) | كل إعداد في Script Properties مع القيمة الافتراضية والمعنى |
| [config/script-properties.example.json](config/script-properties.example.json) | قالب الإعدادات (بدون أي أسرار) |
| [docs/OPERATIONS.md](docs/OPERATIONS.md) | التشغيل والإيقاف والاستئناف والاستعادة والتحديث والإزالة |
| [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) | استكشاف الأخطاء وحلولها |
| [docs/SECURITY.md](docs/SECURITY.md) | صلاحيات OAuth وأسبابها، حماية الأسرار، حدود Script Properties، الخصوصية وما يُرسل للذكاء الاصطناعي |
| [docs/LIMITATIONS.md](docs/LIMITATIONS.md) | القيود وما لا يمكن ضمانه في Apps Script |
| [docs/MIGRATION.md](docs/MIGRATION.md) | خطة الترحيل وجدول مقارنة كل وظيفة قديمة بتنفيذها الجديد، والرجوع للنسخة القديمة |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | التصميم الداخلي: المؤشرات، منع التكرار، الاستئناف، الحصص |
| [reports/TEST_REPORT.md](reports/TEST_REPORT.md) | تقرير الاختبارات الفعلية ونتائجها والاختبارات التي لم تُنفذ |

## محتوى المجلد

```
apps-script/
  dist/Code.gs            الملف الوحيد الذي تلصقه في محرر Apps Script (مولّد من src/)
  dist/appsscript.json    ملف البيان: الخدمات المتقدمة والصلاحيات والمنطقة الزمنية
  src/*.gs                الكود مقسمًا حسب الوظيفة (للمطورين)
  config/                 قالب Script Properties
  tests/                  الاختبارات الآلية (Node.js مع محاكاة كاملة لخدمات Google وTelegram وAI)
  scripts/build.js        يبني dist/ من src/
  docs/  reports/         الوثائق وتقرير الاختبارات
```

## للمطورين

```bash
cd apps-script
npm test          # 129 اختبارًا على الملف الذي سيُنشر فعلًا (dist/Code.gs) بمحاكاة كاملة
npm run build     # بعد أي تعديل في src/
npm run check     # يتأكد أن dist/ محدّث (يعمل في CI)
node ../scripts/secret-scan.js   # فحص الأسرار في الملفات وكل سجل Git
```

لا يحتاج أي حزمة خارجية (`npm install` غير مطلوب). يمكن أيضًا النشر عبر [clasp](docs/INSTALL.md#ملحق-النشر-عبر-clasp-للمطورين) من مجلد `dist/`.

**مهم:** الاختبارات الآلية تستخدم محاكاة. الاتصال الحقيقي بـ Gmail وDrive وTelegram وGemini/OpenAI **لم يُختبر بعد** لأنه يحتاج حساباتك؛ شغّل `runIntegrationTests` بعد التثبيت. التفاصيل في [تقرير الاختبارات](reports/TEST_REPORT.md).
