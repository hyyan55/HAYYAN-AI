import type { CapacitorConfig } from "@capacitor/cli";

// The APK is a native shell around the live web app: the WebView loads
// https://hayyan-ai-l7fo.onrender.com, so auth, chat, images, documents
// and everything else behave exactly like the website. The bundled
// dist is only a local fallback. Google sign-in uses the native
// @capacitor-firebase/authentication plugin (in-app account picker,
// no browser) — see googleLogin(). The plugin REQUIRES the provider
// to be listed under plugins.FirebaseAuthentication.providers, or
// signInWithGoogle throws "Google sign-in provider is not enabled".
const config: CapacitorConfig = {
  appId: "com.hayyan.ai",
  appName: "HAYYAN AI",
  webDir: "dist",
  server: {
    url: "https://hayyan-ai-l7fo.onrender.com",
    cleartext: false,
  },
  plugins: {
    FirebaseAuthentication: {
      providers: ["google.com"],
    },
  },
};

export default config;
