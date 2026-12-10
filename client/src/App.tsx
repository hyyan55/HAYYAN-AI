import { useEffect, useMemo, useRef, useState } from "react";
import {
  createUserWithEmailAndPassword,
  getRedirectResult,
  GoogleAuthProvider,
  onAuthStateChanged,
  sendEmailVerification,
  sendPasswordResetEmail,
  signInWithCredential,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut,
  updateProfile,
  type User,
} from "firebase/auth";
import { auth, firebaseConfigured, googleProvider } from "./firebase";
import { API_URL, DEVELOPER } from "./config";

type Part = { text?: string; inlineData?: { mimeType: string; data: string } };
type Msg = { role: "user" | "assistant"; parts: Part[]; text: string; image?: string; attachment?: { kind: "doc" | "file"; name: string } };
type Doc = { name: string; text: string };
type Chat = { id: string; title: string; messages: Msg[]; updatedAt: number; doc?: Doc };
type MeInfo = { email: string; plan: "free" | "pro"; effectivePlan: "free" | "pro"; months: number | null; activatedAt: string | null; expiresAt: string | null; isAdmin: boolean; billingConfigured: boolean; usage: { chat: number; files: number; images: number }; limits: { chat: number; files: number; images: number } };
type SubRow = { email: string; plan: string; months: number | null; activatedAt: string | null; expiresAt: string | null; active: boolean };
const ADMIN_EMAIL = "hyyanmohamed55@gmail.com";
const PRO_FEATURES = ["حدود يومية عالية: 500 رسالة و50 ملفاً و20 صورة", "أقوى النماذج مع مراجعة الكود والرياضيات", "بحث الويب للأخبار والأسعار والمعلومات الحديثة", "إنشاء الصور وتعديلها", "شارة Pro على حسابك"];
const PLANS = [
  { id: "free", name: "المجاني", price: "0", unit: "جنيه", months: 0, badge: "", features: ["محادثة ذكية بالعربية واللهجة السودانية", "25 رسالة يومياً", "رفع ملفين يومياً", "إنشاء صورة واحدة يومياً", "ذاكرة شخصية وحفظ الدردشات"] },
  { id: "pro1", name: "Pro — شهر", price: "10,000", unit: "جنيه / شهر", months: 1, badge: "", features: PRO_FEATURES },
  { id: "pro3", name: "Pro — 3 شهور", price: "20,000", unit: "جنيه / 3 شهور", months: 3, badge: "الأكثر توفيراً — وفّر 10,000", features: PRO_FEATURES },
  { id: "pro12", name: "Pro — سنة", price: "60,000", unit: "جنيه / سنة", months: 12, badge: "أفضل قيمة — 5,000 شهرياً، وفّر 50%", features: PRO_FEATURES },
];
function fmtDate(iso: string | null) {
  if (!iso) return "";
  try { return new Intl.DateTimeFormat("ar-EG", { day: "numeric", month: "long", year: "numeric" }).format(new Date(iso)); } catch { return iso.slice(0, 10); }
}
// Package duration label from the stored subscription months.
function durationLabel(months: number | null) {
  if (months === 1) return "شهر";
  if (months === 3) return "3 شهور";
  if (months === 12) return "سنة";
  return "";
}
// Whole days left until expiry (today counts as a remaining day).
function remainingDays(expiresAt: string | null) {
  if (!expiresAt) return null;
  const ms = new Date(expiresAt).getTime() - Date.now();
  return Math.max(0, Math.ceil(ms / 86400000));
}
function daysLabel(n: number) {
  const num = n.toLocaleString("ar-EG");
  if (n === 0) return "ينتهي اليوم";
  if (n === 1) return "يوم واحد";
  if (n === 2) return "يومان";
  if (n <= 10) return `${num} أيام`;
  return `${num} يوماً`;
}
// Elapsed share of the subscription period, 0-100, for the progress bar.
function elapsedPct(activatedAt: string | null, expiresAt: string | null) {
  if (!activatedAt || !expiresAt) return null;
  const start = new Date(activatedAt).getTime();
  const end = new Date(expiresAt).getTime();
  if (!(end > start)) return null;
  return Math.min(100, Math.max(0, ((Date.now() - start) / (end - start)) * 100));
}

function uid() {
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}

// Base64 without blowing the stack on large files: the naive
// String.fromCharCode(...bytes) spread crashes past ~100k elements.
function arrayBufferToBase64(buf: ArrayBuffer) {
  const bytes = new Uint8Array(buf);
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + CHUNK)));
  }
  return btoa(bin);
}

// Is this message asking for an image? Generation/delivery verbs +
// «صورة/صوره/صور», or a bare «صورة …» at the start of the message
// («صورة جبل»، «صورة لجبل»). A bare «صورة» mid-sentence does NOT
// trigger — «اشرح لي هذه الصورة» and «الصورة ما ظهرت» must reach the
// chat, not the image generator. «صوره» with ه is the spelling Hayyan
// actually types, so both spellings are matched.
const IMAGE_REQUEST_RE =
  /(ارسم|رسم|(أنشئ|انشئ|اعمل|أعمل|ولّد|ولد|صمّم|صمم|اعطني|أعطني|اعطيني|أعطيني|عطني|أريد|اريد|أبغى|ابغى|عايز|عايزة|هات|جيب|سوّي|سوي)\s+(لي\s+)?(صورة|صوره|صور|رسمة)|^(صورة|صوره|صور)\s+(ل|لـ|عن|من)?\s*\S|generate (an? )?(image|picture|photo)|create (an? )?(image|picture|photo)|draw( (a|an|me))?|make (me )?(an? )?(image|picture|photo)|paint( (a|an|me))?|give me (an? )?(image|picture|photo)|show me (an? )?(image|picture|photo)|i want (an? )?(image|picture|photo))/i;
function isImageRequest(text: string) {
  return IMAGE_REQUEST_RE.test(text);
}

// ---------- Safe Markdown rendering for assistant replies ----------
// Escapes HTML first, then renders bold, links, lists, headings, code
// and TABLES — so ** and [text](url) never show raw and links really
// open. A pipe table without this renders as jumbled lines on a phone,
// so tables become a real <table> inside a horizontal scroller.
function escapeHtml(s: string) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
// Split one "| a | b |" row into cells, or null if it is not a row.
function splitTableRow(line: string): string[] | null {
  const t = line.trim();
  if (!t.startsWith("|") || !t.endsWith("|")) return null;
  const cells = t.slice(1, -1).split("|").map((c) => c.trim());
  if (cells.length < 2) return null;
  return cells;
}
function isTableSep(line: string): boolean {
  const cells = splitTableRow(line);
  return !!cells && cells.every((c) => /^:?-{1,}:?$/.test(c));
}
function renderInline(s: string): string {
  let out = escapeHtml(s);
  out = out.replace(/`([^`\n]+)`/g, "<code>$1</code>");
  out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  // Single *...* is BOLD too (WhatsApp convention, and what the models
  // actually emit). It must never become <em>: italic Arabic in this
  // design reads as a slanted serif and looks broken.
  out = out.replace(/(^|[^*\w])\*([^*\n]+)\*/g, "$1<strong>$2</strong>");
  out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  out = out.replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, '$1<a href="$2" target="_blank" rel="noopener noreferrer">$2</a>');
  return out;
}
function renderMarkdown(text: string): string {
  const lines = text.split("\n");
  let html = "";
  let para: string[] = [];
  let inUl = false;
  let inOl = false;
  let inCode = false;
  const flushPara = () => {
    if (para.length) {
      html += `<p>${para.map(renderInline).join("<br>")}</p>`;
      para = [];
    }
  };
  const closeLists = () => {
    if (inUl) {
      html += "</ul>";
      inUl = false;
    }
    if (inOl) {
      html += "</ol>";
      inOl = false;
    }
  };
  for (let li = 0; li < lines.length; li++) {
    const raw = lines[li];
    const line = raw.replace(/\s+$/, "");
    if (line.trim().startsWith("```")) {
      flushPara();
      closeLists();
      if (inCode) {
        html += "</code></pre>";
        inCode = false;
      } else {
        html += "<pre><code>";
        inCode = true;
      }
      continue;
    }
    if (inCode) {
      html += escapeHtml(line) + "\n";
      continue;
    }
    const t = line.trim();
    if (!t) {
      flushPara();
      closeLists();
      continue;
    }
    // Markdown table: a | header | row followed by a | --- | separator.
    const headerCells = splitTableRow(t);
    if (headerCells && li + 1 < lines.length && isTableSep(lines[li + 1].trim())) {
      flushPara();
      closeLists();
      const seps = splitTableRow(lines[li + 1].trim())!;
      const aligns = seps.map((c) => (c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : c.startsWith(":") ? "left" : ""));
      const alignAttr = (a: string) => (a ? ` style="text-align:${a}"` : "");
      let tbl = `<div class="md-table-wrap"><table><thead><tr>${headerCells.map((c, j) => `<th${alignAttr(aligns[j] || "")}>${renderInline(c)}</th>`).join("")}</tr></thead><tbody>`;
      li++; // skip the separator row
      while (li + 1 < lines.length) {
        const row = splitTableRow(lines[li + 1].trim());
        if (!row) break;
        li++;
        tbl += `<tr>${row.map((c, j) => `<td${alignAttr(aligns[j] || "")}>${renderInline(c)}</td>`).join("")}</tr>`;
      }
      tbl += "</tbody></table></div>";
      html += tbl;
      continue;
    }
    if (/^---+$/.test(t)) {
      flushPara();
      closeLists();
      html += "<hr>";
      continue;
    }
    const h = t.match(/^(#{1,3})\s+(.*)$/);
    if (h) {
      flushPara();
      closeLists();
      const lvl = h[1].length + 2;
      html += `<h${lvl}>${renderInline(h[2])}</h${lvl}>`;
      continue;
    }
    const item = t.match(/^(?:[-*•])\s+(.*)$/);
    const num = t.match(/^\d+[.)]\s+(.*)$/);
    if (item || num) {
      flushPara();
      if (num) {
        if (inUl) {
          html += "</ul>";
          inUl = false;
        }
        if (!inOl) {
          html += "<ol>";
          inOl = true;
        }
        html += `<li>${renderInline(num[1])}</li>`;
      } else {
        if (inOl) {
          html += "</ol>";
          inOl = false;
        }
        if (!inUl) {
          html += "<ul>";
          inUl = true;
        }
        html += `<li>${renderInline(item![1])}</li>`;
      }
      continue;
    }
    closeLists();
    para.push(t);
  }
  flushPara();
  closeLists();
  if (inCode) html += "</code></pre>";
  return html;
}

