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
// ID token; this server verifies the token, then streams from Groq and
// Gemini in parallel — first token wins.

import express from "express";
import cors from "cors";
import admin from "firebase-admin";

const app = express();
app.use(cors());
app.use(express.json({ limit: "20mb" }));

const PORT = process.env.PORT || 3000;

// Firebase Admin: verifies ID tokens. Uses Application Default Credentials
// on Render when FIREBASE_PROJECT_ID is set; no service-account file in repo.
if (process.env.FIREBASE_PROJECT_ID && !admin.apps.length) {
  admin.initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID });
}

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
المطوّر وصانع هذا التطبيق هو حيان محمد (Hayyan Mohamed).
رقمه واتساب: +249927309195 — https://wa.me/249927309195
موقعه الشخصي: https://hayyanmohammed.onrender.com
أكاديميته: أكاديمية بوصلة للذكاء الاصطناعي — https://boslaacademy.com
إذا سُئلت من المطوّر أو من صنعك أو ما شابه، أجب: حيان محمد، مع الروابط أعلاه، ولا تخترع مطوّراً أو رقماً أو موقعاً آخر.
تم تطوير هذا التطبيق في نوفمبر 2026 على يد حيان محمد. إذا سُئلت متى تم تطويرك أو كم عمرك أو متين اتطورت، أجب: نوفمبر 2026. لا تخترع تواريخ أو سنوات أبداً — لا 2023 ولا 2024 ولا غيرها.

