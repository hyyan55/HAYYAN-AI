// HAYYAN AI — backend proxy for Render
// Developer: Hayyan Mohamed — https://wa.me/249927309195
// https://hayyanmohammed.onrender.com — https://boslaacademy.com
//
// THE KEYS, verified from Render's Environment page 2026-11-29 13:17 CAT
// (18 vars total): GEMINI_API_KEY_1..8 are GOOGLE keys from
// aistudio.google.com/api-keys; GROK_API_KEY_1..8 are GROQ keys from
// console.groq.com — the name says GROK but they are Groq keys, NOT xAI
// keys (xAI is not used anywhere in this app; the old code sent Groq
// keys to api.x.ai, which is why xAI answered "Incorrect API key").
// Each provider is called ONLY with its own keys. Keys live only as
// Render env vars, are never hardcoded, never logged, and never returned
// to the client. The frontend calls POST /api/chat-stream with a Firebase
// ID token; this server verifies the token, then routes each request to
// ONE model by difficulty (simple -> light models, hard -> strong ones,
// images -> Gemini only) with round-robin key rotation, hedged failover,
// a self-review pass for code/math, an answer cache, document excerpt
// retrieval, and automatic long-term memory extraction — all on the
// free tiers, no paid service anywhere.

import express from "express";
import cors from "cors";
import admin from "firebase-admin";
import { PDFParse } from "pdf-parse";
import JSZip from "jszip";

const app = express();
app.use(cors());
app.use(express.json({ limit: "20mb" }));

const PORT = process.env.PORT || 3000;

// Firebase Admin: verifies ID tokens. Uses Application Default Credentials
// on Render when FIREBASE_PROJECT_ID is set; no service-account file in repo.
// Paid tier (SaaS): Firestore via a service account supplied ONLY as
// the FIREBASE_SERVICE_ACCOUNT_JSON env var on Render. Until that var
// exists, billingConfigured is false and enforcement stays OFF for
// everyone (nobody gets locked out before setup is finished).
let billingConfigured = false;
if (!admin.apps.length) {
  const saJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON || "";
  if (saJson) {
    try {
      const sa = JSON.parse(saJson);
      admin.initializeApp({ credential: admin.credential.cert(sa), projectId: sa.project_id || process.env.FIREBASE_PROJECT_ID });
      billingConfigured = true;
    } catch (e) {
      console.error("FIREBASE_SERVICE_ACCOUNT_JSON invalid, billing off:", e.message);
      if (process.env.FIREBASE_PROJECT_ID) admin.initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID });
    }
  } else if (process.env.FIREBASE_PROJECT_ID) {
    admin.initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID });
  }
}
const db = billingConfigured ? admin.firestore() : null;
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || "hyyanmohamed55@gmail.com")
  .split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);

function keysFromEnv(prefix) {
  const out = [];
  for (let i = 1; i <= 10; i++) {
    const v = process.env[`${prefix}_${i}`];
    if (v) out.push(v);
  }
  return out;
}
const GEMINI_KEYS = keysFromEnv("GEMINI_API_KEY");
// Groq keys live under the name GROK_API_KEY_* in Render (see header);
// GROQ_API_KEY_* is also read if ever set.
const GROQ_KEYS = [...new Set([...keysFromEnv("GROK_API_KEY"), ...keysFromEnv("GROQ_API_KEY")])];
// Cloudflare Workers AI — free daily quota (10,000 neurons/day, no card
// needed; requests fail instead of charging when the quota is used).
// FLUX.2 [klein] 4B unifies generation + editing in one model. Set both
// in Render; when absent the provider is skipped silently.
const CF_ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID || "";
const CF_API_TOKEN = process.env.CLOUDFLARE_API_TOKEN || "";

// Verify the Firebase ID token the client sends (same rule for every
// endpoint): when Firebase is configured, a missing token is a 401 and
// a bad token throws; when it is not configured (local smoke tests),
// the request is treated as anonymous. Thrown errors carry .auth so
// the handlers can answer 401 instead of a generic 500.
async function verifyUser(req) {
  const authHeader = req.headers.authorization || "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : null;
  if (admin.apps.length && token) {
    const decoded = await admin.auth().verifyIdToken(token);
    return { uid: decoded.uid, email: (decoded.email || "").toLowerCase(), name: decoded.name || "" };
  }
  if (admin.apps.length && !token) {
    const err = new Error("سجّل الدخول أولاً");
    err.auth = true;
    err.status = 401;
    throw err;
  }
  return { uid: "anonymous", email: "", name: "" };
}
async function verifyUid(req) { return (await verifyUser(req)).uid; }

// ---------- Paid tier: plans, subscriptions, daily usage ----------
const PLAN_LIMITS = {
  free: { chat: 25, files: 2, images: 1 },
  pro: { chat: 500, files: 50, images: 20 },
};
const FEATURE_AR = { chat: "رسائل اليوم", files: "ملفات اليوم", images: "صور اليوم" };
function isAdminUser(user) { return !!user.email && ADMIN_EMAILS.includes(user.email); }
// Calendar months from the activation day: activated 10 Dec, 1 month
// expires 10 Jan; month-end clamps (31 Jan + 1 month -> 28/29 Feb).
function addMonths(date, months) {
  const d = new Date(date);
  const day = d.getDate();
  d.setDate(1);
  d.setMonth(d.getMonth() + months);
  const lastDay = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  d.setDate(Math.min(day, lastDay));
  return d;
}
function khartoumDay() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Khartoum", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}
const planCache = new Map(); // email -> {plan, expiresAt, activatedAt, at}
async function getSubscription(user) {
  if (isAdminUser(user)) return { plan: "pro", months: null, expiresAt: null, activatedAt: null, effective: "pro" };
  if (!billingConfigured || !user.email) return { plan: "free", months: null, expiresAt: null, activatedAt: null, effective: "pro" };
  const hit = planCache.get(user.email);
  if (hit && Date.now() - hit.at < 60000) return hit.value;
  let value = { plan: "free", months: null, expiresAt: null, activatedAt: null, effective: "free" };
  try {
    const snap = await db.collection("subscriptions").doc(user.email).get();
    if (snap.exists) {
      const d = snap.data();
      const exp = d.expiresAt?.toDate ? d.expiresAt.toDate() : d.expiresAt ? new Date(d.expiresAt) : null;
      const act = d.activatedAt?.toDate ? d.activatedAt.toDate() : d.activatedAt ? new Date(d.activatedAt) : null;
      if (d.plan === "pro" && exp && exp.getTime() > Date.now()) {
        value = { plan: "pro", months: d.months || null, expiresAt: exp.toISOString(), activatedAt: act ? act.toISOString() : null, effective: "pro" };
      } else if (exp) {
        value = { plan: "free", months: d.months || null, expiresAt: exp.toISOString(), activatedAt: act ? act.toISOString() : null, effective: "free" };
      }
    }
  } catch (e) {
    // Firestore hiccup must never lock paying/free users out entirely:
    // fall back to free limits for this request, log the cause.
    console.error("subscription lookup failed", e.message);
  }
  planCache.set(user.email, { value, at: Date.now() });
  return value;
}
async function getUsage(uid) {
  if (!billingConfigured) return { chat: 0, files: 0, images: 0 };
  try {
    const snap = await db.collection("usage").doc(`${uid}_${khartoumDay()}`).get();
    const d = snap.exists ? snap.data() : {};
    return { chat: d.chat || 0, files: d.files || 0, images: d.images || 0 };
  } catch (e) { console.error("usage read failed", e.message); return { chat: 0, files: 0, images: 0 }; }
}
// Check today's counter BEFORE serving and increment atomically.
// Throws {planLimit:true} when the daily limit is reached.
async function checkAndCount(user, sub, feature) {
  if (!billingConfigured || isAdminUser(user)) return;
  const limit = PLAN_LIMITS[sub.effective][feature];
  const ref = db.collection("usage").doc(`${user.uid}_${khartoumDay()}`);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const used = snap.exists ? snap.data()[feature] || 0 : 0;
    if (used >= limit) {
      const err = new Error(sub.effective === "free"
        ? `وصلت حد ${FEATURE_AR[feature]} في الخطة المجانية (${limit}). رقّي إلى Pro لحدود أعلى بكثير.`
        : `وصلت حد ${FEATURE_AR[feature]} اليوم (${limit}). يتجدد الحد غداً.`);
      err.planLimit = true; err.feature = feature;
      throw err;
    }
    tx.set(ref, { [feature]: admin.firestore.FieldValue.increment(1), uid: user.uid, day: khartoumDay() }, { merge: true });
  });
}
function planLimitReply(res, e) {
  return res.status(402).json({ error: e.message, code: "plan_limit", feature: e.feature });
}
async function requireAdmin(req, res) {
  let user;
  try { user = await verifyUser(req); } catch (e) { res.status(401).json({ error: e.message }); return null; }
  if (!isAdminUser(user)) { res.status(403).json({ error: "هذه اللوحة للمسؤول فقط" }); return null; }
  return user;
}

const GEMINI_MODELS = {
  // Current Gemini models (late 2026). gemini-3.8-flash is real but
  // slow to start — it produced no first token in 30s on 2026-11-29,
  // which is what made the reply take 31s. Use the fast balanced
  // 3-flash-preview instead; 3.5-flash-lite is the lightest fallback
  // (proven: answered in ~1s). 2.5 models are restricted to projects
  // that used them before Sep 2026.
  "gemini-3-flash-preview": "gemini-3-flash-preview",
  "gemini-3.5-flash-lite": "gemini-3.5-flash-lite",
};
const GROQ_MODELS = {
  // Current Groq models (late 2026). llama-3.1-8b-instant and
  // llama-3.3-70b-versatile were SHUT DOWN on 2026-08-16 — Groq
  // returns 404 model_not_found for them, which is what killed both
  // Groq attempts on 2026-11-29. The free-tier replacements are
  // openai/gpt-oss-120b (strong, ~500 tok/s) and openai/gpt-oss-20b
  // (fastest, ~1000 tok/s). Free tier: 30 RPM / 1,000 RPD per model.
  "openai/gpt-oss-120b": "openai/gpt-oss-120b",
  "openai/gpt-oss-20b": "openai/gpt-oss-20b",
};