export default function App() {
  // ---------- Auth gate: login FIRST, no chat before sign-in ----------
  const [user, setUser] = useState<User | null>(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [personName, setPersonName] = useState("");
  // Login vs signup are two separate modes now (2026-11-29 21:12 CAT:
  // Hayyan asked for a clear difference between them). The old screen
  // showed the name field and both actions stacked together, so a
  // user could not tell which one they were doing.
  const [authMode, setAuthMode] = useState<"login" | "signup">("login");
  const [authError, setAuthError] = useState("");
  const [authInfo, setAuthInfo] = useState("");
  const [verifyMsg, setVerifyMsg] = useState("");
  const [verifyBusy, setVerifyBusy] = useState(false);
  const [, setAuthTick] = useState(0);

  useEffect(() => {
    if (!auth) {
      setAuthLoading(false);
      return;
    }
    // Complete a Google redirect sign-in (used by the Android app, where
    // popups do not work inside the native WebView). On the web this
    // returns null and changes nothing.
    getRedirectResult(auth).catch(() => {});
    return onAuthStateChanged(auth, (u) => {
      setUser(u);
      setAuthLoading(false);
    });
  }, []);

  // ---------- State: per-user only, keyed by Firebase UID ----------
  // Each user sees ONLY their own chats and memory. Nothing is shared
  // between users: the key always includes this user's UID.
  const storeKey = (suffix: string) => (user ? `hayyan-ai:${user.uid}:${suffix}` : `hayyan-ai:anon:${suffix}`);
  const [chats, setChats] = useState<Chat[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [view, setView] = useState<"chat" | "memory" | "settings" | "about">("chat");
  const [drawer, setDrawer] = useState(false);
  const [facts, setFacts] = useState<string[]>([]);
  const [newFact, setNewFact] = useState("");
  const [useMemory, setUseMemory] = useState(true);
  const [search, setSearch] = useState("");
  const [attach, setAttach] = useState<Part | null>(null);
  const [attachName, setAttachName] = useState("");
  const [pendingDoc, setPendingDoc] = useState<Doc | null>(null);
  const [attachLoading, setAttachLoading] = useState(false);
  // Bumps on every new pick / removal so a late async read from an
  // abandoned file can never re-add an attachment the user removed.
  const attachSeq = useRef(0);
  const [me, setMe] = useState<MeInfo | null>(null);
  const [pricingOpen, setPricingOpen] = useState(false);
  const [pricingMsg, setPricingMsg] = useState("");
  const [showRenew, setShowRenew] = useState(false);
  const [adminOpen, setAdminOpen] = useState(false);
  const [subs, setSubs] = useState<SubRow[]>([]);
  const [adminEmail, setAdminEmail] = useState("");
  const [adminMonths, setAdminMonths] = useState(1);
  const [adminMsg, setAdminMsg] = useState("");
  const [adminBusy, setAdminBusy] = useState(false);
  const [toast, setToast] = useState("");
  // Offline state: the bundled app must never show a browser error
  // page. When the connection drops we show an in-app Arabic notice
  // (history stays visible from local storage) and it disappears by
  // itself when the connection returns.
  const [online, setOnline] = useState(() => navigator.onLine);
  useEffect(() => {
    const goOnline = () => { setOnline(true); setError(""); void fetchMe(); };
    const goOffline = () => setOnline(false);
    window.addEventListener("online", goOnline);
    window.addEventListener("offline", goOffline);
    return () => { window.removeEventListener("online", goOnline); window.removeEventListener("offline", goOffline); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const fileRef = useRef<HTMLInputElement>(null);

  function showToast(msg: string) {
    setToast(msg);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(""), 2500);
  }

  useEffect(() => {
    if (!user) return;
    try {
      setChats(JSON.parse(localStorage.getItem(storeKey("chats")) || "[]"));
      setFacts(JSON.parse(localStorage.getItem(storeKey("memory")) || "[]"));
      setUseMemory(localStorage.getItem(storeKey("useMemory")) !== "false");
    } catch {
      setChats([]);
      setFacts([]);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.uid]);

  useEffect(() => {
    if (user) localStorage.setItem(storeKey("chats"), JSON.stringify(chats));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chats, user?.uid]);
  useEffect(() => {
    if (user) localStorage.setItem(storeKey("memory"), JSON.stringify(facts));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [facts, user?.uid]);

  const active = useMemo(() => chats.find((c) => c.id === activeId) || null, [chats, activeId]);
  const filtered = chats.filter((c) => c.title.includes(search) || c.messages.some((m) => m.text.includes(search)));

  const messagesRef = useRef<HTMLDivElement>(null);
  // Always follow the newest message: scroll to the bottom whenever the
  // chat changes or a streamed reply grows, so the view never stays
  // stuck at the top while new messages arrive below.
  useEffect(() => {
    const el = messagesRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [active?.messages, sending, view]);

  function newChat() {
    const c: Chat = { id: uid(), title: "محادثة جديدة", messages: [], updatedAt: Date.now() };
    setChats((p) => [c, ...p]);
    setActiveId(c.id);
    setView("chat");
    setDrawer(false);
  }

  function openChat(id: string) {
    setActiveId(id);
    setView("chat");
    setDrawer(false);
  }

  function go(v: "memory" | "settings" | "about") {
    setView(v);
    setDrawer(false);
  }

  async function getToken() {
    // Always use the real Firebase User (its getIdToken method), never
    // a plain copy of it.
    const currentUser = user && typeof user.getIdToken === "function" ? user : auth?.currentUser;
    if (!currentUser) throw new Error("سجّل الدخول من جديد ثم أعد المحاولة");
    return currentUser.getIdToken();
  }

  async function fetchMe() {
    try {
      const token = await getToken();
      const res = await fetch(`${API_URL}/api/me`, { headers: { Authorization: `Bearer ${token}` } });
      if (res.ok) setMe(await res.json());
    } catch { /* plan display is best-effort; chat never depends on it */ }
  }
  // Reset plan state on account change so a previous user's plan can
  // never flash (e.g. the free banner) before /api/me answers.
  useEffect(() => { setMe(null); if (user) void fetchMe(); /* eslint-disable-next-line */ }, [user?.uid]);
  function openPricing(msg = "") { setPricingMsg(msg); setShowRenew(false); setPricingOpen(true); setDrawer(false); void fetchMe(); }
  function handlePlanLimit(data: any): boolean {
    if (data?.code === "plan_limit") { openPricing(data.error || ""); void fetchMe(); return true; }
    return false;
  }
  const isAdmin = !!me?.isAdmin || (user?.email || "").toLowerCase() === ADMIN_EMAIL;
  function planWhatsApp(plan: (typeof PLANS)[number]) {
    const text = `السلام عليكم، أريد تفعيل باقة ${plan.name} في HAYYAN AI بسعر ${plan.price} جنيه.\nالاسم: ${user?.displayName || ""}\nالإيميل: ${user?.email || ""}`;
    return `https://wa.me/249927309195?text=${encodeURIComponent(text)}`;
  }
  async function loadSubs() {
    try {
      const token = await getToken();
      const res = await fetch(`${API_URL}/api/admin/subscriptions`, { headers: { Authorization: `Bearer ${token}` } });
      const data = await res.json().catch(() => ({} as any));
      if (res.ok) setSubs(Array.isArray(data.subscriptions) ? data.subscriptions : []);
    } catch { /* list is best-effort */ }
  }
  async function adminActivate() {
    if (adminBusy) return;
    setAdminBusy(true); setAdminMsg("");
    try {
      const token = await getToken();
      const res = await fetch(`${API_URL}/api/admin/activate`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ email: adminEmail.trim(), months: adminMonths }) });
      const data = await res.json().catch(() => ({} as any));
      if (!res.ok) throw new Error(data.error || "تعذر التفعيل");
      setAdminMsg(`تم تفعيل ${data.email} — من ${fmtDate(data.activatedAt)} إلى ${fmtDate(data.expiresAt)}`);
      setAdminEmail("");
      await loadSubs(); void fetchMe();
    } catch (e: any) { setAdminMsg(e.message || "تعذر التفعيل"); }
    finally { setAdminBusy(false); }
  }
  async function adminDeactivate(email: string) {
    if (!confirm(`إلغاء اشتراك ${email}؟`)) return;
    try {
      const token = await getToken();
      await fetch(`${API_URL}/api/admin/deactivate`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ email }) });
      await loadSubs();
    } catch { /* ignore */ }
  }

  async function handleFile(file: File) {
    const seq = ++attachSeq.current;
    setAttachName(file.name);
    setAttachLoading(true);
    setError("");
    try {
      if (file.type.startsWith("image/")) {
        const b64 = arrayBufferToBase64(await file.arrayBuffer());
        if (seq !== attachSeq.current) return;
        setAttach({ inlineData: { mimeType: file.type, data: b64 } });
        setPendingDoc(null);
        return;
      }
      const lower = file.name.toLowerCase();
      if (lower.endsWith(".pdf") || lower.endsWith(".pptx") || lower.endsWith(".ppt")) {
        // Documents are read on the server (/api/extract) — the client
        // never parses binary files itself, so a PDF/PPTX can never
        // arrive as garbage text.
        if (file.size > 10 * 1024 * 1024) {
          setError("الملف كبير جداً — الحد 10 ميغابايت");
          setAttachName("");
          return;
        }
        try {
          const token = await getToken();
          if (seq !== attachSeq.current) return;
          const b64 = arrayBufferToBase64(await file.arrayBuffer());
          const res = await fetch(`${API_URL}/api/extract`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
            body: JSON.stringify({ name: file.name, mimeType: file.type, data: b64 }),
          });
          const data = await res.json().catch(() => ({} as any));
          if (seq !== attachSeq.current) return;
          if (!res.ok) { handlePlanLimit(data); throw new Error(data.error || "تعذّر قراءة الملف"); }
          if (data.empty) {
            setError("الملف ما فيه نص قابل للقراءة — ممكن يكون صور مسحوبة (سكانر).");
            setAttachName("");
            return;
          }
          setPendingDoc({ name: file.name, text: data.text });
          setAttach(null);
          showToast(data.truncated ? "قرأت الملف — أخذت أول 15 ألف حرف منه" : "تمت قراءة الملف");
        } catch (e: any) {
          if (seq !== attachSeq.current) return;
          setError(e.message || "تعذّر قراءة الملف");
          setAttachName("");
        }
        return;
      }
      try {
        const text = await file.text();
        if (seq !== attachSeq.current) return;
        if (!text.trim()) throw new Error("empty");
        setAttach({ text: `[ملف: ${file.name}]\n${text.slice(0, 20000)}` });
        setPendingDoc(null);
      } catch {
        if (seq !== attachSeq.current) return;
        setError("نوع الملف غير مدعوم — أرفق صورة أو PDF أو PowerPoint");
        setAttachName("");
      }
    } finally {
      if (seq === attachSeq.current) setAttachLoading(false);
    }
  }

  // Remove the pending attachment (also invalidates an in-flight read).
  function clearAttach() {
    attachSeq.current++;
    setAttach(null);
    setAttachName("");
    setPendingDoc(null);
    setAttachLoading(false);
  }

  // ---------- Message tools: copy / share / download ----------
  async function copyText(t: string) {
    try {
      await navigator.clipboard.writeText(t);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = t;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
    }
    showToast("تم النسخ");
  }

  async function shareText(t: string) {
    if (navigator.share) {
      try {
        await navigator.share({ title: "HAYYAN AI", text: t });
        return;
      } catch {
        // The user dismissed the share sheet — fall through to copy.
      }
    }
    await copyText(t);
    showToast("تم النسخ — شاركه من أي مكان");
  }

  function downloadImage(dataUrl: string, name: string) {
    const a = document.createElement("a");
    a.href = dataUrl;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    showToast("تم تحميل الصورة");
  }

  async function shareImage(dataUrl: string) {
    try {
      const blob = await (await fetch(dataUrl)).blob();
      const file = new File([blob], "hayyan-ai.png", { type: blob.type || "image/png" });
      if (navigator.share && navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: "HAYYAN AI" });
        return;
      }
    } catch {
      // Sharing failed or was dismissed — fall back to download.
    }
    downloadImage(dataUrl, "hayyan-ai.png");
  }

  async function copyImage(dataUrl: string) {
    try {
      const blob = await (await fetch(dataUrl)).blob();
      await navigator.clipboard.write([new ClipboardItem({ [blob.type || "image/png"]: blob })]);
      showToast("تم نسخ الصورة");
    } catch {
      showToast("تعذّر نسخ الصورة — حمّلها بدلاً منها");
    }
  }

  // Automatic long-term memory: when the user says something about
  // himself, the server extracts durable facts from his own words and
  // they merge into his memory list (visible and deletable in the
  // memory view, like manually added facts). Fire-and-forget: the
  // chat never waits for it and never breaks if it fails.
  const SELF_SIGNAL_RE = /(أنا|اسمي|عندي|أدرس|ادرس|أعمل|اعمل|أحب|احب|مشروعي|جامعتي|كليتي|مدينتي|أسكن|اسكن|عمري|مهنتي|وظيفتي|هوايتي|أفضل|افضل)/;
  async function extractMemoryFacts(userText: string) {
    try {
      const token = await getToken();
      const res = await fetch(`${API_URL}/api/memory-extract`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ userText }),
      });
      if (!res.ok) return;
      const data = await res.json().catch(() => ({} as any));
      const incoming: string[] = Array.isArray(data.facts) ? data.facts : [];
      if (!incoming.length) return;
      setFacts((prev) => {
        const norm = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();
        const seen = new Set(prev.map(norm));
        const merged = [...prev];
        for (const f of incoming) {
          if (typeof f === "string" && f.trim() && !seen.has(norm(f))) {
            merged.push(f.trim());
            seen.add(norm(f));
          }
        }
        return merged.slice(-40);
      });
    } catch {
      // Best-effort only; chat never depends on memory extraction.
    }
  }

  // Stream a text reply for this history and grow it on screen token
  // by token. Used by send().
  async function streamReply(chat: Chat, history: Msg[]) {
    const token = await getToken();
    // This user's own memory only, sent with every request so the
    // models understand this person — never another user's memory.
    // The developer identity lives in the server's system prompt, so
    // it is NOT repeated here as a fake user message (that confused
    // the smaller models into answering about the prompt itself).
    const memoryText = useMemory && facts.length ? `معلومات عن المستخدم (من الذاكرة):\n${facts.join("\n")}\n` : "";
    // The attached document's text rides along with every request in
    // this chat (not stored inside the messages), so follow-ups like
    // «لخّصه» or «اشرح الجزء الثاني» still work without re-attaching.
    const docText = chat.doc
      ? `[مستند مرفق: ${chat.doc.name}]\n${chat.doc.text}\n\n(نص المستند أعلاه — استخدمه للإجابة عن أسئلة المستخدم عنه.)`
      : "";
    const payloadMessages = [
      ...(memoryText ? [{ role: "user" as const, parts: [{ text: memoryText }] }] : []),
      ...(docText ? [{ role: "user" as const, parts: [{ text: docText }] }] : []),
      ...history.map((m) => ({ role: m.role, parts: m.parts })),
    ];
    // No model choice in the UI: the server picks automatically and
    // falls through to the next model when one fails or is exhausted.
    // STREAMING: the reply appears word by word as it is generated,
    // so the user sees the answer starting in about a second instead
    // of waiting for the whole reply. Retry on a pure network failure
    // (e.g. the server restarting for a deploy): the request never
    // reached the server, so retrying is safe. Overall wait is capped
    // at 90s with a clear message.
    let res: Response | undefined;
    let lastFetchError: any = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 90000);
        try {
          res = await fetch(`${API_URL}/api/chat-stream`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
            body: JSON.stringify({ model: "auto", messages: payloadMessages }),
            signal: controller.signal,
          });
        } finally {
          clearTimeout(timer);
        }
        if (!res.ok) {
          const data = await res.json().catch(() => ({} as any));
          handlePlanLimit(data);
          const err: any = new Error(data.error || "تعذّر الوصول للذكاء الاصطناعي");
          err.noRetry = true;
          throw err;
        }
        lastFetchError = null;
        break;
      } catch (e: any) {
        lastFetchError = e;
        if (e.noRetry) throw e;
        if (e.name === "AbortError") throw new Error("تأخر الرد أكثر من المتوقع، حاول مرة أخرى");
        if (attempt < 2) await new Promise((r) => setTimeout(r, 3000));
      }
    }
    if (!res) throw lastFetchError || new Error("تعذّر الوصول للخادم");
    // Read the SSE stream and grow the reply on screen token by token.
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let replyText = "";
    let started = false;
    let finished = false;
    const appendToken = (t: string) => {
      replyText += t;
      if (!started) {
        started = true;
        const reply: Msg = { role: "assistant", parts: [{ text: replyText }], text: replyText };
        setChats((p) => p.map((c) => (c.id === chat.id ? { ...c, messages: [...history, reply] } : c)));
      } else {
        setChats((p) =>
          p.map((c) =>
            c.id === chat.id
              ? {
                  ...c,
                  messages: c.messages.map((m, i) =>
                    i === c.messages.length - 1 && m.role === "assistant"
                      ? { ...m, parts: [{ text: replyText }], text: replyText }
                      : m,
                  ),
                }
              : c,
          ),
        );
      }
    };
    while (!finished) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const events = buffer.split("\n\n");
      buffer = events.pop() || "";
      for (const ev of events) {
        const line = ev.split("\n").find((l) => l.startsWith("data:"));
        if (!line) continue;
        const payload = JSON.parse(line.slice(5).trim());
        if (payload.error) throw new Error(payload.error);
        if (payload.text) appendToken(payload.text);
        if (payload.done) finished = true;
      }
    }
    if (!started) throw new Error("تعذّر الوصول للذكاء الاصطناعي");
    // The reply is complete: if the user mentioned himself, learn from
    // it in the background (respects the memory toggle).
    const lastUserText = history[history.length - 1]?.text || "";
    if (useMemory && lastUserText.length >= 8 && SELF_SIGNAL_RE.test(lastUserText)) {
      void extractMemoryFacts(lastUserText);
    }
  }

  // Generate an image with Nano Banana (/api/image). With an attached
  // image the same call edits that image instead of starting from
  // scratch.
  async function sendImage(chat: Chat, history: Msg[], text: string, image: Part["inlineData"] | null) {
    const token = await getToken();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 90000);
    try {
      const res = await fetch(`${API_URL}/api/image`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ message: text, image: image || null }),
        signal: controller.signal,
      });
      const data = await res.json().catch(() => ({} as any));
      if (!res.ok) { handlePlanLimit(data); throw new Error(data.error || "تعذّر إنشاء الصورة"); }
      const imgMsg: Msg = {
        role: "assistant",
        parts: [{ text: data.text || "" }],
        text: data.text || "إليك الصورة:",
        image: data.image,
      };
      setChats((p) => p.map((c) => (c.id === chat.id ? { ...c, messages: [...history, imgMsg] } : c)));
    } finally {
      clearTimeout(timer);
    }
  }

  // Re-generate an image message: drop that image and generate a fresh
  // one from the same user prompt (the nearest user message before it).
  // Text replies have no regenerate button — it appears on images only.
  async function regenerateImage(idx: number) {
    if (!active || sending) return;
    if (!navigator.onLine) { setOnline(false); setError("لا يوجد اتصال بالإنترنت — تحقق من الاتصال وحاول مرة أخرى"); return; }
    const msgs = active.messages;
    const imgMsg = msgs[idx];
    if (!imgMsg || imgMsg.role !== "assistant" || !imgMsg.image) return;
    let prompt = "";
    for (let i = idx - 1; i >= 0; i--) {
      if (msgs[i].role === "user") {
        prompt = msgs[i].text || "";
        break;
      }
    }
    if (!prompt) return;
    const history = msgs.slice(0, idx);
    setSending(true);
    setError("");
    try {
      await sendImage(active, history, prompt, null);
    } catch (e: any) {
      setError(e.message || "تعذّر إنشاء الصورة");
    } finally {
      setSending(false);
    }
  }

  async function send(preset?: string) {
    if (attachLoading) return;
    if (!navigator.onLine) { setOnline(false); setError("لا يوجد اتصال بالإنترنت — تحقق من الاتصال وحاول مرة أخرى"); return; }
    const rawText = (preset ?? input).trim();
    if (!rawText && !attach && !pendingDoc) return;
    if (!API_URL) {
      setError("اضبط رابط خادم Render أولاً من الإعدادات (VITE_API_URL)، ثم أعد المحاولة.");
      return;
    }
    if (!user || !auth) return;
    // A document with no question means «explain it»; an image request
    // never consumes a pending document.
    const text = rawText || (pendingDoc ? "اشرح لي هذا المستند" : "");
    const useDoc = !!pendingDoc && !isImageRequest(text);
    setError("");
    setSending(true);
    let chat = active;
    if (!chat) {
      chat = { id: uid(), title: text.slice(0, 40) || "محادثة جديدة", messages: [], updatedAt: Date.now(), doc: useDoc ? pendingDoc! : undefined };
      setChats((p) => [chat!, ...p]);
      setActiveId(chat!.id);
    } else if (useDoc) {
      chat = { ...chat, doc: pendingDoc! };
      setChats((p) => p.map((c) => (c.id === chat!.id ? { ...c, doc: pendingDoc! } : c)));
    }
    const parts: Part[] = [];
    if (attach) parts.push(attach);
    if (text) parts.push({ text });
    // The attached file stays visible on the sent message (ChatGPT-style):
    // a document chip, or a plain-file chip. Images already show as a
    // thumbnail from parts, so they need no chip. A document is only
    // attached to this message when it is actually consumed (useDoc).
    const attachment = useDoc
      ? { kind: "doc" as const, name: pendingDoc!.name }
      : attach && !attach.inlineData
        ? { kind: "file" as const, name: attachName }
        : undefined;
    const userMsg: Msg = { role: "user", parts, text: text || attachName, ...(attachment ? { attachment } : {}) };
    const history = [...chat.messages, userMsg];
    setChats((p) => p.map((c) => (c.id === chat!.id ? { ...c, messages: history, updatedAt: Date.now() } : c)));
    setInput("");
    setAttach(null);
    setAttachName("");
    if (useDoc) setPendingDoc(null);
    try {
      if (isImageRequest(text)) {
        await sendImage(chat, history, text, attach?.inlineData || null);
      } else {
        await streamReply(chat, history);
      }
    } catch (e: any) {
      if (!navigator.onLine) { setOnline(false); setError("لا يوجد اتصال بالإنترنت — تحقق من الاتصال وحاول مرة أخرى"); }
      else setError(e.message || "تعذّر الوصول للذكاء الاصطناعي");
    } finally {
      setSending(false);
      void fetchMe(); // keep the banner/drawer usage counts current
    }
  }

  // Firebase's raw auth errors are English codes ("auth/email-already-in-use")
  // — translate them into plain Arabic so the user never sees them.
  function friendlyAuthError(e: any): string {
    switch (e?.code) {
      case "auth/email-already-in-use":
        return "هذا البريد مسجّل من قبل — سجّل دخولك، أو اضغط «نسيت كلمة السر؟» لو نسيتها.";
      case "auth/invalid-credential":
      case "auth/wrong-password":
        return "البريد أو كلمة السر غير صحيحة.";
      case "auth/user-not-found":
        return "لا يوجد حساب بهذا البريد — أنشئ حساباً جديداً.";
      case "auth/invalid-email":
        return "البريد الإلكتروني غير صحيح.";
      case "auth/weak-password":
        return "كلمة السر ضعيفة — استخدم 6 أحرف على الأقل.";
      case "auth/too-many-requests":
        return "محاولات كثيرة — انتظر قليلاً ثم حاول مجدداً.";
      case "auth/network-request-failed":
        return "مشكلة في الاتصال — تحقق من الإنترنت وحاول مجدداً.";
      default:
        return e?.message || "تعذّر تسجيل الدخول";
    }
  }

  async function googleLogin() {
    setAuthError("");
    setAuthInfo("");
    try {
      if (!auth) throw new Error("أكمل إعدادات Firebase أولاً");
      if ((window as any).Capacitor) {
        // Inside the Android app: native Google sign-in through the
        // Capacitor Firebase plugin. Android's own account picker
        // (Credential Manager) opens INSIDE the app — the user picks
        // one of his Google accounts and is signed in at once, with
        // no browser and no redirect. The Google ID token is then
        // bridged into the web Firebase SDK, so the rest of the app
        // (auth state, backend token) works exactly as on the web.
        const { FirebaseAuthentication } = await import("@capacitor-firebase/authentication");
        const result = await FirebaseAuthentication.signInWithGoogle();
        const idToken = result?.credential?.idToken;
        if (!idToken) throw new Error("تعذّر الحصول على رمز Google — جرّب مرة أخرى");
        await signInWithCredential(auth, GoogleAuthProvider.credential(idToken));
      } else {
        await signInWithPopup(auth, googleProvider);
      }
    } catch (e: any) {
      // Closing the account picker is a choice, not an error.
      if (typeof e?.message === "string" && /cancel/i.test(e.message)) { setAuthError(""); return; }
      setAuthError(friendlyAuthError(e));
    }
  }

  async function emailLogin(signup: boolean) {
    setAuthError("");
    setAuthInfo("");
    try {
      if (!auth) throw new Error("أكمل إعدادات Firebase أولاً");
      if (signup) {
        const cred = await createUserWithEmailAndPassword(auth, email, password);
        if (personName.trim()) await updateProfile(cred.user, { displayName: personName.trim() });
        // New accounts get a confirmation link in their inbox (Arabic,
        // via Firebase — auth.languageCode is set to "ar" in firebase.ts).
        // The in-chat banner below reminds unverified users until they
        // open the link.
        try {
          await sendEmailVerification(cred.user);
          setAuthInfo("أرسلنا رابط تأكيد إلى بريدك — افتح الرابط لتفعيل حسابك.");
        } catch {
          setAuthInfo("تم إنشاء حسابك — تعذّر إرسال رابط التأكيد الآن، يمكنك إعادة إرساله من داخل التطبيق.");
        }
      } else await signInWithEmailAndPassword(auth, email, password);
    } catch (e: any) {
      setAuthError(friendlyAuthError(e));
    }
  }

  // "Forgot password" — sends a reset link to the email in the field.
  async function resetPassword() {
    setAuthError("");
    setAuthInfo("");
    try {
      if (!auth) throw new Error("أكمل إعدادات Firebase أولاً");
      if (!email.trim()) {
        setAuthError("اكتب بريدك الإلكتروني أولاً في الحقل أعلاه، ثم اضغط «نسيت كلمة السر؟».");
        return;
      }
      await sendPasswordResetEmail(auth, email.trim());
      setAuthInfo("أرسلنا رابط إعادة تعيين كلمة السر إلى بريدك — افتح الرابط واختر كلمة سر جديدة.");
    } catch (e: any) {
      setAuthError(friendlyAuthError(e));
    }
  }

  // In-chat verification banner (password accounts only — Google users
  // are verified by definition, so emailVerified is already true).
  async function resendVerification() {
    if (!auth || !user || verifyBusy) return;
    setVerifyBusy(true);
    setVerifyMsg("");
    try {
      await sendEmailVerification(user);
      setVerifyMsg("أرسلنا رابط التأكيد مجدداً — افتحه من بريدك.");
    } catch (e: any) {
      setVerifyMsg(friendlyAuthError(e));
    } finally {
      setVerifyBusy(false);
    }
  }

  async function checkVerified() {
    if (!user) return;
    await user.reload();
    // user.reload() mutates the User object in place, so bump a tick to
    // force a re-render that re-reads user.emailVerified.
    setAuthTick((t) => t + 1);
  }

  async function saveName() {
    if (!user || !personName.trim()) return;
    try {
      await updateProfile(user, { displayName: personName.trim() });
      // Never replace the Firebase User with a plain copy: spreading it
      // drops its methods (getIdToken, reload...), which breaks sending.
      // Reload the real user object instead.
      await user.reload();
      if (auth?.currentUser) setUser(auth.currentUser);
      setPersonName("");
    } catch (e: any) {
      setError(e.message || "تعذّر حفظ الاسم");
    }
  }

  function deleteAllChats() {
    if (confirm("حذف كل الدردشات؟ لا يمكن التراجع عن هذا.")) {
      setChats([]);
      setActiveId(null);
    }
  }

  function deleteMemory() {
    if (confirm("حذف كل الذاكرة؟ لا يمكن التراجع عن هذا.")) setFacts([]);
  }

  const offlineBanner = !online ? (
    <div className="offline-banner" role="alert">
      <img src="/hayyan-ai-chat-icon.png" className="offline-img" alt="" aria-hidden="true" />
      <div className="offline-text">
        <strong>لا يوجد اتصال بالإنترنت</strong>
        <span>محادثاتك محفوظة هنا، والردود تحتاج اتصالاً</span>
      </div>
      <button className="offline-retry" onClick={() => { setOnline(navigator.onLine); if (navigator.onLine) { setError(""); void fetchMe(); } }}>حاول مرة أخرى</button>
    </div>
  ) : null;

  // ---------- LOGIN SCREEN FIRST ----------
  if (authLoading) return <div className="app"><div className="login-wrap"><div className="login"><img src="/hayyan-ai-login.png" className="login-logo login-logo-loading" alt="HAYYAN AI" /><h1>HAYYAN AI</h1><div className="gold-line" /><p className="loading-text">جارٍ التحميل…</p></div></div></div>;
  if (!user) {
    return (
      <div className="app">
        {offlineBanner}
        <div className="login-wrap">
          <div className="login">
            <img src="/hayyan-ai-login.png" className="login-logo" alt="HAYYAN AI" />
            <h1>HAYYAN AI</h1>
            <div className="gold-line" />
            <p className="subtitle">تطبيق شات ذكاء اصطناعي خاص</p>
            <p className="hint">{authMode === "login" ? "سجّل الدخول أولاً للمتابعة" : "أنشئ حسابك أولاً للمتابعة"}</p>
            {!firebaseConfigured && (
              <p className="error">لم تُضبط إعدادات Firebase بعد — أكملها من Firebase Console ثم أعد التحميل.</p>
            )}
            <button className="btn-google" onClick={googleLogin}>
              <svg width="20" height="20" viewBox="0 0 48 48" aria-hidden="true">
                <path fill="#FFC107" d="M43.611 20.083H42V20H24v8h11.303C33.654 32.657 29.223 36 24 36c-6.627 0-12-5.373-12-12s5.373-12 12-12c3.059 0 5.842 1.154 7.961 3.039l5.657-5.657C34.046 6.053 29.268 4 24 4 12.955 4 4 12.955 4 24s8.955 20 20 20 20-8.955 20-20c0-1.341-.138-2.65-.389-3.917z" />
                <path fill="#FF3D00" d="M6.306 14.691l6.571 4.819C14.655 15.108 18.961 12 24 12c3.059 0 5.842 1.154 7.961 3.039l5.657-5.657C34.046 6.053 29.268 4 24 4 16.318 4 9.656 8.337 6.306 14.691z" />
                <path fill="#4CAF50" d="M24 44c5.166 0 9.86-1.977 13.409-5.192l-6.19-5.238C29.211 35.091 26.715 36 24 36c-5.202 0-9.619-3.317-11.283-7.946l-6.522 5.025C9.505 39.556 16.227 44 24 44z" />
                <path fill="#1976D2" d="M43.611 20.083H42V20H24v8h11.303c-.792 2.237-2.231 4.166-4.087 5.571.001-.001.002-.001.003-.002l6.19 5.238C36.971 39.205 44 34 44 24c0-1.341-.138-2.65-.389-3.917z" />
              </svg>
              تسجيل الدخول بحساب Google
            </button>
            <div className="divider">أو</div>
            {/* Login / signup switch: the two modes show different
               fields and a different main button, so the user always
               knows which one they are doing. Switching clears any
               stale error/info from the other mode. */}
            <div className="auth-tabs" role="tablist">
              <button type="button" role="tab" aria-selected={authMode === "login"} className={`auth-tab${authMode === "login" ? " active" : ""}`} onClick={() => { setAuthMode("login"); setAuthError(""); setAuthInfo(""); }}>تسجيل الدخول</button>
              <button type="button" role="tab" aria-selected={authMode === "signup"} className={`auth-tab${authMode === "signup" ? " active" : ""}`} onClick={() => { setAuthMode("signup"); setAuthError(""); setAuthInfo(""); }}>إنشاء حساب جديد</button>
            </div>
            {authMode === "signup" && (
              <input type="text" placeholder="اسمك (يظهر فوق بدل الإيميل)" value={personName} onChange={(e) => setPersonName(e.target.value)} />
            )}
            <input type="email" placeholder="البريد الإلكتروني" value={email} onChange={(e) => setEmail(e.target.value)} />
            <input type="password" placeholder="كلمة المرور" value={password} onChange={(e) => setPassword(e.target.value)} />
            {authMode === "login" ? (
              <>
                <button className="btn" style={{ width: "100%", marginTop: 4 }} onClick={() => emailLogin(false)}>دخول</button>
                <button className="btn-ghost" style={{ width: "100%", marginTop: 8 }} onClick={resetPassword}>نسيت كلمة السر؟</button>
              </>
            ) : (
              <button className="btn" style={{ width: "100%", marginTop: 4 }} onClick={() => emailLogin(true)}>إنشاء الحساب</button>
            )}
            {authError && <p className="error">{authError}</p>}
            {authInfo && <p className="info">{authInfo}</p>}
            <p className="developer">المطوّر: حيان محمد — <a href={DEVELOPER.whatsappUrl}>واتساب</a></p>
          </div>
        </div>
      </div>
    );
  }

  // ---------- CHAT (only after login) ----------
  return (
    <div className="app">
      <header className={`header ${me && me.plan === "free" && !isAdmin ? "has-pill" : ""}`}>
        <div className="header-start">
          <button className="hamburger" onClick={() => setDrawer(true)} aria-label="القائمة">☰</button>
          {/* Small upgrade pill beside the hamburger, free users only.
              Rendered only after /api/me confirms the free plan, so
              Pro and admin accounts never see it flash. */}
          {me && me.plan === "free" && !isAdmin && (
            <button className="upgrade-pill" onClick={() => openPricing()}>الترقية إلى PRO</button>
          )}
        </div>
        <strong className="brand">HAYYAN AI</strong>
        <button className="header-new" onClick={newChat} aria-label="دردشة جديدة">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>
          دردشة جديدة
        </button>
      </header>
      {offlineBanner}

      {drawer && <div className="backdrop" onClick={() => setDrawer(false)} />}
      <aside className={`drawer ${drawer ? "open" : ""}`}>
        <div className="drawer-top">
          <strong>HAYYAN AI</strong>
          <button className="btn-ghost" onClick={() => setDrawer(false)}>✕</button>
        </div>
        <button className="btn drawer-new" onClick={newChat}>+ محادثة جديدة</button>
        <div className="plan-card">
          <div className="plan-card-top">
            <span className={`plan-badge ${me?.plan === "pro" ? "pro" : ""}`}>{me?.plan === "pro" ? "Pro" : "المجاني"}</span>
            {me?.plan === "pro" && me.expiresAt && <span className="plan-expiry">ينتهي {fmtDate(me.expiresAt)}</span>}
          </div>
          {me && me.plan === "free" && me.billingConfigured && (
            <p className="plan-usage">رسائل اليوم: {me.usage.chat}/{me.limits.chat} — ملفات: {me.usage.files}/{me.limits.files} — صور: {me.usage.images}/{me.limits.images}</p>
          )}
          <button className="btn plan-upgrade" onClick={() => openPricing()}>{me?.plan === "pro" ? "اشتراكي الحالي" : "الترقية إلى Pro"}</button>
          {isAdmin && <button className="btn-ghost plan-admin-btn" onClick={() => { setAdminOpen(true); setDrawer(false); void loadSubs(); void fetchMe(); }}>لوحة تفعيل الاشتراكات</button>}
        </div>
        <input className="drawer-search" placeholder="بحث في الدردشات…" value={search} onChange={(e) => setSearch(e.target.value)} />
        <div className="drawer-section">الدردشات</div>
        <div className="drawer-list">
          {filtered.length === 0 && <p className="drawer-empty">لا توجد محادثات بعد.</p>}
          {filtered.map((c) => (
            <div key={c.id} className={`drawer-item ${c.id === activeId ? "active" : ""}`} onClick={() => openChat(c.id)}>
              <span className="drawer-item-title">{c.title}</span>
              <span className="drawer-item-actions">
                <button className="drawer-action-btn" aria-label="تعديل الاسم" onClick={(e) => { e.stopPropagation(); const t = prompt("اسم جديد", c.title); if (t) setChats((p) => p.map((x) => (x.id === c.id ? { ...x, title: t } : x))); }}>
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M17 3a2.83 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z" /></svg>
                </button>
                <button className="drawer-action-btn danger" aria-label="حذف المحادثة" onClick={(e) => { e.stopPropagation(); setChats((p) => p.filter((x) => x.id !== c.id)); }}>
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6" /><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" /><line x1="10" y1="11" x2="10" y2="17" /><line x1="14" y1="11" x2="14" y2="17" /></svg>
                </button>
              </span>
            </div>
          ))}
        </div>
        <div className="drawer-section">أدوات</div>
        <button className="drawer-link" onClick={() => go("memory")}>الذاكرة</button>
        <button className="drawer-link" onClick={() => go("settings")}>الإعدادات</button>
        <button className="drawer-link" onClick={() => go("about")}>عن التطبيق</button>
        <div className="drawer-footer">
          <span>{user.displayName || "مستخدم"}</span>
          <button className="btn-ghost" onClick={() => auth && signOut(auth)}>تسجيل الخروج</button>
        </div>
      </aside>

      {!user.displayName && (
        <div className="name-prompt">
          <span>ما اسمك؟</span>
          <input value={personName} onChange={(e) => setPersonName(e.target.value)} placeholder="اكتب اسمك هنا…" />
          <button className="btn" onClick={saveName}>حفظ الاسم</button>
        </div>
      )}

      {view === "chat" && (
        <main className="chat-main">
          {user && !user.emailVerified && (
            <div className="verify-banner">
              <span>بريدك غير مؤكّد — أرسلنا لك رابط تأكيد، افتحه من بريدك لتفعيل حسابك.</span>
              <span className="verify-actions">
                <button className="btn-ghost" onClick={resendVerification} disabled={verifyBusy}>إعادة إرسال الرابط</button>
                <button className="btn-ghost" onClick={checkVerified}>تحقّقت — حدّث</button>
              </span>
              {verifyMsg && <span className="verify-msg">{verifyMsg}</span>}
            </div>
          )}
          <div className="messages" ref={messagesRef}>
            {/* The greeting shows whenever there is nothing to read yet —
               not only when no chat exists. A brand-new chat (created by
               "دردشة جديدة") has zero messages, so without this the
               screen was blank white until the first message arrived. */}
            {(!active || active.messages.length === 0) && (
              <div className="empty-chat">
                <div className="empty-mark-blink">
                  <img src="/hayyan-ai-chat-icon.png" className="empty-mark-img" alt="HAYYAN AI" />
                  <img src="/hayyan-ai-chat-icon-wink.png?v=2" className="empty-mark-img empty-mark-wink" alt="" aria-hidden="true" />
                </div>
                <h2>أهلاً {user.displayName || "بك"}، كيف أقدر أساعدك؟</h2>
                <p>اسأل عن أي شيء — أو أرفق PDF أو PowerPoint لأشرحه لك، أو اطلب مني أرسم صورة.</p>
                <div className="suggestions">
                  <button onClick={() => send("اشرح لي موضوعاً صعباً بطريقة بسيطة")}>اشرح لي موضوعاً صعباً</button>
                  <button onClick={() => send("ساعدني أكتب رسالة احترافية")}>اكتب لي رسالة</button>
                  <button onClick={() => send("ساعدني أراجع دروسي وأفهمها")}>ساعدني في الدراسة</button>
                  <button onClick={() => send("ترجم لي هذا النص للإنجليزية")}>ترجم نصاً</button>
                  <button onClick={() => send("ارسم لي صورة مدينة مستقبلية")}>ارسم لي صورة</button>
                  <button onClick={() => send("اكتب لي قصة قصيرة")}>اكتب لي قصة قصيرة</button>
                </div>
              </div>
            )}
            {active?.messages.map((m, i) =>
              m.role === "assistant" ? (
                <div key={i} className="msg-row assistant">
                  <img src="/hayyan-ai-chat-icon.png" className="avatar avatar-img" alt="HAYYAN AI" />
                  <div className="msg-col">
                    <div className="assistant-card">
                    {m.image ? (
                      <div className="msg-image-wrap">
                        <img className="msg-img generated" src={m.image} alt="صورة مولّدة" />
                        {m.text && m.text !== "إليك الصورة:" && (
                          <div className="msg assistant" dangerouslySetInnerHTML={{ __html: renderMarkdown(m.text) }} />
                        )}
                      </div>
                    ) : (
                      <div className="msg assistant" dangerouslySetInnerHTML={{ __html: renderMarkdown(m.text) }} />
                    )}
                    <div className="msg-actions">
                      {m.image ? (
                        <>
                          <button className="action-btn" onClick={() => downloadImage(m.image!, "hayyan-ai.png")}>تحميل</button>
                          <button className="action-btn" onClick={() => shareImage(m.image!)}>مشاركة</button>
                          <button className="action-btn" onClick={() => copyImage(m.image!)}>نسخ الصورة</button>
                          {i === active.messages.length - 1 && (
                            <button className="action-btn" onClick={() => regenerateImage(i)} disabled={sending}>إعادة توليد</button>
                          )}
                        </>
                      ) : (
                        <>
                          <button className="action-btn" onClick={() => copyText(m.text)}>نسخ</button>
                          <button className="action-btn" onClick={() => shareText(m.text)}>مشاركة</button>
                        </>
                      )}
                    </div>
                    </div>
                  </div>
                </div>
              ) : (
                <div key={i} className="msg-row user">
                  <div className="msg-user-wrap">
                    {m.parts.filter((p) => p.inlineData).map((p, j) => (
                      <img key={j} className="msg-img" src={`data:${p.inlineData!.mimeType};base64,${p.inlineData!.data}`} alt="صورة مرفقة" />
                    ))}
                    {m.attachment && (
                      <div className="msg-file-chip">
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><path d="M14 2v6h6" /></svg>
                        <span>{m.attachment.name}</span>
                      </div>
                    )}
                    {m.text && <div className="msg user">{m.text}</div>}
                  </div>
                </div>
              ),
            )}
            {sending && active?.messages[active.messages.length - 1]?.role !== "assistant" && (
              <div className="msg-row assistant">
                <img src="/hayyan-ai-chat-icon.png" className="avatar avatar-img" alt="HAYYAN AI" />
                <div className="msg assistant thinking"><span className="dot" /><span className="dot" /><span className="dot" /></div>
              </div>
            )}
            {error && <p className="error">{error}</p>}
          </div>
          <div className="composer-wrap">
            <div className="composer">
              {(attachName || attachLoading) && (
                <div className="attach-preview">
                  {attach?.inlineData ? (
                    <img className="attach-thumb" src={`data:${attach.inlineData.mimeType};base64,${attach.inlineData.data}`} alt="" />
                  ) : (
                    <span className="attach-file-icon" aria-hidden="true">
                      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><path d="M14 2v6h6" /></svg>
                    </span>
                  )}
                  <div className="attach-meta">
                    <span className="attach-name">{attachName || "ملف…"}</span>
                    <span className="attach-status">{attachLoading ? "جارٍ التحميل…" : pendingDoc ? "جاهز — سيشرحه لك عند الإرسال" : "جاهز للإرسال"}</span>
                  </div>
                  {attachLoading ? (
                    <span className="attach-spinner" aria-label="جارٍ التحميل" />
                  ) : (
                    <button className="attach-remove" onClick={clearAttach} aria-label="إزالة المرفق">×</button>
                  )}
                </div>
              )}
              <div className="composer-row">
                <input ref={fileRef} type="file" hidden accept=".pdf,.pptx,.ppt,image/*" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) handleFile(f); }} />
                <button className="icon-btn" onClick={() => fileRef.current?.click()} aria-label="إرفاق ملف">
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" /></svg>
                </button>
                <textarea value={input} onChange={(e) => { setInput(e.target.value); e.target.style.height = "auto"; e.target.style.height = Math.min(e.target.scrollHeight, 140) + "px"; }} placeholder="اكتب رسالتك…" rows={1}
                  onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); } }} />
                <button className={`send-btn ${(input.trim() || attach || pendingDoc) && !attachLoading ? "ready" : "idle"}`} onClick={() => send()} disabled={sending || attachLoading} aria-label="إرسال">
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="M12 19V5" /><path d="M5 12l7-7 7 7" /></svg>
                </button>
              </div>
            </div>
          </div>
        </main>
      )}

      {pricingOpen && (
        <div className="modal-backdrop" onClick={() => setPricingOpen(false)}>
          <div className="modal pricing-modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-top"><strong>{me?.plan === "pro" ? "اشتراكك الحالي" : "باقات HAYYAN AI"}</strong><button className="btn-ghost" onClick={() => setPricingOpen(false)}>✕</button></div>
            {pricingMsg && <p className="pricing-msg">{pricingMsg}</p>}
            {me?.plan === "pro" && (
              <div className="sub-card">
                <div className="sub-card-head">
                  <div>
                    <p className="sub-card-kicker">اشتراكك الحالي</p>
                    <h3>{me.isAdmin ? "حساب المسؤول — Pro" : durationLabel(me.months) ? `Pro — ${durationLabel(me.months)}` : "Pro"}</h3>
                  </div>
                  <span className="sub-pro-badge">PRO</span>
                </div>
                {!me.isAdmin && me.expiresAt && (
                  <>
                    <div className="sub-rows">
                      {me.activatedAt && <div className="sub-row-line"><span>تاريخ التفعيل</span><strong>{fmtDate(me.activatedAt)}</strong></div>}
                      <div className="sub-row-line"><span>تاريخ الانتهاء</span><strong>{fmtDate(me.expiresAt)}</strong></div>
                      <div className="sub-row-line"><span>المتبقي</span><strong className="sub-remaining">{daysLabel(remainingDays(me.expiresAt) ?? 0)}</strong></div>
                    </div>
                    {elapsedPct(me.activatedAt, me.expiresAt) !== null && (
                      <div className="sub-progress" aria-hidden="true"><div className="sub-progress-fill" style={{ width: `${elapsedPct(me.activatedAt, me.expiresAt)}%` }} /></div>
                    )}
                  </>
                )}
                <ul className="sub-features">{PRO_FEATURES.map((f) => <li key={f}>{f}</li>)}</ul>
              </div>
            )}
            {me?.plan === "pro" && !me.isAdmin && (
              <button className="btn-ghost sub-renew-btn" onClick={() => setShowRenew((v) => !v)}>{showRenew ? "إخفاء باقات التجديد" : "تجديد أو تمديد الاشتراك"}</button>
            )}
            {(me?.plan !== "pro" || showRenew) && (
            <div className="pricing-grid">
              {(me?.plan === "pro" ? PLANS.filter((plan) => plan.months > 0) : PLANS).map((plan) => {
                const isCurrent = plan.months === 0 ? me?.plan !== "pro" : false;
                return (
                  <div key={plan.id} className={`pricing-card ${plan.months ? "paid" : ""} ${plan.id === "pro12" ? "best" : ""}`}>
                    {plan.badge && <span className="pricing-badge">{plan.badge}</span>}
                    <h3>{plan.name}</h3>
                    <p className="pricing-price">{plan.price} <span>{plan.unit}</span></p>
                    <ul>{plan.features.map((f) => <li key={f}>{f}</li>)}</ul>
                    {plan.months === 0 ? (
                      <button className="btn-ghost pricing-btn" disabled>{isCurrent ? "باقتك الحالية" : "الخطة المجانية"}</button>
                    ) : (
                      <a className="btn pricing-btn" href={planWhatsApp(plan)} target="_blank" rel="noopener noreferrer">فعّل عبر واتساب</a>
                    )}
                  </div>
                );
              })}
            </div>
            )}
            {(me?.plan !== "pro" || showRenew) && (
              <p className="pricing-note">{me?.plan === "pro"
                ? "التجديد يمتد من تاريخ انتهاء اشتراكك الحالي، فلا تخسر أي يوم مدفوع. الدفع والتفعيل عبر واتساب: اختر الباقة وستصلنا رسالة جاهزة باسمك وإيميلك."
                : "الدفع والتفعيل عبر واتساب: اختر الباقة وستصلنا رسالة جاهزة باسمك وإيميلك، ونفعّل حسابك بعد الدفع. مدة الاشتراك تبدأ من يوم التفعيل."}</p>
            )}
          </div>
        </div>
      )}

      {adminOpen && isAdmin && (
        <div className="modal-backdrop" onClick={() => setAdminOpen(false)}>
          <div className="modal admin-modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-top"><strong>لوحة تفعيل الاشتراكات</strong><button className="btn-ghost" onClick={() => setAdminOpen(false)}>✕</button></div>
            {me && !me.billingConfigured && <p className="pricing-msg">خطوة إعداد واحدة متبقية: أضف FIREBASE_SERVICE_ACCOUNT_JSON في إعدادات Render، وبعدها تعمل اللوحة ويبدأ تطبيق الحدود تلقائياً. حتى ذلك الحين التطبيق يعمل للجميع بدون حدود.</p>}
            <label className="admin-label">بريد العميل</label>
            <input className="admin-input" type="email" dir="ltr" placeholder="customer@email.com" value={adminEmail} onChange={(e) => setAdminEmail(e.target.value)} />
            <label className="admin-label">المدة</label>
            <select className="admin-input" value={adminMonths} onChange={(e) => setAdminMonths(Number(e.target.value))}>
              <option value={1}>شهر — 10,000 جنيه</option>
              <option value={3}>3 شهور — 20,000 جنيه</option>
              <option value={12}>سنة — 60,000 جنيه</option>
            </select>
            <button className="btn pricing-btn" onClick={adminActivate} disabled={adminBusy || !adminEmail.trim()}>{adminBusy ? "جارٍ التفعيل…" : "تفعيل الاشتراك"}</button>
            {adminMsg && <p className="admin-msg">{adminMsg}</p>}
            <p className="settings-group-title">الاشتراكات ({subs.length})</p>
            {subs.length === 0 && <p className="settings-note">لا توجد اشتراكات بعد.</p>}
            {subs.map((sub) => (
              <div key={sub.email} className="sub-row">
                <div>
                  <p className="sub-email" dir="ltr">{sub.email}</p>
                  <p className="sub-meta">{sub.active ? "Pro فعّال" : "منتهي"} — من {fmtDate(sub.activatedAt)} إلى {fmtDate(sub.expiresAt)}</p>
                </div>
                {sub.active && <button className="btn-danger" onClick={() => adminDeactivate(sub.email)}>إلغاء</button>}
              </div>
            ))}
          </div>
        </div>
      )}

      {toast && <div className="toast">{toast}</div>}

      {view === "memory" && (
        <main className="panel">
          <div className="panel-inner">
            <p className="settings-group-title">الذاكرة</p>
            <div className="settings-group">
              <div className="settings-row">
                <span className="label">استخدام الذاكرة في الردود</span>
                <input type="checkbox" checked={useMemory} onChange={(e) => setUseMemory(e.target.checked)} />
              </div>
            </div>
            <p className="settings-note">الذاكرة حقائق عنك أنت وحدك يتذكرها التطبيق ويستخدمها في الردود. كل شخص له ذاكرته الخاصة، ولا يرى أحد ذاكرة غيره.</p>
            <p className="settings-group-title">إضافة حقيقة جديدة</p>
            <div className="settings-group">
              <div className="settings-row">
                <input type="text" value={newFact} onChange={(e) => setNewFact(e.target.value)} placeholder="مثال: أحب القهوة العربية…" />
                <button className="btn" onClick={() => { if (newFact.trim()) { setFacts((f) => [...f, newFact.trim()]); setNewFact(""); } }}>إضافة</button>
              </div>
            </div>
            {facts.length > 0 && (
              <>
                <p className="settings-group-title">ما يتذكره عنك ({facts.length})</p>
                <div className="settings-group">
                  {facts.map((f, i) => (
                    <div key={i} className="settings-row">
                      <span className="label">{f}</span>
                      <button className="btn-ghost" onClick={() => setFacts((p) => p.filter((_, j) => j !== i))}>حذف</button>
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>
        </main>
      )}

      {view === "settings" && (
        <main className="panel">
          <div className="panel-inner">
            <p className="settings-group-title">الملف الشخصي</p>
            <div className="settings-group">
              <div className="settings-row">
                <span className="label">الاسم الظاهر</span>
                <span className="value">{user.displayName || "لم يُضبط بعد"}</span>
              </div>
              <div className="settings-row">
                <input type="text" value={personName} onChange={(e) => setPersonName(e.target.value)} placeholder="اكتب اسماً جديداً…" />
                <button className="btn" onClick={saveName}>حفظ</button>
              </div>
              <div className="settings-row">
                <span className="label">البريد الإلكتروني</span>
                <span className="value">{user.email || "—"}</span>
              </div>
            </div>
            <p className="settings-group-title">المحادثة</p>
            <div className="settings-group">
              <div className="settings-row">
                <span className="label">استخدام الذاكرة في الردود</span>
                <input type="checkbox" checked={useMemory} onChange={(e) => setUseMemory(e.target.checked)} />
              </div>
              <div className="settings-row">
                <span className="label">الرد الذكي</span>
                <span className="value">تلقائي</span>
              </div>
            </div>
            <p className="settings-note">الرد الذكي تلقائي: التطبيق يختار أفضل إجابة متاحة وينتقل للبديل عند الحاجة، من غير ما تختار أي شيء.</p>
            <p className="settings-group-title">البيانات</p>
            <div className="settings-group">
              <div className="settings-row">
                <span className="label">عدد الدردشات</span>
                <span className="value">{chats.length}</span>
              </div>
              <div className="settings-row">
                <span className="label">حذف كل الدردشات</span>
                <button className="btn-danger" onClick={deleteAllChats}>حذف الكل</button>
              </div>
              <div className="settings-row">
                <span className="label">حذف الذاكرة</span>
                <button className="btn-danger" onClick={deleteMemory}>حذف</button>
              </div>
            </div>
            <p className="settings-group-title">الحساب</p>
            <div className="settings-group">
              <div className="settings-row">
                <span className="label">تسجيل الخروج</span>
                <button className="btn-ghost" onClick={() => auth && signOut(auth)}>خروج</button>
              </div>
            </div>
          </div>
        </main>
      )}

      {view === "about" && (
        <main className="panel">
          <div className="panel-inner">
            <div className="about-hero">
              <h2>HAYYAN AI</h2>
              <div className="gold-line" />
              <p>مساعدك الذكي الخاص — يفهمك، ويتذكرك، ويرد عليك.</p>
            </div>
            <div className="card">
              <h3>ما هو HAYYAN AI؟</h3>
              <p>تطبيق دردشة ذكاء اصطناعي خاص بك، تسأله أي شيء في أي وقت: شرح، كتابة، ترجمة، أفكار، أو نقاش مفتوح. يرد عليك بلغة واضحة، ويتذكر ما أخبرته عنه ليكون رده أقرب إليك في كل مرة.</p>
            </div>
            <div className="card">
              <h3>المميزات</h3>
              <ul className="feature-list">
                <li><b>ذاكرة شخصية</b> — يتذكر ما تخبره به عنك، ويستخدمه في الردود.</li>
                <li><b>رد ذكي تلقائي</b> — يختار أفضل إجابة متاحة من غير ما تختار أي شيء.</li>
                <li><b>خصوصية كاملة</b> — كل شخص له دردشاته وذاكرته الخاصة، ولا يرى أحد بيانات غيره.</li>
                <li><b>صور وملفات</b> — أرسل صورة أو ملفاً وناقشه معه.</li>
                <li><b>فهم المستندات</b> — أرفق PDF أو PowerPoint فيشرحه لك ويلخّصه ويجيب عن أسئلتك عنه.</li>
                <li><b>توليد الصور</b> — اطلب صورة بوصفك وينشئها لك مجاناً.</li>
                <li><b>أدوات الرسائل</b> — انسخ أي رد أو شاركه، وأعد توليد الصور بضغطة واحدة.</li>
                <li><b>سجل دردشات</b> — محادثاتك محفوظة، تبحث فيها وترجع إليها متى شئت.</li>
              </ul>
            </div>
            <div className="card">
              <h3>المطوّر</h3>
              <p>{DEVELOPER.name} (Hayyan Mohamed)</p>
              <p>واتساب: <a href={DEVELOPER.whatsappUrl}>{DEVELOPER.whatsapp}</a></p>
              <p>الموقع الشخصي: <a href={DEVELOPER.site}>{DEVELOPER.site}</a></p>
              <p>{DEVELOPER.academyName}: <a href={DEVELOPER.academy}>{DEVELOPER.academy}</a></p>
            </div>
            <div className="card">
              <h3>الإصدار</h3>
              <p>HAYYAN AI — الإصدار 1.0</p>
              <p>محادثاتك وذاكرتك خاصة بك وحدك، ولا تُشارك مع أي شخص آخر.</p>
            </div>
          </div>
        </main>
      )}
    </div>
  );
}
