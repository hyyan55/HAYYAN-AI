# HAYYAN AI

تطبيق شات ذكاء اصطناعي خاص — ويب أولاً، ثم APK.

**المطوّر:** حيان محمد (Hayyan Mohamed)
**واتساب:** https://wa.me/249927309195
**الموقع الشخصي:** https://hayyanmohammed.onrender.com
**الأكاديمية:** https://boslaacademy.com

## المميزات

- تسجيل دخول بـ Firebase: حساب Google + بريد إلكتروني وكلمة مرور. شاشة الدخول تظهر **أولاً** قبل الشات — لا يوجد وضع تجريبي يتخطى الدخول.
- نماذج: Gemini 2.5 Flash / Gemini 2.5 Pro، و Grok 4 / Grok 3.
- 8 مفاتيح Gemini + مفاتيح Grok، تُدار من الخادم فقط وتُبدَّل تلقائياً عند 429 أو نفاد الحصة.
- رفع صور (رؤية) وملفات (نص، PDF، كود).
- ذاكرة طويلة المدى: حقائق قابلة للتعديل عن المستخدم، تلخيص تلقائي للمحادثات القديمة، ومفتاح تشغيل/إيقاف.
- سجل دردشات: إنشاء / إعادة تسمية / حذف / بحث، وتصدير واستيراد JSON.
- واجهة عربية RTL، داكنة، مناسبة للهاتف.

## البنية

```
client/   React + Vite + TypeScript (الواجهة)
server.js Node/Express (الوسيط — يعمل على Render)
```

الواجهة لا تتصل أبداً بـ Gemini أو Grok مباشرة، ولا تحتوي على أي مفتاح API.
الواجهة ترسل رسائلها إلى `POST /api/chat` في الخادم مع Firebase ID Token،
والخادم يتحقق من التوكن، ثم يتصل بـ Gemini / Grok بمفاتيحه الخاصة.

## 1) إنشاء مشروع Firebase

1. افتح https://console.firebase.google.com وأنشئ مشروعاً جديداً.
2. Authentication ← Sign-in method ← فعّل **Google** و **Email/Password**.
3. Firestore Database ← أنشئ قاعدة بيانات (وضع الإنتاج) — القواعد في `firestore.rules`.
4. Project settings ← Your apps ← Web app ← انسخ إعدادات الويب.
5. ضع الإعدادات في متغيرات بيئة الواجهة (انظر `.env.example`)، أو في حقول الإعدادات داخل التطبيق.

## 2) النشر على Render (الخادم)

1. أنشئ Web Service جديداً من هذا المستودع، أو استخدم `render.yaml`.
2. Build Command: `npm install`
   Start Command: `node server.js`
3. أضف متغيرات البيئة في لوحة Render (وليس في الكود):
   - `GEMINI_API_KEY_1` … `GEMINI_API_KEY_8`
   - `GROK_API_KEY_1` (وأضف `GROK_API_KEY_2` … عند الحاجة)
   - `FIREBASE_PROJECT_ID` (للتحقق من التوكن)
   - `PORT` يضبطه Render تلقائياً
4. انسخ رابط الخدمة، مثلاً `https://hayyan-ai-api.onrender.com`، وضعه في
   متغير `VITE_API_URL` للواجهة.

## 3) تشغيل الواجهة محلياً

```bash
cd client
npm install
cp ../.env.example .env   # ثم املأ القيم، ولا ترسل ملف .env أبداً
npm run dev
```

## 4) تشغيل الخادم محلياً

```bash
npm install
node server.js
```

## الأمان

- لا تضع أي مفتاح API حقيقي في الكود أو في GitHub.
- ملف `.env` مستثنى في `.gitignore`.
- المفاتيح توجد فقط كمتغيرات بيئة في Render.
- إعدادات Firebase في الواجهة هي إعدادات عميل عامة، وليست أسراراً، لكن لا تضع
  مفاتيح الخدمة (service account) في الواجهة أبداً.