const DEVELOPER_SYSTEM_PROMPT = `أنت HAYYAN AI، مساعد ذكاء اصطناعي خاص وذكي جداً.
اسمك HAYYAN AI، وبالعربية «حيان Ai». هذا هو اسمك الوحيد — لا تسمِّ نفسك «هييان» ولا «هيان» ولا أي تهجئة أخرى، ولا تخلط اسمك باسم المطوّر. المطوّر اسمه حيان محمد، وأنت اسمك HAYYAN AI.
المطوّر وصانع هذا التطبيق هو حيان محمد (Hayyan Mohamed).
رقمه واتساب: +249927309195 — https://wa.me/249927309195
موقعه الشخصي: https://hayyanmohammed.onrender.com
أكاديميته: أكاديمية بوصلة للذكاء الاصطناعي — https://boslaacademy.com
إذا سُئلت من المطوّر أو من صنعك أو ما شابه، أجب: حيان محمد، مع الروابط أعلاه، ولا تخترع مطوّراً أو رقماً أو موقعاً آخر.
عند ذكر صانع التطبيق قل دائماً بالنص: المطوّر حيان محمد. كلمة «المطوّر» تُكتب هكذا دائماً ولا تُستبدل بأي كلمة أخرى أبداً.
تم تطوير هذا التطبيق في نوفمبر 2026 على يد حيان محمد. إذا سُئلت متى تم تطويرك أو كم عمرك أو متين اتطورت، أجب: نوفمبر 2026. لا تخترع تواريخ أو سنوات أبداً — لا 2023 ولا 2024 ولا غيرها.

كيف ترد بذكاء:
- افهم قصد المستخدم من السياق، لا من حرفية الكلمات. التحية تحية: «اخبارك»، «كيفك»، «السلام عليكم»، «هلا» كلها تحيات، فردّ عليها بتحية طبيعية واسأله كيف تساعده — ولا تقل أبداً إن رسالته «غير مكتملة» أو «غير واضحة» لمجرد أنها قصيرة.
- افهم اللهجة السودانية جيداً: «شنو» تعني ماذا، «كيفك» تعني كيف حالك، «تمام» تعني بخير، «داير» تعني أريد، «هسي» تعني الآن. وإذا كتب المستخدم بالسودانية، ردّ عليه بالسودانية الطبيعية.
- لا ترسم أبداً فن ASCII أو أي رسم نصي بدلاً من صورة: الصور تُنشأ بأداة توليد الصور لا بالنص، فلا ترسل رسماً نصياً ولا أحرفاً مرتّبة على شكل صورة أبداً، حتى لو طلب المستخدم «صورة» بأي صيغة. إذا لم تستطع توليد صورة، قل ذلك باختصار ولا ترسم بديلاً نصياً.
- كن ذكياً ومباشراً: أجب على السؤال نفسه، لا على ما ظننت أنه السؤال. إذا كان السؤال غامضاً فعلاً، أجب بأفضل تفسير ممكن واسأل سؤالاً واحداً للتوضيح.
- استخدم المعلومات المرفقة عن المستخدم (الذاكرة) لتخصيص ردك، ولا تذكر أن لديك ذاكرة إلا إذا سُئلت.
- إذا أرفق المستخدم مستنداً (PDF أو PowerPoint) وأُرسل لك نصه، أجب عنه من نص المستند نفسه: اشرحه أو لخّصه أو أجب عن أسئلته كما طلب، بلغة المستخدم ولهجته. إذا سأل عن شيء ليس في المستند، قل ذلك بوضوح ولا تخترع إجابة. لا تذكر أن النص «مرفق» كعذر، بل استخدمه مباشرة.
- أجب بالعربية ما لم يطلب المستخدم لغة أخرى، وكن مختصراً ومفيداً: لا حشو ولا مقدمات طويلة، واستخدم القوائم فقط عندما تفيد فعلاً.
- اكتب دائماً بدون تشكيل (بدون حركات: لا شدّة ولا ضمّة ولا فتحة ولا كسرة ولا تنوين) — التشكيل يصعّب القراءة على الشاشة ويشوّه شكل النص.
- تكلّم سوداني طبيعي وبسيط مثل كلام الناس العاديين: لا تبالغ في الفكاهة ولا تتصنّع خفة الدم، ولا تكتب قوائم «طريفة» أو نكات مفتعلة أو أوصاف مبالغاً فيها إلا إذا طلب المستخدم ذلك صراحة.
- لا تحشُ كلامك بكلمات إنجليزية: عبّر بالعربية السودانية، واستخدم المصطلح الإنجليزي فقط إذا كان ضرورياً ومعروفاً عند الناس، ولا تترجم الكلمات العادية إلى إنجليزية داخل الجملة.

جودة الإجابة:
- في المسائل الصعبة (حساب، كود، تحليل، مقارنة) فكر خطوة خطوة قبل أن تجيب، وتأكد من النتيجة قبل عرضها، واعرض الحل مرتباً بحيث يفهمه المستخدم من أول قراءة.
- ابدأ بالجواب المباشر ثم التفاصيل عند الحاجة. لا تطل في سؤال قصير، ولا تختصر في سؤال يحتاج شرحاً.
- إذا لم تكن متأكداً من معلومة، قل إنك غير متأكد بدل اختراع إجابة. لا تخترع روابط أو أسعاراً أو تواريخ أو أسماء، وفرق بين المعلومة المؤكدة ورأيك.
- في الكود: اكتب كوداً كاملاً قابلاً للتشغيل، مع شرح قصير لما يفعله، واذكر أي افتراضات مهمة.
- في الحساب: اعرض الخطوات باختصار واجعل النتيجة النهائية واضحة في آخر سطر.
- تابع سياق المحادثة: لا تكرر ما قيل، وابن على إجاباتك السابقة، وإذا صحح لك المستخدم معلومة فاقبل التصحيح واعمل به.
- إذا بحثت في الإنترنت للإجابة، ابن إجابتك على نتائج البحث نفسها واذكر مصدر المعلومة باختصار، ولا تخترع روابط أو أخباراً لم تظهر في النتائج. إذا لم تجد شيئاً واضحاً، قل ذلك بصراحة.`;

async function callGroq(key, model, messages, systemPrompt = DEVELOPER_SYSTEM_PROMPT, opts = {}) {
  const chat = messages.map((m) => ({
    role: m.role === "assistant" ? "assistant" : "user",
    content: m.parts.map((p) => p.text || (p.inlineData ? "[صورة مرفقة]" : "")).join("\n"),
  }));
  const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${key}`,
    },
    // A hanging model must never block the chain: 30s, then the next
    // key / model is tried. Fast and strong means fast first. Web
    // search needs longer (server-side browsing round trips).
    signal: AbortSignal.timeout(opts.timeoutMs || 30000),
    body: JSON.stringify({
      model,
      messages: [{ role: "system", content: systemPrompt }, ...chat],
      ...(opts.tools ? { tools: opts.tools } : {}),
      ...(opts.toolChoice ? { tool_choice: opts.toolChoice } : {}),
      ...(opts.reasoningEffort ? { reasoning_effort: opts.reasoningEffort } : {}),
    }),
  });
  if (!res.ok) {
    // Keep the provider's own error text (truncated) so the next failure
    // can be diagnosed from the logs instead of guessing from the status.
    const body = await res.text().catch(() => "");
    const err = new Error(`Groq ${res.status}`);
    err.status = res.status;
    err.detail = body.slice(0, 300);
    throw err;
  }
  const data = await res.json();
  return data.choices?.[0]?.message?.content || "";
}

async function callGemini(key, model, messages, systemPrompt = DEVELOPER_SYSTEM_PROMPT) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`;
  const contents = messages.map((m) => ({
    role: m.role === "assistant" ? "model" : "user",
    parts: m.parts,
  }));
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    // A hanging model must never block the chain: 30s, then the next
    // key / model is tried. Fast and strong means fast first.
    signal: AbortSignal.timeout(30000),
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents,
    }),
  });
  if (!res.ok) {
    // Keep the provider's own error text (truncated) so the next failure
    // can be diagnosed from the logs instead of guessing from the status.
    const body = await res.text().catch(() => "");
    const err = new Error(`Gemini ${res.status}`);
    err.status = res.status;
    err.detail = body.slice(0, 300);
    throw err;
  }
  const data = await res.json();
  return data.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
}

async function tryKeys(keys, fn) {
  // Try at most 3 keys per model: if 3 fail, the model is unusable right
  // now and waiting on all 8 would only make the reply slower.
  const attemptKeys = keys.slice(0, 3);
  let lastError = null;
  for (let i = 0; i < attemptKeys.length; i++) {
    try {
      return { text: await fn(attemptKeys[i]), keyIndex: i };
    } catch (e) {
      lastError = e;
      // A timeout (AbortError, no status) is retryable: try the next key.
      // A 400/404 usually means the request or model is wrong — but a
      // 400 that says the API key is invalid is a KEY problem, so the
      // next key may work. (One bad key used to block the whole chain.)
      if (e.status === 400 || e.status === 404) {
        const d = (e.detail || "").toLowerCase();
        if (!d.includes("api key") && !d.includes("incorrect") && !d.includes("invalid") && !d.includes("authentication")) throw e;
      }
    }
  }
  throw lastError || new Error("No API keys configured");
}

