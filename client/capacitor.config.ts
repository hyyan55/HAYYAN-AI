import type { CapacitorConfig } from "@capacitor/cli";

// The APK bundles the web app locally (webDir dist): Capacitor serves
// the assets inside the app, so it opens as a real app and shows an
// in-app offline notice instead of a browser error page when there is
// no internet. Only API calls go to the Render backend (VITE_API_URL).
// server.hostname keeps the local origin identical to the old shell
// origin (https://hayyan-ai-l7fo.onrender.com) so the existing
// Firebase session and locally saved chats/memory carry over the
// update; there is NO server.url, nothing is loaded from the web.
// Google sign-in uses the native
// @capacitor-firebase/authentication plugin (in-app account picker,
// no browser) — see googleLogin(). The plugin REQUIRES the provider
// to be listed under plugins.FirebaseAuthentication.providers, or
// signInWithGoogle throws "Google sign-in provider is not enabled".
const config: CapacitorConfig = {
  appId: "com.hayyan.ai",
  appName: "HAYYAN AI",
  webDir: "dist",
  server: {
    hostname: "hayyan-ai-l7fo.onrender.com",
    androidScheme: "https",
    cleartext: false,
  },
  plugins: {
    FirebaseAuthentication: {
      providers: ["google.com"],
    },
  },
};

export default config;
