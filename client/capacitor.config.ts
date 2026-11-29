import type { CapacitorConfig } from "@capacitor/cli";

// The APK is a native shell around the live web app: the WebView loads
// https://hayyan-ai-l7fo.onrender.com, so auth, chat, images, documents
// and everything else behave exactly like the website. The bundled
// dist is only a local fallback. Google sign-in uses a redirect inside
// the native WebView (popups do not work there) — see googleLogin().
const config: CapacitorConfig = {
  appId: "com.hayyan.ai",
  appName: "HAYYAN AI",
  webDir: "dist",
  server: {
    url: "https://hayyan-ai-l7fo.onrender.com",
    cleartext: false,
  },
};

export default config;