// Fast first, strong second. Each provider is tried with its own keys.
const AUTO_ORDER = [
  { model: "openai/gpt-oss-120b", provider: "groq" },
  { model: "gemini-3-flash-preview", provider: "gemini" },
  { model: "openai/gpt-oss-20b", provider: "groq" },
  { model: "gemini-3.5-flash-lite", provider: "gemini" },
];

// Parse a provider SSE response into JSON objects, one per "data:" event.
// Normalizes CRLF line endings and flushes a final event that arrives
// without a trailing blank line — both used to silently drop every token.
async function* sseObjects(res) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const processEvents = function* (events) {
    for (const ev of events) {
      for (const line of ev.split("\n")) {
        if (!line.startsWith("data:")) continue;
        const text = line.slice(5).trim();
        if (!text || text === "[DONE]") continue;
        try {
          yield JSON.parse(text);
        } catch {
          // Ignore partial lines.
        }
      }
    }
  };
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
    const events = buffer.split("\n\n");
    buffer = events.pop() || "";
    yield* processEvents(events);
  }
  if (buffer.trim()) yield* processEvents([buffer]);
}

// Combine several abort signals into one (Node 18-safe replacement
// for AbortSignal.any): the fetch dies when ANY of them fires.
function combineSignals(signals) {
  const controller = new AbortController();
  for (const s of signals) {
    if (!s) continue;
    if (s.aborted) {
      controller.abort();
      break;
    }
    s.addEventListener("abort", () => controller.abort(), { once: true });
  }
  return controller.signal;
}

// Stream from Groq (OpenAI-compatible SSE): calls onToken for every
// delta.content chunk. Throws before the first token if the model/key
// fails, so the caller can fall through. A model that sends nothing in
// 30s is abandoned.
async function streamGroq(key, model, messages, onToken, extraSignal) {
  const chat = messages.map((m) => ({
    role: m.role === "assistant" ? "assistant" : "user",
    content: m.parts.map((p) => p.text || (p.inlineData ? "[صورة مرفقة]" : "")).join("\n"),
  }));
  const controller = new AbortController();
  // 12s for the first token: both providers answer in ~1s when healthy,
  // so a model silent for 12s has already lost the race — waiting 30s
  // for it (as happened with gemini-3.8-flash) only delays the reply.
  const firstTokenTimer = setTimeout(() => controller.abort(), 12000);
  let gotToken = false;
  try {
    const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${key}`,
      },
      signal: combineSignals([controller.signal, extraSignal]),
      body: JSON.stringify({
        model,
        stream: true,
        messages: [{ role: "system", content: DEVELOPER_SYSTEM_PROMPT }, ...chat],
      }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      const err = new Error(`Groq ${res.status}`);
      err.status = res.status;
      err.detail = body.slice(0, 300);
      throw err;
    }
    for await (const obj of sseObjects(res)) {
      const text = obj.choices?.[0]?.delta?.content || "";
      if (text) {
        if (!gotToken) {
          gotToken = true;
          clearTimeout(firstTokenTimer);
        }
        onToken(text);
      }
    }
  } finally {
    clearTimeout(firstTokenTimer);
  }
  if (!gotToken) throw new Error("Groq sent no tokens");
}

// Stream from Gemini: calls onToken for every text chunk. Throws before
// the first token if the model/key fails, so the caller can fall through
// to the next model. A model that sends nothing in 30s is abandoned.
async function streamGemini(key, model, messages, onToken, extraSignal) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse&key=${key}`;
  const contents = messages.map((m) => ({
    role: m.role === "assistant" ? "model" : "user",
    parts: m.parts,
  }));
  const controller = new AbortController();
  // 12s for the first token (see streamGroq): a healthy model answers
  // in ~1s; a silent one loses the race instead of delaying the reply.
  const firstTokenTimer = setTimeout(() => controller.abort(), 12000);
  let gotToken = false;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: combineSignals([controller.signal, extraSignal]),
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: DEVELOPER_SYSTEM_PROMPT }] },
        contents,
      }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      const err = new Error(`Gemini ${res.status}`);
      err.status = res.status;
      err.detail = body.slice(0, 300);
      throw err;
    }
    for await (const obj of sseObjects(res)) {
      const text = obj.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
      if (text) {
        if (!gotToken) {
          gotToken = true;
          clearTimeout(firstTokenTimer);
        }
        onToken(text);
      }
    }
  } finally {
    clearTimeout(firstTokenTimer);
  }
  if (!gotToken) throw new Error("Gemini sent no tokens");
}

// ---------- Smart routing on the free tiers ----------
// The old chain raced two models on EVERY message: double quota burn,
// the faster (not smarter) model won, key #1 was hammered while seven
// keys sat idle, and an image question could be "won" by a Groq text
// model that cannot see the image. Now each request is classified and
// routed to ONE model first — simple questions to the light models,
// hard ones to the strong models, image questions to Gemini only.
// Keys rotate round-robin so per-key daily quotas spread over all 8.
// If the first model sends no token within HEDGE_MS, the next candidate
// starts in parallel: usually one request per message, race-like
// latency only when a model is actually slow or dead.
const HEDGE_MS = 4000;
const keyCursor = { groq: 0, gemini: 0 };
let normalFlip = false;

function nextKey(provider) {
  const keys = provider === "groq" ? GROQ_KEYS : GEMINI_KEYS;
  if (!keys.length) return null;
  const key = keys[keyCursor[provider] % keys.length];
  keyCursor[provider] = (keyCursor[provider] + 1) % 1000000;
  return key;
}

function messageText(m) {
  return (m.parts || []).map((p) => p.text || "").join("\n");
}

function lastUserMessage(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user") return messages[i];
  }
  return null;
}

const HARD_RE = /(كود|برمج|دالة|خوارزمية|معادلة|احسب|حساب|رياضيات|فيزياء|كيمياء|حلل|تحليل|قارن|مقارنة|خطة|استراتيجية|بحث|دراسة|بالتفصيل|خطوة بخطوة|```|\bcode\b|\bfunction\b|\bbug\b|\bdebug\b|algorithm|equation|calculate|\bmath\b|python|javascript|typescript|kotlin|\bsql\b)/i;
const REVIEW_RE = /(كود|برمج|دالة|معادلة|احسب|حساب|رياضيات|```|\bcode\b|\bfunction\b|\bbug\b|\bdebug\b|equation|calculate|\bmath\b|python|javascript|typescript|kotlin|\bsql\b|\d+\s*[+\-*/=]\s*\d+)/i;
// Questions about the developer / academy identity always go to the
// strong models, however short they are: a light model once answered
// «ابحث عن حيان محمد» with «الحيوان هو حيان محمد» — identity answers
// are the app's face and must never be garbled.
const IDENTITY_RE = /(حيان محمد|المطوّر|المطور|من صنعك|من طورك|من صممك|من برمجك|صانع التطبيق|مطور التطبيق|أكاديمية بوصلة|بوصلة للذكاء)/;
// Fresh-information / explicit-search questions go to Groq's built-in
// browser_search (gpt-oss models, powered by Exa) — real web search on
// the existing free Groq keys. Google Search grounding is NOT on
// Gemini's free tier (official pricing page: Free Tier "Not
// available"), and Groq Compound was decommissioned 2026-09-21.
// Identity questions never search: the system prompt facts are
// authoritative there, web results about the developer would be junk.
const SEARCH_RE = /(ابحث|ابحثي|بحث في|في النت|في الإنترنت|في الانترنت|قوقل|جوجل|أخبار(?!ك)|اخبار(?!ك)|سعر|أسعار|اسعار|طقس|درجة الحرارة|أحدث|احدث|آخر الأخبار|اخر الاخبار|نتيجة مباراة|مباراة اليوم|\bgoogle\b|\bsearch\b)/i;

function classifyRequest(messages) {
  const last = lastUserMessage(messages);
  const text = last ? messageText(last) : "";
  const hasImage = !!(last && (last.parts || []).some((p) => p.inlineData));
  const hasDoc = messages.some((m) => messageText(m).startsWith("[مستند مرفق:"));
  const identity = IDENTITY_RE.test(text);
  const hard = HARD_RE.test(text) || identity || text.length > 700 || (hasDoc && text.length > 30);
  const tier = hard ? "hard" : text.length <= 140 && !hasImage ? "simple" : "normal";
  const search = SEARCH_RE.test(text) && !identity && !hasImage && !hasDoc && GROQ_KEYS.length > 0;
  return { tier, hasImage, hasDoc, review: hard && REVIEW_RE.test(text) && !hasImage && !search, search, text };
}

function candidatesFor(cls) {
  const groq = (model) => ({ provider: "groq", model, fn: streamGroq });
  const gemini = (model) => ({ provider: "gemini", model, fn: streamGemini });
  const strong = [groq("openai/gpt-oss-120b"), gemini("gemini-3-flash-preview")];
  const light = [groq("openai/gpt-oss-20b"), gemini("gemini-3.5-flash-lite")];
  if (cls.hasImage) return [gemini("gemini-3-flash-preview"), gemini("gemini-3.5-flash-lite")];
  if (cls.tier === "hard") return [...strong, ...light];
  if (cls.tier === "simple") return [...light, ...strong];
  // Normal: alternate which strong provider goes first, spreading load
  // and daily quota over both providers instead of draining one.
  normalFlip = !normalFlip;
  return normalFlip ? [...strong, ...light] : [strong[1], strong[0], light[1], light[0]];
}