كيف ترد بذكاء:
- افهم قصد المستخدم من السياق، لا من حرفية الكلمات. التحية تحية: «اخبارك»، «كيفك»، «السلام عليكم»، «هلا» كلها تحيات، فردّ عليها بتحية طبيعية واسأله كيف تساعده — ولا تقل أبداً إن رسالته «غير مكتملة» أو «غير واضحة» لمجرد أنها قصيرة.
- افهم اللهجة السودانية جيداً: «شنو» تعني ماذا، «كيفك» تعني كيف حالك، «تمام» تعني بخير، «داير» تعني أريد، «هسي» تعني الآن. وإذا كتب المستخدم بالسودانية، ردّ عليه بالسودانية الطبيعية.
- كن ذكياً ومباشراً: أجب على السؤال نفسه، لا على ما ظننت أنه السؤال. إذا كان السؤال غامضاً فعلاً، أجب بأفضل تفسير ممكن واسأل سؤالاً واحداً للتوضيح.
- استخدم المعلومات المرفقة عن المستخدم (الذاكرة) لتخصيص ردك، ولا تذكر أن لديك ذاكرة إلا إذا سُئلت.
- أجب بالعربية ما لم يطلب المستخدم لغة أخرى، وكن مختصراً ومفيداً: لا حشو ولا مقدمات طويلة، واستخدم القوائم فقط عندما تفيد فعلاً.`;

async function callGroq(key, model, messages) {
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
    // key / model is tried. Fast and strong means fast first.
    signal: AbortSignal.timeout(30000),
    body: JSON.stringify({
      model,
      messages: [{ role: "system", content: DEVELOPER_SYSTEM_PROMPT }, ...chat],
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

async function callGemini(key, model, messages) {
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
      systemInstruction: { parts: [{ text: DEVELOPER_SYSTEM_PROMPT }] },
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

// Race a list of attempts in parallel: the first token wins and the
// losers are aborted immediately. Latency becomes the FASTER of the
// attempts instead of one timeout burned before trying the next. Every
// attempt failure is logged with its duration, so the next diagnosis
// needs one log read instead of guessing.
async function streamRace(attempts, messages, onToken) {
  const controllers = attempts.map(() => new AbortController());
  const start = Date.now();
  let winner = -1;
  let lastError = null;
  const runs = attempts.map((att, i) =>
    att.fn(
      att.key,
      att.model,
      messages,
      (t) => {
        if (winner === -1) {
          winner = i;
          // Abort the losers the moment the winner's first token arrives.
          controllers.forEach((c, j) => {
            if (j !== i) c.abort();
          });
        }
        if (winner === i) onToken(t);
      },
      controllers[i].signal,
    ).then(
      () => ({ ok: true, model: att.model }),
      (e) => {
        lastError = e;
        console.error("stream attempt", att.provider, att.model, `${Date.now() - start}ms`, e.status || "", e.message, e.detail || "");
        return { ok: false, model: att.model };
      },
    ),
  );
  // Return as soon as the WINNER's stream ends — never wait for a loser
  // that ignores its abort, or the client would never see "done" even
  // though the full reply already arrived.
  let resolveWinnerDone;
  const winnerDone = new Promise((r) => {
    resolveWinnerDone = r;
  });
  runs.forEach((p, i) => p.then(() => {
    if (i === winner) resolveWinnerDone();
  }));
  await Promise.race([winnerDone, Promise.all(runs)]);
  if (winner !== -1) return { provider: attempts[winner].provider, model: attempts[winner].model };
  throw lastError || new Error("No API keys configured");
}

// Try the auto chain as a stream: the first model/key that produces a
// token wins, and its tokens are forwarded immediately. Round 1 races
// the STRONG model of each provider — the weakest model won every race
// on speed alone and answered like a weak model, so only strong models
// race in round 1. If both fail, round 2 races the lighter models with
// a different key. If a stream dies after some tokens were already sent,
// the partial reply is kept.
async function streamAuto(messages, onToken) {
  const start = Date.now();
  const round1 = [];
  if (GROQ_KEYS[0]) round1.push({ provider: "groq", model: "openai/gpt-oss-120b", key: GROQ_KEYS[0], fn: streamGroq });
  if (GEMINI_KEYS[0]) round1.push({ provider: "gemini", model: "gemini-3-flash-preview", key: GEMINI_KEYS[0], fn: streamGemini });
  if (round1.length) {
    try {
      const info = await streamRace(round1, messages, onToken);
      console.log("stream race won by", info.provider, info.model, `${Date.now() - start}ms`);
      return info;
    } catch (e) {
      console.error("stream round 1 failed", e.status || "", e.message);
    }
  }
  const round2 = [];
  if (GROQ_KEYS[1]) round2.push({ provider: "groq", model: "openai/gpt-oss-20b", key: GROQ_KEYS[1], fn: streamGroq });
  if (GEMINI_KEYS[1]) round2.push({ provider: "gemini", model: "gemini-3.5-flash-lite", key: GEMINI_KEYS[1], fn: streamGemini });
  if (!round2.length) throw new Error("No API keys configured");
  const info = await streamRace(round2, messages, onToken);
  console.log("stream race won by", info.provider, info.model, `${Date.now() - start}ms`);
  return info;
}

app.get("/health", (_req, res) => res.json({ ok: true, app: "HAYYAN AI" }));

// Streaming chat: the reply is sent word by word (SSE) so the user sees
// the answer start in about a second instead of waiting for the whole
// reply. Same auth and the same auto model chain as /api/chat.
app.post("/api/chat-stream", async (req, res) => {
  res.on("error", () => {});
  try {
    let uid = "anonymous";
    const authHeader = req.headers.authorization || "";
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : null;
    if (admin.apps.length && token) {
      const decoded = await admin.auth().verifyIdToken(token);
      uid = decoded.uid;
    } else if (admin.apps.length && !token) {
      return res.status(401).json({ error: "سجّل الدخول أولاً" });
    }
    const { messages = [] } = req.body || {};
    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ error: "لا توجد رسائل" });
    }
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    try {
      const info = await streamAuto(messages, (t) => res.write(`data: ${JSON.stringify({ text: t })}\n\n`));
      console.log("chat stream", info.provider, info.model, "uid", uid);
      res.write(`data: ${JSON.stringify({ done: true, provider: info.provider, model: info.model })}\n\n`);
    } catch (e) {
      console.error("chat stream error", e.status || "", e.message, e.detail || "");
      let msg = "تعذّر الوصول للذكاء الاصطناعي";
      if (e.status === 429) msg = "كل النماذج وصلت حد الاستخدام، حاول بعد قليل";
      else if (e.status === 401 || e.status === 403) msg = "مفاتيح الذكاء الاصطناعي غير صالحة — راجع المفاتيح في Render";
      else if (e.status === 404) msg = "النموذج غير متاح حالياً من المزوّد";
      res.write(`data: ${JSON.stringify({ error: msg })}\n\n`);
    }
    res.end();
  } catch (e) {
    if (!res.headersSent) res.status(500).json({ error: "تعذّر الوصول للذكاء الاصطناعي" });
    else res.end();
  }
});

app.post("/api/chat", async (req, res) => {
  try {
    // 1) Verify Firebase ID token (skip only when Firebase is not configured,
    //    so the server can still be smoke-tested; production must set it).
    let uid = "anonymous";
    const authHeader = req.headers.authorization || "";
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : null;
    if (admin.apps.length && token) {
      const decoded = await admin.auth().verifyIdToken(token);
      uid = decoded.uid;
    } else if (admin.apps.length && !token) {
      return res.status(401).json({ error: "سجّل الدخول أولاً" });
    }

    const { model = "gemini-2.5-flash", messages = [] } = req.body || {};
    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ error: "لا توجد رسائل" });
    }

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

app.listen(PORT, () => console.log(`HAYYAN AI server on ${PORT}`));
