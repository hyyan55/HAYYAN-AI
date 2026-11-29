import { useEffect, useMemo, useRef, useState } from "react";
import {
  createUserWithEmailAndPassword,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut,
  updateProfile,
  type User,
} from "firebase/auth";
import { auth, firebaseConfigured, googleProvider } from "./firebase";
import { API_URL, DEVELOPER } from "./config";

type Part = { text?: string; inlineData?: { mimeType: string; data: string } };
type Msg = { role: "user" | "assistant"; parts: Part[]; text: string };
type Chat = { id: string; title: string; messages: Msg[]; updatedAt: number };

const DEVELOPER_PROMPT =
  "أنت HAYYAN AI. المطوّر هو حيان محمد (Hayyan Mohamed). واتساب: https://wa.me/249927309195 — الموقع: https://hayyanmohammed.onrender.com — الأكاديمية: https://boslaacademy.com. إذا سُئلت من المطوّر، أجب: حيان محمد مع هذه الروابط.";

function uid() {
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}

export default function App() {
  // ---------- Auth gate: login FIRST, no chat before sign-in ----------
  const [user, setUser] = useState<User | null>(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [personName, setPersonName] = useState("");
  const [authError, setAuthError] = useState("");

  useEffect(() => {
    if (!auth) {
      setAuthLoading(false);
      return;
    }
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
  const fileRef = useRef<HTMLInputElement>(null);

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

  async function handleFile(file: File) {
    setAttachName(file.name);
    if (file.type.startsWith("image/")) {
      const data = await file.arrayBuffer();
      const b64 = btoa(String.fromCharCode(...new Uint8Array(data)));
      setAttach({ inlineData: { mimeType: file.type, data: b64 } });
    } else {
      const text = await file.text();
      setAttach({ text: `[ملف: ${file.name}]\n${text.slice(0, 20000)}` });
    }
  }

  async function send() {
    if (!input.trim() && !attach) return;
    if (!API_URL) {
      setError("اضبط رابط خادم Render أولاً من الإعدادات (VITE_API_URL)، ثم أعد المحاولة.");
      return;
    }
    if (!user || !auth) return;
    setError("");
    setSending(true);
    let chat = active;
    if (!chat) {
      chat = { id: uid(), title: input.slice(0, 40) || "محادثة جديدة", messages: [], updatedAt: Date.now() };
      setChats((p) => [chat!, ...p]);
      setActiveId(chat!.id);
    }
    const parts: Part[] = [];
    if (attach) parts.push(attach);
    if (input.trim()) parts.push({ text: input.trim() });
    const userMsg: Msg = { role: "user", parts, text: input.trim() || attachName };
    const history = [...chat.messages, userMsg];
    setChats((p) => p.map((c) => (c.id === chat!.id ? { ...c, messages: history, updatedAt: Date.now() } : c)));
    setInput("");
    setAttach(null);
    setAttachName("");
    try {
      const token = await user.getIdToken();
      // This user's own memory only, sent with every request so the
      // models understand this person — never another user's memory.
      const memoryText = useMemory && facts.length ? `معلومات عن المستخدم (من الذاكرة):\n${facts.join("\n")}\n` : "";
      const payloadMessages = [
        { role: "user", parts: [{ text: DEVELOPER_PROMPT + "\n" + memoryText }] },
        ...history.map((m) => ({ role: m.role, parts: m.parts })),
      ];
      // No model choice in the UI: the server picks automatically and
      // falls through to the next model when one fails or is exhausted.
      const res = await fetch(`${API_URL}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ model: "auto", messages: payloadMessages }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "تعذّر الوصول للذكاء الاصطناعي");
      const reply: Msg = { role: "assistant", parts: [{ text: data.text }], text: data.text };
      setChats((p) => p.map((c) => (c.id === chat!.id ? { ...c, messages: [...history, reply] } : c)));
      if (useMemory && history.length === 2 && input.trim().length > 10) {
        setFacts((f) => (f.length < 20 ? f : f));
      }
    } catch (e: any) {
      setError(e.message || "تعذّر الوصول للذكاء الاصطناعي");
    } finally {
      setSending(false);
    }
  }

  async function googleLogin() {
    setAuthError("");
    try {
      if (!auth) throw new Error("أكمل إعدادات Firebase أولاً");
      await signInWithPopup(auth, googleProvider);
    } catch (e: any) {
      setAuthError(e.message || "تعذّر تسجيل الدخول بـ Google");
    }
  }

  async function emailLogin(signup: boolean) {
    setAuthError("");
    try {
      if (!auth) throw new Error("أكمل إعدادات Firebase أولاً");
      if (signup) {
        const cred = await createUserWithEmailAndPassword(auth, email, password);
        if (personName.trim()) await updateProfile(cred.user, { displayName: personName.trim() });
      } else await signInWithEmailAndPassword(auth, email, password);
    } catch (e: any) {
      setAuthError(e.message || "تعذّر تسجيل الدخول");
    }
  }

  async function saveName() {
    if (!user || !personName.trim()) return;
    try {
      await updateProfile(user, { displayName: personName.trim() });
      setUser({ ...user, displayName: personName.trim() } as User);
      setPersonName("");
    } catch (e: any) {
      setError(e.message || "تعذّر حفظ الاسم");
    }
  }

  function exportChats() {
    const blob = new Blob([JSON.stringify(chats, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "hayyan-ai-chats.json";
    a.click();
  }

  async function importChats(file: File) {
    try {
      const data = JSON.parse(await file.text());
      if (Array.isArray(data)) setChats(data);
    } catch {
      setError("ملف الاستيراد غير صالح");
    }
  }

  // ---------- LOGIN SCREEN FIRST ----------
  if (authLoading) return <div className="app"><div className="login-wrap"><div className="login"><h1>HAYYAN AI</h1><div className="gold-line" /><p>جارٍ التحميل…</p></div></div></div>;
  if (!user) {
    return (
      <div className="app">
        <div className="login-wrap">
          <div className="login">
            <h1>HAYYAN AI</h1>
            <div className="gold-line" />
            <p className="subtitle">تطبيق شات ذكاء اصطناعي خاص</p>
            <p className="hint">سجّل الدخول أولاً للمتابعة</p>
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
            <input type="text" placeholder="اسمك (يظهر فوق بدل الإيميل)" value={personName} onChange={(e) => setPersonName(e.target.value)} />
            <input type="email" placeholder="البريد الإلكتروني" value={email} onChange={(e) => setEmail(e.target.value)} />
            <input type="password" placeholder="كلمة المرور" value={password} onChange={(e) => setPassword(e.target.value)} />
            <button className="btn" style={{ width: "100%", marginTop: 4 }} onClick={() => emailLogin(false)}>دخول</button>
            <button className="btn-ghost" style={{ width: "100%", marginTop: 8 }} onClick={() => emailLogin(true)}>إنشاء حساب جديد</button>
            {authError && <p className="error">{authError}</p>}
            <p className="developer">المطوّر: حيان محمد — <a href={DEVELOPER.whatsappUrl}>واتساب</a></p>
          </div>
        </div>
      </div>
    );
  }

  // ---------- CHAT (only after login) ----------
  return (
    <div className="app">
      <header className="header">
        <button className="hamburger" onClick={() => setDrawer(true)} aria-label="القائمة">☰</button>
        <strong className="brand">HAYYAN AI</strong>
        <span className="user-chip">{user.displayName || "مستخدم"}</span>
      </header>

      {drawer && <div className="backdrop" onClick={() => setDrawer(false)} />}
      <aside className={`drawer ${drawer ? "open" : ""}`}>
        <div className="drawer-top">
          <strong>HAYYAN AI</strong>
          <button className="btn-ghost" onClick={() => setDrawer(false)}>✕</button>
        </div>
        <button className="btn drawer-new" onClick={newChat}>+ محادثة جديدة</button>
        <input className="drawer-search" placeholder="بحث في الدردشات…" value={search} onChange={(e) => setSearch(e.target.value)} />
        <div className="drawer-section">الدردشات</div>
        <div className="drawer-list">
          {filtered.length === 0 && <p className="drawer-empty">لا توجد محادثات بعد.</p>}
          {filtered.map((c) => (
            <div key={c.id} className={`drawer-item ${c.id === activeId ? "active" : ""}`} onClick={() => openChat(c.id)}>
              <span className="drawer-item-title">{c.title}</span>
              <span className="drawer-item-actions">
                <button onClick={(e) => { e.stopPropagation(); const t = prompt("اسم جديد", c.title); if (t) setChats((p) => p.map((x) => (x.id === c.id ? { ...x, title: t } : x))); }}>✎</button>
                <button onClick={(e) => { e.stopPropagation(); setChats((p) => p.filter((x) => x.id !== c.id)); }}>🗑</button>
              </span>
            </div>
          ))}
        </div>
        <div className="drawer-section">أدوات</div>
        <button className="drawer-link" onClick={() => go("memory")}>الذاكرة</button>
        <button className="drawer-link" onClick={() => go("settings")}>الإعدادات</button>
        <button className="drawer-link" onClick={() => go("about")}>عن التطبيق</button>
        <button className="drawer-link" onClick={exportChats}>تصدير الدردشات</button>
        <label className="drawer-link">
          استيراد الدردشات
          <input type="file" accept="application/json" hidden onChange={(e) => e.target.files && importChats(e.target.files[0])} />
        </label>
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
          <div className="messages">
            {!active && (
              <div className="empty-chat">
                <h2>مرحباً، {user.displayName || "بك"}</h2>
                <p>اسأل أي شيء، وسأرد عليك.</p>
              </div>
            )}
            {active?.messages.map((m, i) => (
              <div key={i} className={`msg ${m.role}`}>{m.text}</div>
            ))}
            {sending && <div className="msg assistant">جارٍ التفكير…</div>}
            {error && <p className="error">{error}</p>}
          </div>
          <div className="composer-wrap">
            <div className="composer">
              <input ref={fileRef} type="file" hidden onChange={(e) => e.target.files && handleFile(e.target.files[0])} />
              <button className="btn-ghost" onClick={() => fileRef.current?.click()}>📎</button>
              <textarea value={input} onChange={(e) => setInput(e.target.value)} placeholder="اكتب رسالتك…" rows={1}
                onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); } }} />
              <button className="btn" onClick={send} disabled={sending}>إرسال</button>
            </div>
            {attachName && <p className="attach-note">مرفق: {attachName}</p>}
          </div>
        </main>
      )}

      {view === "memory" && (
        <main className="panel">
          <div className="card">
            <h3>الذاكرة</h3>
            <label><input type="checkbox" checked={useMemory} onChange={(e) => setUseMemory(e.target.checked)} /> استخدام الذاكرة في الردود</label>
            <p>الذاكرة طويلة المدى: حقائق عنك أنت وحدك يتذكرها التطبيق. كل شخص له ذاكرته الخاصة، ولا يرى أحد ذاكرة غيره.</p>
            <input value={newFact} onChange={(e) => setNewFact(e.target.value)} placeholder="حقيقة جديدة عنك…" style={{ width: "70%", padding: 10, borderRadius: 10 }} />
            <button className="btn" onClick={() => { if (newFact.trim()) { setFacts((f) => [...f, newFact.trim()]); setNewFact(""); } }}>إضافة</button>
            {facts.map((f, i) => (
              <div key={i} className="card">{f} <button className="btn-ghost" onClick={() => setFacts((p) => p.filter((_, j) => j !== i))}>حذف</button></div>
            ))}
          </div>
        </main>
      )}

      {view === "settings" && (
        <main className="panel">
          <div className="card">
            <h3>الإعدادات</h3>
            <p>الاسم الظاهر: {user.displayName || "لم يُضبط بعد"}</p>
            <p>خادم Render: {API_URL || "لم يُضبط — ضع VITE_API_URL في ملف .env"}</p>
            <p>النموذج: تلقائي — الخادم يختار أفضل نموذج متاح وينتقل للذي بعده عند الحاجة، من غير ما تختار.</p>
            <p>المفاتيح توضع كمتغيرات بيئة في لوحة Render فقط، ولا تظهر هنا أبداً.</p>
            <p>Firebase: {firebaseConfigured ? "مُهيأ" : "لم تُضبط الإعدادات بعد — راجع README"}</p>
          </div>
        </main>
      )}

      {view === "about" && (
        <main className="panel">
          <div className="card">
            <h2>HAYYAN AI</h2>
            <p>المطوّر: {DEVELOPER.name} (Hayyan Mohamed)</p>
            <p>واتساب: <a href={DEVELOPER.whatsappUrl}>{DEVELOPER.whatsapp}</a></p>
            <p>الموقع الشخصي: <a href={DEVELOPER.site}>{DEVELOPER.site}</a></p>
            <p>{DEVELOPER.academyName}: <a href={DEVELOPER.academy}>{DEVELOPER.academy}</a></p>
            <p>كل مستخدم له دردشاته وذاكرته الخاصة، ولا يرى أحد بيانات غيره.</p>
          </div>
        </main>
      )}
    </div>
  );
}