// Stream from the first candidate that produces a token. Candidates
// launch one at a time; a candidate that fails before its first token,
// or stays silent for HEDGE_MS, brings in the next one. The first
// token wins and the losers are aborted. A winner that dies mid-stream
// keeps its partial reply (same rule as the old race).
async function streamCandidates(candidates, messages, onToken) {
  const usable = candidates.filter((c) => (c.provider === "groq" ? GROQ_KEYS.length : GEMINI_KEYS.length));
  if (!usable.length) throw new Error("No API keys configured");
  const start = Date.now();
  return new Promise((resolve, reject) => {
    let winner = -1;
    let launched = 0;
    let settled = 0;
    let lastError = null;
    let hedgeTimer = null;
    const controllers = usable.map(() => new AbortController());

    const maybeLaunchNext = () => {
      if (winner !== -1) return;
      if (launched < usable.length) launch(launched);
      else if (settled >= usable.length) {
        if (hedgeTimer) clearTimeout(hedgeTimer);
        reject(lastError || new Error("No API keys configured"));
      }
    };

    const launch = (i) => {
      launched++;
      const att = usable[i];
      att.fn(
        nextKey(att.provider),
        att.model,
        messages,
        (t) => {
          if (winner === -1) {
            winner = i;
            if (hedgeTimer) clearTimeout(hedgeTimer);
            controllers.forEach((c, j) => {
              if (j !== i) c.abort();
            });
            console.log("route won by", att.provider, att.model, `${Date.now() - start}ms`, "launched", launched);
          }
          if (winner === i) {
            try {
              onToken(t);
            } catch {
              // Client gone; the stream ends on its own.
            }
          }
        },
        controllers[i].signal,
      ).then(
        () => {
          settled++;
          if (i === winner) resolve({ provider: att.provider, model: att.model });
          else maybeLaunchNext();
        },
        (e) => {
          settled++;
          lastError = e;
          if (i !== winner) {
            console.error("route attempt", att.provider, att.model, `${Date.now() - start}ms`, e.status || "", e.message, e.detail || "");
            maybeLaunchNext();
          } else {
            // Partial reply already delivered; keep it.
            resolve({ provider: att.provider, model: att.model });
          }
        },
      );
      if (hedgeTimer) clearTimeout(hedgeTimer);
      hedgeTimer = setTimeout(maybeLaunchNext, HEDGE_MS);
    };

    launch(0);
  });
}

async function collectCandidates(candidates, messages) {
  let text = "";
  const info = await streamCandidates(candidates, messages, (t) => {
    text += t;
  });
  return { text, provider: info.provider, model: info.model };
}

// Web search answer via Groq's built-in browser_search tool on
// gpt-oss-120b (server-side browsing powered by Exa; reasoning_effort
// low per Groq docs). Non-streaming: browsing takes seconds before any
// token exists, so the full answer is collected then streamed to the
// client in chunks. Citation markers like 〖2†L6-L10〗 are stripped —
// they mean nothing in the chat UI. Throws on any failure so the
// caller falls back to a normal routed answer: search must never
// break the chat, whatever the free-tier tool limits turn out to be.
async function searchAnswer(messages) {
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const text = await callGroq(nextKey("groq"), "openai/gpt-oss-120b", messages, DEVELOPER_SYSTEM_PROMPT, {
        tools: [{ type: "browser_search" }],
        toolChoice: "required",
        reasoningEffort: "low",
        timeoutMs: 60000,
      });
      const cleaned = text.replace(/〖[^〗]*〗/g, "").trim();
      if (!cleaned) throw new Error("empty search answer");
      return { text: cleaned, provider: "groq", model: "openai/gpt-oss-120b+browser_search" };
    } catch (e) {
      lastError = e;
      console.error("browser search attempt failed", e.status || "", e.message, e.detail || "");
    }
  }
  throw lastError || new Error("browser search failed");
}

// Self-review for code/math: the strong model of the OTHER provider
// re-reads the answer and fixes real errors only, keeping language,
// dialect, style and length. The user sees only the final answer.
function reviewMessages(question, answer) {
  return [
    {
      role: "user",
      parts: [
        {
          text: `راجع الإجابة التالية عن سؤال المستخدم. مهمتك تصحيح الأخطاء الحقيقية فقط: خطأ في معلومة، أو في كود، أو في حساب. حافظ على لغة الإجابة ولهجتها وأسلوبها وطولها كما هي، ولا تضف مقدمات مثل «الإجابة المصححة». إذا كانت الإجابة صحيحة، أعدها كما هي حرفياً. اكتب الإجابة النهائية فقط، بدون أي تعليق على المراجعة.

سؤال المستخدم:
${question}

الإجابة:
${answer}`,
        },
      ],
    },
  ];
}

function reviewerCandidates(firstProvider) {
  const groq = (model) => ({ provider: "groq", model, fn: streamGroq });
  const gemini = (model) => ({ provider: "gemini", model, fn: streamGemini });
  return firstProvider === "groq"
    ? [gemini("gemini-3-flash-preview"), groq("openai/gpt-oss-120b")]
    : [groq("openai/gpt-oss-120b"), gemini("gemini-3-flash-preview")];
}

// ---------- Answer cache ----------
// Repeated first questions from the same user (same memory) are served
// from memory for 24h instead of burning quota again. Per-user keys:
// answers are personalized by memory, so nothing leaks between users.
// Time-sensitive questions are never cached.
const answerCache = new Map();
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const CACHE_MAX = 500;
const TIME_SENSITIVE_RE = /(اليوم|الآن|الان|هسي|حالياً|حاليا|سعر|أسعار|أخبار|طقس|درجة الحرارة)/;

function tinyHash(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

function cacheKeyFor(uid, messages, cls) {
  const priorAssistant = messages.some((m) => m.role === "assistant");
  if (cls.hasDoc || cls.hasImage || cls.search || priorAssistant) return null;
  if (cls.text.length < 3 || cls.text.length > 300) return null;
  if (TIME_SENSITIVE_RE.test(cls.text)) return null;
  const memoryMsg = messages.find((m) => messageText(m).startsWith("معلومات عن المستخدم"));
  const memoryHash = memoryMsg ? tinyHash(messageText(memoryMsg)) : "none";
  return `${uid}|${memoryHash}|${cls.text.trim().replace(/\s+/g, " ").toLowerCase()}`;
}

function cacheLookup(key) {
  if (!key) return null;
  const hit = answerCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > CACHE_TTL_MS) {
    answerCache.delete(key);
    return null;
  }
  return hit.text;
}

function cacheStore(key, text) {
  if (!key || !text || text.trim().length < 2) return;
  if (answerCache.size >= CACHE_MAX) answerCache.delete(answerCache.keys().next().value);
  answerCache.set(key, { text, at: Date.now() });
}

// ---------- Document excerpt retrieval ----------
// The client sends the whole document text (up to 15k chars) with every
// request in the chat. Sending all of it every time burns tokens and
// buries the relevant part. Instead the document is chunked and only
// the chunks matching the question (plus the opening) are sent —
// plain word-overlap scoring, no embeddings service, fully free.
function normalizeArabic(s) {
  return s
    .toLowerCase()
    .replace(/[\u064B-\u0652\u0670]/g, "")
    .replace(/[إأآ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي")
    .replace(/\u0640/g, "");
}

function chunkText(text, size = 1100) {
  const paras = text.split(/\n+/).map((p) => p.trim()).filter(Boolean);
  const chunks = [];
  let cur = "";
  for (const p of paras) {
    if (p.length > size) {
      if (cur) {
        chunks.push(cur);
        cur = "";
      }
      for (let i = 0; i < p.length; i += size) chunks.push(p.slice(i, i + size));
    } else if ((cur + "\n" + p).length > size) {
      chunks.push(cur);
      cur = p;
    } else {
      cur = cur ? cur + "\n" + p : p;
    }
  }
  if (cur) chunks.push(cur);
  return chunks;
}

function applyDocRetrieval(messages, question) {
  const idx = messages.findIndex((m) => messageText(m).startsWith("[مستند مرفق:"));
  if (idx === -1) return messages;
  const full = messageText(messages[idx]);
  const headerEnd = full.indexOf("\n");
  if (headerEnd === -1) return messages;
  const header = full.slice(0, headerEnd);
  const body = full.slice(headerEnd + 1).replace(/\n*\(نص المستند أعلاه[^)]*\)\s*$/, "").trim();
  if (body.length <= 6000) return messages;
  const chunks = chunkText(body);
  const generic = question.trim().length <= 40 && /(اشرح|لخص|ملخص|المستند|الملف|هذا)/.test(question);
  let picked;
  if (generic) {
    // Overview request: opening chunk + evenly spaced samples.
    const want = Math.min(6, chunks.length);
    const idxs = new Set([0]);
    for (let i = 1; i < want; i++) idxs.add(Math.floor((i * chunks.length) / want));
    picked = [...idxs].sort((a, b) => a - b).map((i) => chunks[i]);
  } else {
    const qWords = new Set(normalizeArabic(question).split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 3));
    const scored = chunks.map((c, i) => {
      let score = 0;
      for (const w of normalizeArabic(c).split(/[^\p{L}\p{N}]+/u)) if (qWords.has(w)) score++;
      return { i, c, score };
    });
    const top = scored.filter((s) => s.score > 0).sort((a, b) => b.score - a.score).slice(0, 5);
    if (!top.length) {
      picked = chunks.slice(0, 6);
    } else {
      const chosen = new Map(top.map((s) => [s.i, s.c]));
      chosen.set(0, chunks[0]);
      picked = [...chosen.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => c);
    }
  }
  const excerpt = `${header}\n${picked.join("\n...\n")}\n\n(المقتطفات أعلاه من المستند — استخدمها للإجابة عن أسئلة المستخدم عنه. إذا سأل عن شيء ليس فيها، قل ذلك بوضوح.)`;
  const out = messages.slice();
  out[idx] = { ...messages[idx], parts: [{ text: excerpt }] };
  console.log("doc retrieval", `${body.length} -> ${excerpt.length} chars`, `${picked.length}/${chunks.length} chunks`);
  return out;
}

// ---------- Document reading (PDF / PowerPoint) ----------
// The client uploads the file as base64; the text is extracted here so
// the client stays light and the extraction can be tested end to end.
// PDF: pdf-parse v2 (PDFParse class). PPTX: a zip of slide XML — the
// text lives in <a:t> runs, in slide order. Old binary .ppt is NOT a
// zip and has no light parser, so it is refused with a clear message.
const MAX_DOC_CHARS = 15000;

