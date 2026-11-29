// HAYYAN AI — public identity and config (no secrets here)
export const DEVELOPER = {
  name: "حيان محمد",
  nameEn: "Hayyan Mohamed",
  whatsapp: "+249927309195",
  whatsappUrl: "https://wa.me/249927309195",
  site: "https://hayyanmohammed.onrender.com",
  academy: "https://boslaacademy.com",
  academyName: "أكاديمية بوصلة للذكاء الاصطناعي",
};

export const MODELS = [
  { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash", provider: "gemini" },
  { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", provider: "gemini" },
  { id: "grok-4", label: "Grok 4", provider: "grok" },
  { id: "grok-3", label: "Grok 3", provider: "grok" },
];

// Render backend URL — set VITE_API_URL after deploying server.js on Render.
export const API_URL = import.meta.env.VITE_API_URL || "";
