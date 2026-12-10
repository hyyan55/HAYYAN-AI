// Firebase WEB client config. These are public client identifiers
// (already shipped in the live web bundle), NOT secrets and NOT
// server/API keys. Env vars take precedence; the embedded
// fallbacks exist because the APK bundles the web app and CI
// builds it without VITE_FIREBASE_* env vars — without them the
// app showed «لم تُضبط إعدادات Firebase بعد» on the login screen.
import { initializeApp } from "firebase/app";
import { getAuth, GoogleAuthProvider } from "firebase/auth";
import { getFirestore } from "firebase/firestore";

const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY || "AIzaSyC1OYTK7iqCPwBG21GiwJGXuPbhnhhNXbo",
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN || "hayyan-ai.firebaseapp.com",
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID || "hayyan-ai",
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET || "hayyan-ai.firebasestorage.app",
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID || "733000147272",
  appId: import.meta.env.VITE_FIREBASE_APP_ID || "1:733000147272:web:a0949f351ed8b3c17c537d",
};

export const firebaseConfigured = Boolean(
  firebaseConfig.apiKey && firebaseConfig.projectId && firebaseConfig.authDomain
);

export const app = firebaseConfigured ? initializeApp(firebaseConfig) : null;
export const auth = app ? getAuth(app) : null;
// Verification + password-reset emails from Firebase go out in Arabic.
if (auth) auth.languageCode = "ar";
export const db = app ? getFirestore(app) : null;
export const googleProvider = new GoogleAuthProvider();