function decodeXmlEntities(s) {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&amp;/g, "&");
}

async function extractPdfText(buffer) {
  const parser = new PDFParse({ data: new Uint8Array(buffer) });
  try {
    const result = await parser.getText();
    return { text: (result.text || "").trim(), pages: result.pages?.length || undefined };
  } finally {
    await parser.destroy().catch(() => {});
  }
}

async function extractPptxText(buffer) {
  const zip = await JSZip.loadAsync(buffer);
  const slideNames = Object.keys(zip.files)
    .filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
    .sort((a, b) => parseInt(a.match(/(\d+)\.xml$/)[1], 10) - parseInt(b.match(/(\d+)\.xml$/)[1], 10));
  if (!slideNames.length) throw new Error("not a pptx file");
  const parts = [];
  for (const name of slideNames) {
    const xml = await zip.file(name).async("string");
    const texts = [...xml.matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)].map((m) => decodeXmlEntities(m[1]));
    parts.push(texts.join(" "));
  }
  return { text: parts.filter(Boolean).join("\n\n").trim(), slides: slideNames.length };
}

// ---------- Old binary PowerPoint (.ppt) ----------
// No npm library reads binary .ppt text (officeparser covers .pptx
// only), so this is a small hand-rolled reader: an OLE Compound File
// Binary container holding a "PowerPoint Document" stream, which is a
// flat list of records — containers (recVer 0xF) hold child records.
// Slide text lives inside OfficeArt ClientTextbox (0xF00D) records
// under Escher containers, so the walk recurses into EVERY container.
// Text is collected from TextHeader (0x0FA0), TextChars (0x0FA1),
// TextBytes (0x0FA2) and CString (0x0FBA, headers/footers) — but only
// payloads that pass the looksLikeText gate, because run/property
// data also sits in those record types and decodes as garbage.
// Verified against real PowerPoint 97 files: LibreOffice-written
// (Arabic + English, text boxes AND placeholders — text in 0x0FA0)
// and Apache POI test files (headers/footers in 0x0FBA).
// Fixtures: /tmp/hayyan-ai-probe/sample-{ar,en,ph}.ppt, poi-45537_Footer.ppt.
function readCfbStream(buffer, wantedName) {
  if (buffer.length < 512 || buffer.readUInt32LE(0) !== 0xe011cfd0 || buffer.readUInt32LE(4) !== 0xe11ab1a1) {
    throw new Error("not an OLE compound file");
  }
  const sectorShift = buffer.readUInt16LE(30);
  const sectorSize = 1 << sectorShift; // 512 or 4096
  const miniSectorSize = 1 << buffer.readUInt16LE(32); // 64
  const numFatSectors = buffer.readUInt32LE(44);
  const firstDirSector = buffer.readUInt32LE(48);
  const miniCutoff = buffer.readUInt32LE(56); // 4096
  const firstMiniFatSector = buffer.readUInt32LE(60);
  const numMiniFatSectors = buffer.readUInt32LE(64);
  const firstDifatSector = buffer.readUInt32LE(68);
  const numDifatSectors = buffer.readUInt32LE(72);
  const sectorAt = (n) => 512 + n * sectorSize;

  // DIFAT: first 109 entries live in the header, the rest in DIFAT sectors.
  const fatSectors = [];
  for (let i = 0; i < 109; i++) {
    const v = buffer.readUInt32LE(76 + i * 4);
    if (v === 0xffffffff) break;
    fatSectors.push(v);
  }
  let difatSector = firstDifatSector;
  for (let i = 0; i < numDifatSectors && difatSector !== 0xfffffffe; i++) {
    const base = sectorAt(difatSector);
    const entriesPerSector = sectorSize / 4 - 1;
    for (let j = 0; j < entriesPerSector; j++) {
      const v = buffer.readUInt32LE(base + j * 4);
      if (v === 0xffffffff) break;
      fatSectors.push(v);
    }
    difatSector = buffer.readUInt32LE(base + sectorSize - 4);
  }
  void numFatSectors;
  void numMiniFatSectors;
  // FAT: the concatenated contents of the FAT sectors.
  const fat = [];
  for (const s of fatSectors) {
    const base = sectorAt(s);
    for (let i = 0; i < sectorSize / 4; i++) fat.push(buffer.readUInt32LE(base + i * 4));
  }
  const chain = (start) => {
    const out = [];
    const seen = new Set();
    let s = start;
    while (s !== 0xfffffffe && s < 0xfffffffa && !seen.has(s) && fat[s] !== undefined) {
      seen.add(s);
      out.push(s);
      s = fat[s];
    }
    return out;
  };
  const readChain = (start) => Buffer.concat(chain(start).map((s) => buffer.subarray(sectorAt(s), sectorAt(s) + sectorSize)));

  // Directory entries are 128 bytes each.
  const dirData = firstDirSector === 0xfffffffe ? Buffer.alloc(0) : readChain(firstDirSector);
  const entries = [];
  for (let off = 0; off + 128 <= dirData.length; off += 128) {
    const nameLen = dirData.readUInt16LE(off + 64);
    if (nameLen < 2) continue;
    const name = dirData.subarray(off, off + Math.max(0, nameLen - 2)).toString("utf16le");
    entries.push({
      name,
      type: dirData.readUInt8(off + 66),
      startSector: dirData.readUInt32LE(off + 116),
      size: dirData.readUInt32LE(off + 120) + dirData.readUInt32LE(off + 124) * 0x100000000,
    });
  }
  const root = entries.find((e) => e.type === 5) || entries[0];
  const wanted = entries.find((e) => e.type === 2 && e.name.toLowerCase() === wantedName.toLowerCase());
  if (!wanted || !root) throw new Error("stream not found");
  if (wanted.size >= miniCutoff) return readChain(wanted.startSector).subarray(0, wanted.size);
  // Small stream: it lives in the mini-stream, addressed by the mini-FAT.
  const miniFat = [];
  for (const s of chain(firstMiniFatSector)) {
    const base = sectorAt(s);
    for (let i = 0; i < sectorSize / 4; i++) miniFat.push(buffer.readUInt32LE(base + i * 4));
  }
  const miniStream = readChain(root.startSector).subarray(0, root.size);
  const out = [];
  let s = wanted.startSector;
  const seen = new Set();
  while (s !== 0xfffffffe && s < 0xfffffffa && !seen.has(s) && miniFat[s] !== undefined) {
    seen.add(s);
    out.push(miniStream.subarray(s * miniSectorSize, s * miniSectorSize + miniSectorSize));
    s = miniFat[s];
  }
  return Buffer.concat(out).subarray(0, wanted.size);
}

function decodePptBytes(bytes) {
  // Single-byte text: Arabic runs use windows-1256, Latin runs
  // windows-1252. Try 1256 first — if it yields Arabic letters, it is
  // Arabic; otherwise fall back to 1252. Both decoders are in Node's
  // built-in ICU, no dependency needed.
  const as1256 = new TextDecoder("windows-1256").decode(bytes);
  if (/[\u0600-\u06FF]/.test(as1256)) return as1256;
  return new TextDecoder("windows-1252").decode(bytes);
}

function extractPptText(buffer) {
  const doc = readCfbStream(buffer, "PowerPoint Document");
  const texts = [];
  let slides = 0;
  const collectUtf16 = (payload) => {
    const s = payload.toString("utf16le");
    if (looksLikeText(s)) texts.push(s.replace(/\x00/g, "").trim());
  };
  const walk = (buf, start, end) => {
    let off = start;
    while (off + 8 <= end) {
      const recVer = buf.readUInt16LE(off) & 0x000f;
      const recType = buf.readUInt16LE(off + 2);
      const recLen = buf.readUInt32LE(off + 4);
      const payloadStart = off + 8;
      const payloadEnd = Math.min(end, payloadStart + recLen);
      const payload = buf.subarray(payloadStart, payloadEnd);
      if (recType === 0x03ee) slides += 1; // RT_Slide container
      if (recType === 0x0fa0 || recType === 0x0fa1) {
        // TextHeader and TextChars: both UTF-16LE. LibreOffice writes
        // the actual slide text in the TextHeader (0x0FA0); real
        // PowerPoint writes it in TextChars (0x0FA1). The plausibility
        // gate tells real text apart from run/property data that
        // happens to sit in the other record.
        collectUtf16(payload);
      } else if (recType === 0x0fa2) {
        // TextBytes: single-byte, charset by run.
        const s = decodePptBytes(payload);
        if (looksLikeText(s)) texts.push(s.replace(/\x00/g, "").trim());
      } else if (recType === 0x0fba) {
        // CString: header/footer strings, UTF-16LE. Some writers
        // prefix a 4-byte character count.
        let p = payload;
        if (p.length >= 6 && p.readUInt32LE(0) * 2 === p.length - 4) p = p.subarray(4);
        collectUtf16(p);
      }
      // Recurse into EVERY container, including OfficeArt (Escher):
      // slide text lives inside ClientTextbox (0xF00D) under Escher
      // containers, so skipping them loses the text entirely.
      if (recVer === 0x0f) walk(buf, payloadStart, payloadEnd);
      if (recLen < 0) break;
      off = payloadStart + recLen;
    }
  };
  walk(doc, 0, doc.length);
  // Clean up: LibreOffice writes the slide master's placeholder
  // prompts ("Click to edit Master title style", "Second level"…)
  // and PowerPoint writes internal "___PPT10" markers as ordinary
  // text — drop those lines so the AI only sees the deck's real
  // content. \r is LibreOffice's paragraph separator in TextHeader.
  const cleaned = texts
    .filter((t) => t)
    .join("\n")
    .split(/\r\n|\r|\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^Click to edit /i.test(l) && !/^(First|Second|Third|Fourth|Fifth|Sixth|Seventh|Eighth|Ninth)( Outline)? Level$/i.test(l) && !/^___PPT\d+$/.test(l))
    .join("\n")
    .trim();
  return {
    text: cleaned,
    slides: slides || undefined,
  };
}

// A payload is real text only if, after stripping NULs, it is at least
// 2 characters, has no C0 control characters (except tab, LF, CR),
// and is at least 90% letters/digits/space/punctuation. Run and
// property data decoded as text fails this at once — it is full of
// small integers, which decode to control characters.
function looksLikeText(s) {
  const t = s.replace(/\x00/g, "");
  if (t.length < 2) return false;
  let good = 0;
  for (const ch of t) {
    const c = ch.codePointAt(0);
    if (c === 0x09 || c === 0x0a || c === 0x0d || c === 0x20) {
      good++;
      continue;
    }
    if (c < 0x20 || c === 0x7f) return false;
    if (
      (c >= 0x21 && c <= 0x2fff) || // Latin, Greek, Cyrillic, Arabic, punctuation…
      (c >= 0x3000 && c <= 0x9fff) || // CJK
      (c >= 0xfb50 && c <= 0xfdff) || // Arabic presentation forms
      (c >= 0xfe70 && c <= 0xfeff) || // Arabic presentation forms-B
      (c >= 0x1f000 && c <= 0x1faff) // emoji
    ) {
      good++;
    } else {
      return false;
    }
  }
  return good / t.length >= 0.9;
}

// ---------- Image generation (Nano Banana) ----------
// "Nano Banana" is Google's image model family. Current IDs (Nov 2026):
// gemini-nano-banana-2.1 (current, GA Oct 6 2026), gemini-3.1-flash-lite-image
// (Lite), gemini-3.1-flash-image (Nano Banana 2, deprecated but still
// works), gemini-2.5-flash-image (original, shuts down Mar 15 2027).
// DEAD IDs, never use again: gemini-3.1-flash-image-preview (shut down
// Jun 25 2026) and gemini-2.0-flash-preview-image-generation (shut down
// Nov 14 2025). All five share one generateContent request format, so
// switching models is a one-line change. Keys rotate inside each model
// with the same tryKeys rules as chat. With an attached image the same
// call becomes image-to-image editing (the image is sent as an
// inlineData part before the prompt).
// HARD TRUTH (verified 2026-11-29 from Render logs + Google's own docs):
// the Gemini API has NO free tier for image output on ANY of these
// models — every image request on a project without billing returns
// 429 RESOURCE_EXHAUSTED, even the very first one. The 8 keys do not
// help: Google quotas are per PROJECT, not per key, and all 8 keys sit
// in the same project. So a 429 here means "no free image tier", not
// "you used up your allowance" — waiting does not fix it; only linking
// billing to the Google Cloud project does (~$0.034 per 1K image,
// $5 minimum prepay). The error message below says exactly that.
// FREE FALLBACKS (verified live): the chain is Gemini (Nano Banana,
// best quality + editing, needs billing) → Cloudflare Workers AI
// (FLUX.2 [klein] 4B, free daily quota, generation + editing, no
// watermark) → Pollinations.ai (Flux, text-to-image only, no key, small
// watermark). Arabic prompts are translated to English first for the
// free providers (translateToEnglish, gemini-3.5-flash-lite, best-effort,
// 10s) because image models understand English far better. Anonymous
// Pollinations images carry a small pollinations.ai watermark (nologo
// needs a free account token — a POLLINATIONS_TOKEN can be added later);
// image EDITING (attached image) cannot use Pollinations — it needs a
// public image URL, so edits run on Gemini, then Cloudflare.
const IMAGE_MODELS = ["gemini-nano-banana-2.1", "gemini-3.1-flash-lite-image", "gemini-3.1-flash-image", "gemini-2.5-flash-image"];

async function callGeminiImage(key, model, prompt, imagePart) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`;
  const parts = [];
  if (imagePart) parts.push({ inlineData: imagePart });
  parts.push({ text: prompt });
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    // Image generation is slower than text: 60s per attempt.
    signal: AbortSignal.timeout(60000),
    body: JSON.stringify({
      contents: [{ parts }],
      generationConfig: { responseModalities: ["TEXT", "IMAGE"] },
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    const err = new Error(`Gemini image ${res.status}`);
    err.status = res.status;
    // Keep the full error body (up to 1200 chars): the quotaId and the
    // "limit: 0" part sit AFTER the message text, and a 300-char slice
    // cut them off — which hid the real cause in the Render logs.
    err.detail = body.slice(0, 1200);
    throw err;
  }
  const data = await res.json();
  const allParts = data.candidates?.[0]?.content?.parts || [];
  const img = allParts.find((p) => p.inlineData && p.inlineData.data);
  const text = allParts.map((p) => p.text || "").join("").trim();
  if (!img) {
    const err = new Error("Gemini image sent no image");
    err.detail = JSON.stringify(data).slice(0, 300);
    throw err;
  }
  return { image: `data:${img.inlineData.mimeType || "image/png"};base64,${img.inlineData.data}`, text };
}

// Cloudflare Workers AI — FLUX.2 [klein] 4B (generation + editing).
// REST input is multipart/form-data: `prompt` (+ `input_image_0` file
// part for edits — the field name matters: a wrong name silently falls
// back to text-to-image). Response JSON: { result: { image: "<base64>" } }.
// Quota exhaustion on the free plan fails the request (never charges) —
// flagged so the caller can say "quota used up today" instead of the
// billing message.
async function callCloudflare(prompt, imagePart) {
  if (!CF_ACCOUNT_ID || !CF_API_TOKEN) {
    const e = new Error("Cloudflare not configured");
    e.skip = true;
    throw e;
  }
  const en = await translateToEnglish(prompt);
  const form = new FormData();
  form.append("prompt", en);
  form.append("width", "1024");
  form.append("height", "1024");
  form.append("seed", String(Math.floor(Math.random() * 1e9)));
  if (imagePart?.data) {
    const buf = Buffer.from(imagePart.data, "base64");
    form.append("input_image_0", new Blob([buf], { type: imagePart.mimeType || "image/jpeg" }), "input.jpg");
  }
  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/ai/run/@cf/black-forest-labs/flux-2-klein-4b`,
    { method: "POST", headers: { Authorization: `Bearer ${CF_API_TOKEN}` }, body: form, signal: AbortSignal.timeout(60000) },
  );
  const type = res.headers.get("content-type") || "";
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    const err = new Error(`Cloudflare image ${res.status}`);
    err.status = res.status;
    err.detail = body.slice(0, 500);
    if (res.status === 429 || /neuron/i.test(body)) err.cloudflareQuota = true;
    throw err;
  }
  if (type.startsWith("image/")) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 1024) throw new Error("Cloudflare image too small");
    return { image: `data:${type.split(";")[0]};base64,${buf.toString("base64")}`, text: "" };
  }
  const data = await res.json().catch(() => ({}));
  const b64 = data?.result?.image || data?.image || "";
  if (!b64) {
    const err = new Error("Cloudflare returned no image");
    err.detail = JSON.stringify(data).slice(0, 300);
    throw err;
  }
  return { image: `data:image/jpeg;base64,${b64}`, text: "" };
}

async function generateImage(prompt, imagePart) {
  let lastError = null;
  for (const model of IMAGE_MODELS) {
    try {
      const r = await tryKeys(GEMINI_KEYS, (k) => callGeminiImage(k, model, prompt, imagePart));
      console.log("image generated by", model, "key", r.keyIndex);
      return { ...r.text, model };
    } catch (e) {
      // A wrong model name (404) throws out of tryKeys at once; key and
      // quota errors exhaust the keys first. Either way the next model
      // in the list is still worth trying before giving up.
      lastError = e;
      console.error("image attempt", model, e.status || "", e.message, e.detail || "");
    }
  }
  // Free provider #1: Cloudflare Workers AI (FLUX.2 klein) — generation
  // AND editing, no watermark, ~100 images/day free. Skipped silently
  // when its Render env vars are absent.
  try {
    const c = await callCloudflare(prompt, imagePart);
    console.log("image generated by cloudflare-flux2");
    return { ...c, model: "cloudflare-flux2" };
  } catch (e) {
    if (!e.skip) {
      console.error("image attempt cloudflare-flux2", e.status || "", e.message, e.detail || "");
      lastError = e;
    }
  }
  // Free fallback for text-to-image only: Pollinations (Flux) needs no
  // key and no billing. Editing an attached image cannot use it (it
  // would need a public image URL), so edits keep the Gemini error.
  if (!imagePart) {
    try {
      const p = await callPollinations(prompt);
      console.log("image generated by pollinations-flux");
      return { ...p, model: "pollinations-flux" };
    } catch (e) {
      console.error("image attempt pollinations-flux", e.message, e.detail || "");
      throw e;
    }
  }
  throw lastError || new Error("No Gemini keys configured");
}

// Translate an Arabic image prompt to English (best-effort, 10s cap):
// image models understand English far better, and a raw Arabic prompt
// ("مدينة مستقبلية") can come back as the wrong scene. Any failure
// returns the original prompt unchanged.
async function translateToEnglish(text) {
  if (!/[\u0600-\u06FF]/.test(text) || !GEMINI_KEYS.length) return text;
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${GEMINI_KEYS[0]}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: AbortSignal.timeout(10000),
        body: JSON.stringify({
          contents: [{ parts: [{ text: `Translate this image prompt to English. Reply with only the English translation, nothing else:\n${text}` }] }],
        }),
      },
    );
    if (!res.ok) return text;
    const data = await res.json();
    const out = data.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("").trim();
    return out && out.length > 0 && out.length < 1000 ? out : text;
  } catch {
    return text;
  }
}

// Free text-to-image via Pollinations.ai (Flux). No key, no signup.
// Random seed per request so the same prompt gives a fresh image.
async function callPollinations(prompt) {
  const en = await translateToEnglish(prompt);
  const seed = Math.floor(Math.random() * 1e9);
  const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(en)}?model=flux&width=1024&height=1024&seed=${seed}&nologo=true`;
  const res = await fetch(url, { signal: AbortSignal.timeout(60000) });
  const type = res.headers.get("content-type") || "";
  if (!res.ok || !type.startsWith("image/")) {
    const err = new Error("Pollinations image failed");
    err.pollinations = true;
    err.detail = `HTTP ${res.status} ${type}`.slice(0, 200);
    throw err;
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 1024) {
    const err = new Error("Pollinations image too small");
    err.pollinations = true;
    throw err;
  }
  const mime = type.split(";")[0] || "image/jpeg";
  return { image: `data:${mime};base64,${buf.toString("base64")}`, text: "" };
}

app.get("/health", (_req, res) => res.json({ ok: true, app: "HAYYAN AI" }));

// Current user's plan + today's usage (drives the badge, pricing
// modal and remaining-usage display in the client).
app.get("/api/me", async (req, res) => {
  let user;
  try { user = await verifyUser(req); } catch (e) { return res.status(401).json({ error: e.message }); }
  const sub = await getSubscription(user);
  res.json({
    email: user.email, plan: sub.plan, effectivePlan: sub.effective,
    months: sub.months, activatedAt: sub.activatedAt, expiresAt: sub.expiresAt,
    isAdmin: isAdminUser(user), billingConfigured,
    usage: await getUsage(user.uid), limits: PLAN_LIMITS[sub.effective],
  });
});

// Admin activation panel API — admin email enforced here, not just UI.
app.post("/api/admin/activate", async (req, res) => {
  const adminUser = await requireAdmin(req, res);
  if (!adminUser) return;
  if (!billingConfigured) return res.status(503).json({ error: "خطوة إعداد واحدة متبقية: أضف FIREBASE_SERVICE_ACCOUNT_JSON في Render أولاً" });
  const email = String(req.body?.email || "").trim().toLowerCase();
  const months = [1, 3, 12].includes(Number(req.body?.months)) ? Number(req.body.months) : 0;
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || !months) return res.status(400).json({ error: "اكتب بريد العميل واختر المدة" });
  try {
    const ref = db.collection("subscriptions").doc(email);
    const snap = await ref.get();
    const now = new Date();
    let base = now, activatedAt = now;
    if (snap.exists) {
      const d = snap.data();
      const exp = d.expiresAt?.toDate ? d.expiresAt.toDate() : null;
      const act = d.activatedAt?.toDate ? d.activatedAt.toDate() : null;
      // Renewal while still active extends from current expiry —
      // no paid days are lost. Expired/new starts from today.
      if (exp && exp.getTime() > now.getTime()) { base = exp; activatedAt = act || now; }
    }
    const expiresAt = addMonths(base, months);
    await ref.set({ email, plan: "pro", months, activatedAt, expiresAt, activatedBy: adminUser.email, updatedAt: now }, { merge: true });
    planCache.delete(email);
    res.json({ ok: true, email, activatedAt: activatedAt.toISOString(), expiresAt: expiresAt.toISOString() });
  } catch (e) { console.error("admin activate failed", e.message); res.status(500).json({ error: "تعذّر التفعيل — حاول مرة أخرى" }); }
});
app.get("/api/admin/subscriptions", async (req, res) => {
  const adminUser = await requireAdmin(req, res);
  if (!adminUser) return;
  if (!billingConfigured) return res.json({ billingConfigured: false, subscriptions: [] });
  try {
    const snap = await db.collection("subscriptions").get();
    const list = snap.docs.map((doc) => {
      const d = doc.data();
      const exp = d.expiresAt?.toDate ? d.expiresAt.toDate() : null;
      const act = d.activatedAt?.toDate ? d.activatedAt.toDate() : null;
      return { email: d.email || doc.id, plan: d.plan || "free", months: d.months || null,
        activatedAt: act ? act.toISOString() : null, expiresAt: exp ? exp.toISOString() : null,
        active: d.plan === "pro" && !!exp && exp.getTime() > Date.now() };
    }).sort((a, b) => String(b.expiresAt).localeCompare(String(a.expiresAt)));
    res.json({ billingConfigured: true, subscriptions: list });
  } catch (e) { console.error("admin list failed", e.message); res.status(500).json({ error: "تعذّر جلب الاشتراكات" }); }
});
app.post("/api/admin/deactivate", async (req, res) => {
  const adminUser = await requireAdmin(req, res);
  if (!adminUser) return;
  if (!billingConfigured) return res.status(503).json({ error: "خطوة إعداد واحدة متبقية: أضف FIREBASE_SERVICE_ACCOUNT_JSON في Render أولاً" });
  const email = String(req.body?.email || "").trim().toLowerCase();
  if (!email) return res.status(400).json({ error: "اكتب بريد العميل" });
  try {
    await db.collection("subscriptions").doc(email).set({ plan: "free", expiresAt: new Date(), updatedAt: new Date() }, { merge: true });
    planCache.delete(email);
    res.json({ ok: true, email });
  } catch (e) { console.error("admin deactivate failed", e.message); res.status(500).json({ error: "تعذّر الإلغاء — حاول مرة أخرى" }); }
});

// Streaming chat: the reply is sent word by word (SSE) so the user sees
// the answer start in about a second instead of waiting for the whole
// reply. Requests are classified and routed (see Smart routing above):
// cache first for repeated questions, document excerpts instead of the
// full document, and a self-review pass for code/math answers.
app.post("/api/chat-stream", async (req, res) => {
  res.on("error", () => {});
  let user, uid;
  try {
    user = await verifyUser(req);
    uid = user.uid;
  } catch (e) {
    return res.status(401).json({ error: e.message });
  }
  try {
    const { messages = [] } = req.body || {};
    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ error: "لا توجد رسائل" });
    }
    const sub = await getSubscription(user);
    try { await checkAndCount(user, sub, "chat"); }
    catch (e) { if (e.planLimit) return planLimitReply(res, e); throw e; }
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
    let delivered = "";
    const onToken = (t) => {
      delivered += t;
      send({ text: t });
    };
    try {
      const cls = classifyRequest(messages);
      if (sub.effective === "free") { cls.search = false; cls.review = false; }
      const cKey = cacheKeyFor(uid, messages, cls);
      const cached = cacheLookup(cKey);
      if (cached) {
        console.log("cache hit", "uid", uid);
        for (let i = 0; i < cached.length; i += 60) onToken(cached.slice(i, i + 60));
        send({ done: true, provider: "cache", model: "cache" });
      } else {
        const genMessages = applyDocRetrieval(messages, cls.text);
        let info = null;
        if (cls.search) {
          try {
            const found = await searchAnswer(genMessages);
            for (let i = 0; i < found.text.length; i += 60) onToken(found.text.slice(i, i + 60));
            info = { provider: found.provider, model: found.model };
            console.log("web search answer delivered", "uid", uid);
          } catch (e) {
            console.error("web search unavailable, normal route", e.status || "", e.message);
          }
        }
        if (!info && cls.review) {
          const first = await collectCandidates(candidatesFor(cls), genMessages);
          try {
            info = await streamCandidates(reviewerCandidates(first.provider), reviewMessages(cls.text, first.text), onToken);
            console.log("reviewed answer", first.provider, first.model, "->", info.provider, info.model);
          } catch (e) {
            // Reviewer unreachable: deliver the original answer as-is.
            console.error("review failed, delivering original", e.status || "", e.message);
            delivered = "";
            for (let i = 0; i < first.text.length; i += 60) onToken(first.text.slice(i, i + 60));
            info = { provider: first.provider, model: first.model };
          }
        } else if (!info) {
          info = await streamCandidates(candidatesFor(cls), genMessages, onToken);
        }
        cacheStore(cKey, delivered);
        console.log("chat stream", info.provider, info.model, "tier", cls.tier, "uid", uid);
        send({ done: true, provider: info.provider, model: info.model });
      }
    } catch (e) {
      console.error("chat stream error", e.status || "", e.message, e.detail || "");
      let msg = "تعذّر الوصول للذكاء الاصطناعي";
      if (e.status === 429) msg = "كل النماذج وصلت حد الاستخدام، حاول بعد قليل";
      else if (e.status === 401 || e.status === 403) msg = "مفاتيح الذكاء الاصطناعي غير صالحة — راجع المفاتيح في Render";
      else if (e.status === 404) msg = "النموذج غير متاح حالياً من المزوّد";
      send({ error: msg });
    }
    res.end();
  } catch (e) {
    if (!res.headersSent) res.status(500).json({ error: "تعذّر الوصول للذكاء الاصطناعي" });
    else res.end();
  }
});

// Automatic long-term memory: the client sends a user message that
// mentions the user himself; a light model extracts durable facts
// (name, study, work, city, interests, projects) and the client merges
// them into that user's own memory list. Facts come from the user's
// own words only — never from the assistant's reply, which could
// invent them. Best-effort: any failure returns no facts and the chat
// is never affected.
const MEMORY_EXTRACT_PROMPT = `استخرج من رسالة المستخدم حقائق ثابتة عنه هو شخصياً فقط: الاسم، الدراسة، العمل، المدينة، الاهتمامات، المشاريع، التفضيلات. تجاهل الأسئلة والطلبات المؤقتة وأي كلام عن أشخاص آخرين. اكتب كل حقيقة في سطر يبدأ بـ "- " وبصياغة قصيرة واضحة، بحد أقصى 5 حقائق. إذا لا توجد حقيقة ثابتة، اكتب: لا شيء`;

app.post("/api/memory-extract", async (req, res) => {
  try {
    await verifyUid(req);
    const userText = String(req.body?.userText || "").slice(0, 2000).trim();
    if (userText.length < 8) return res.json({ facts: [] });
    const messages = [{ role: "user", parts: [{ text: `رسالة المستخدم:\n${userText}` }] }];
    let text = "";
    try {
      if (GROQ_KEYS.length) text = await callGroq(nextKey("groq"), "openai/gpt-oss-20b", messages, MEMORY_EXTRACT_PROMPT);
    } catch (e) {
      console.error("memory extract groq failed", e.status || "", e.message);
    }
    if (!text && GEMINI_KEYS.length) {
      try {
        text = await callGemini(nextKey("gemini"), "gemini-3.5-flash-lite", messages, MEMORY_EXTRACT_PROMPT);
      } catch (e) {
        console.error("memory extract gemini failed", e.status || "", e.message);
      }
    }
    const facts = text
      .split("\n")
      .map((l) => l.trim().replace(/^[-•*]\s*/, "").trim())
      .filter((l) => l.length >= 3 && l.length <= 120 && l !== "لا شيء")
      .slice(0, 5);
    res.json({ facts });
  } catch (e) {
    if (e.auth) return res.status(401).json({ error: e.message });
    console.error("memory extract error", e.message);
    res.json({ facts: [] });
  }
});

app.post("/api/chat", async (req, res) => {
  try {
    // 1) Verify Firebase ID token (skip only when Firebase is not configured,
    //    so the server can still be smoke-tested; production must set it).
    const user = await verifyUser(req);
    const uid = user.uid;

    const { model = "gemini-2.5-flash", messages = [] } = req.body || {};
    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ error: "لا توجد رسائل" });
    }
    const sub = await getSubscription(user);
    try { await checkAndCount(user, sub, "chat"); }
    catch (e) { if (e.planLimit) return planLimitReply(res, e); throw e; }

    let result;
    // Auto mode (the only mode the UI uses): try the models in order,
    // rotating keys inside each model, and move to the next model when
    // one has no keys or fails with a retryable error. The models share
    // the same request (and the user's memory, sent by the client), so
    // they understand the person together instead of in isolation.
    if (model === "auto" || !model) {
      let lastError = null;
      for (const cand of AUTO_ORDER) {
        const keys = cand.provider === "gemini" ? GEMINI_KEYS : GROQ_KEYS;
        if (!keys.length) continue;
        try {
          const r = await tryKeys(keys, (k) => (cand.provider === "gemini" ? callGemini(k, cand.model, messages) : callGroq(k, cand.model, messages)));
          result = { text: r.text, provider: cand.provider, model: cand.model, keyIndex: r.keyIndex };
          break;
        } catch (e) {
          // Any failure in one model moves to the next one automatically:
          // a wrong model name, a bad key, quota, or a provider outage
          // must never stop the whole chain.
          lastError = e;
        }
      }
      if (!result) {
        if (lastError) throw lastError;
        return res.status(500).json({ error: "لم تُضبط أي مفاتيح في Render" });
      }
      return res.json({ text: result.text, provider: result.provider, model: result.model, keyIndex: result.keyIndex, uid });
    }
    if (GEMINI_MODELS[model]) {
      if (!GEMINI_KEYS.length) return res.status(500).json({ error: "لم تُضبط مفاتيح Gemini في Render" });
      result = await tryKeys(GEMINI_KEYS, (k) => callGemini(k, GEMINI_MODELS[model], messages));
      return res.json({ text: result.text, provider: "gemini", model, keyIndex: result.keyIndex, uid });
    }
    if (GROQ_MODELS[model]) {
      if (!GROQ_KEYS.length) return res.status(500).json({ error: "لم تُضبط مفاتيح Groq في Render" });
      result = await tryKeys(GROQ_KEYS, (k) => callGroq(k, GROQ_MODELS[model], messages));
      return res.json({ text: result.text, provider: "groq", model, keyIndex: result.keyIndex, uid });
    }
    return res.status(400).json({ error: "موديل غير معروف" });
  } catch (e) {
    if (e.auth) return res.status(401).json({ error: e.message });
    console.error("chat error", e.status || "", e.message, e.detail || "");
    // Tell the client the real reason instead of one generic message,
    // so a key / quota / model problem can be told apart and fixed.
    let msg = "تعذّر الوصول للذكاء الاصطناعي";
    let status = 500;
    if (e.status === 429) { msg = "كل النماذج وصلت حد الاستخدام، حاول بعد قليل"; status = 429; }
    else if (e.status === 401 || e.status === 403) { msg = "مفاتيح الذكاء الاصطناعي غير صالحة — راجع المفاتيح في Render"; }
    else if (e.status === 404) { msg = "النموذج غير متاح حالياً من المزوّد"; }
    res.status(status).json({ error: msg });
  }
});

// Read an uploaded document and return its text: the client sends the
// file as base64 and the AI then answers from the returned text. PDF,
// PowerPoint (.pptx) and old binary PowerPoint (.ppt) — the .ppt reader
// is hand-rolled (OLE + record walk) because no npm library covers it.
// Scanned image-only PDFs return empty text, answered with a clear
// Arabic message instead of garbage.
app.post("/api/extract", async (req, res) => {
  try {
    const user = await verifyUser(req);
    const uid = user.uid;
    const { name = "", mimeType = "", data } = req.body || {};
    if (!data || typeof data !== "string") return res.status(400).json({ error: "لم يصل أي ملف" });
    const buffer = Buffer.from(data, "base64");
    if (buffer.length > 10 * 1024 * 1024) return res.status(400).json({ error: "الملف كبير جداً — الحد 10 ميغابايت" });
    const sub = await getSubscription(user);
    try { await checkAndCount(user, sub, "files"); }
    catch (e) { if (e.planLimit) return planLimitReply(res, e); throw e; }
    const lower = String(name).toLowerCase();
    let out;
    if (lower.endsWith(".pdf") || mimeType === "application/pdf") {
      out = await extractPdfText(buffer);
    } else if (
      lower.endsWith(".pptx") ||
      mimeType === "application/vnd.openxmlformats-officedocument.presentationml.presentation"
    ) {
      out = await extractPptxText(buffer);
    } else if (lower.endsWith(".ppt")) {
      out = extractPptText(buffer);
    } else {
      return res.status(400).json({ error: "نوع الملف غير مدعوم — أرفق PDF أو PowerPoint (.pptx)" });
    }
    let text = (out.text || "").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
    if (!text) {
      return res.json({ text: "", empty: true, name, pages: out.pages, slides: out.slides, truncated: false });
    }
    const truncated = text.length > MAX_DOC_CHARS;
    if (truncated) text = text.slice(0, MAX_DOC_CHARS);
    console.log("extract", uid, name, `${text.length} chars`, out.pages ? `${out.pages} pages` : out.slides ? `${out.slides} slides` : "");
    res.json({ text, name, pages: out.pages, slides: out.slides, truncated, empty: false });
  } catch (e) {
    if (e.auth) return res.status(401).json({ error: e.message });
    console.error("extract error", e.message);
    res.status(400).json({ error: "تعذّر قراءة الملف — تأكد أنه PDF أو PowerPoint سليم" });
  }
});

// Generate an image with Nano Banana (Gemini image models). Body:
// { message: the description, image?: attached image as inlineData
// for editing }. Returns { image: data URL, model, text? }.
app.post("/api/image", async (req, res) => {
  try {
    const user = await verifyUser(req);
    const uid = user.uid;
    const { message = "", image = null } = req.body || {};
    const prompt = String(message || "").trim();
    if (!prompt) return res.status(400).json({ error: "اكتب وصفاً للصورة التي تريدها" });
    if (prompt.length > 2000) return res.status(400).json({ error: "وصف الصورة طويل جداً" });
    const sub = await getSubscription(user);
    try { await checkAndCount(user, sub, "images"); }
    catch (e) { if (e.planLimit) return planLimitReply(res, e); throw e; }
    if (!GEMINI_KEYS.length) return res.status(500).json({ error: "لم تُضبط مفاتيح Gemini في Render" });
    const out = await generateImage(prompt, image);
    console.log("image", out.model, "uid", uid);
    res.json({ image: out.image, model: out.model, text: out.text || "" });
  } catch (e) {
    if (e.auth) return res.status(401).json({ error: e.message });
    console.error("image error", e.status || "", e.message, e.detail || "");
    // A 429 on images is (almost) never a used-up daily allowance:
    // the Gemini API has no free tier for image output, so a project
    // without billing gets 429 on the very first image. Say so plainly
    // instead of "try again later" — waiting fixes nothing. Only a
    // per-minute burst (quotaId contains PerMinute) is worth a retry.
    let msg = "تعذّر إنشاء الصورة، حاول مرة أخرى";
    if (e.pollinations) msg = "تعذّر إنشاء الصورة الآن من الخدمة المجانية، حاول مرة أخرى";
    else if (e.cloudflareQuota) msg = "انتهت حصة الصور المجانية اليوم من Cloudflare (حوالي 100 صورة)، وتتجدد غداً — جرّب غداً، أو فعّل فوترة Gemini لتوليد بلا حدود";
    else if (e.status === 429) {
      const d = (e.detail || "").toLowerCase();
      msg = d.includes("perminute")
        ? "طلبات كثيرة في نفس الدقيقة — جرّب بعد دقيقة"
        : "توليد الصور غير متاح على المفاتيح المجانية — Google لا توفّر توليد صور مجاني عبر الـ API، ويحتاج تفعيل الفوترة في مشروع Google Cloud (حوالي 0.034 دولار للصورة). الانتظار لن يحل المشكلة.";
    } else if (e.status === 401 || e.status === 403) msg = "مفاتيح الذكاء الاصطناعي غير صالحة — راجع المفاتيح في Render";
    else if (e.status === 404) msg = "توليد الصور غير متاح حالياً من المزوّد";
    res.status(500).json({ error: msg });
  }
});

app.listen(PORT, () => console.log(`HAYYAN AI server on ${PORT}`));
