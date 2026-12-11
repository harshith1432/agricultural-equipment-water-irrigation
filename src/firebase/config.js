/**
 * Firebase App Configuration
 * Reads from environment variables (Vite) or falls back to the configured project.
 */
import { initializeApp, getApps, getApp } from 'firebase/app';
import { 
  getFirestore, 
  initializeFirestore, 
  persistentLocalCache, 
  persistentSingleTabManager 
} from 'firebase/firestore';
import { getAuth, initializeAuth, browserLocalPersistence, inMemoryPersistence } from 'firebase/auth';
import { Capacitor } from '@capacitor/core';

function pickEnv(viteVal, nodeKey, fallback = "") {
  if (typeof viteVal === 'string' && viteVal.trim() !== '') {
    return viteVal.trim();
  }
  const nodeVal = typeof process !== 'undefined' ? process.env?.[nodeKey] : undefined;
  if (typeof nodeVal === 'string' && nodeVal.trim() !== '') {
    return nodeVal.trim();
  }
  return fallback;
}

// Security/config audit (2026-12-08): the authDomain/projectId/storageBucket/
// messagingSenderId/appId/measurementId fallbacks below used to point at a
// stale project (water-irrigation-system-8aeeb), while the native Google
// Sign-In config shipped to Android/iOS (google-services.json /
// GoogleService-Info.plist) correctly points at water-temo. A build missing
// the local .env -- exactly the case for a CI build on Codemagic, since
// .env is gitignored -- fell back to the wrong project, while native
// sign-in authenticated against water-temo. That mismatch is what broke
// Google Sign-In on native builds. Defaults below now match the project the
// native configs already use.
//
// apiKey deliberately keeps its blank fallback, unlike the other fields:
// isLiveFirebaseConfigured (below) uses a non-empty apiKey as the signal
// that real Firebase is available, and the test suite depends on that
// being false with no env vars present so it exercises the offline mock
// path (mockFirestore.js) instead of making real network calls that then
// fail with PERMISSION_DENIED. The real fix for Codemagic is supplying the
// actual VITE_FIREBASE_* values as build environment variables (see
// codemagic.yaml), not hardcoding a live key as a silent fallback here.
export const firebaseConfig = {
  apiKey: pickEnv(typeof import.meta !== 'undefined' ? import.meta.env?.VITE_FIREBASE_API_KEY : undefined, "VITE_FIREBASE_API_KEY", ""),
  authDomain: pickEnv(typeof import.meta !== 'undefined' ? import.meta.env?.VITE_FIREBASE_AUTH_DOMAIN : undefined, "VITE_FIREBASE_AUTH_DOMAIN", "water-temo.firebaseapp.com"),
  projectId: pickEnv(typeof import.meta !== 'undefined' ? import.meta.env?.VITE_FIREBASE_PROJECT_ID : undefined, "VITE_FIREBASE_PROJECT_ID", "water-temo"),
  storageBucket: pickEnv(typeof import.meta !== 'undefined' ? import.meta.env?.VITE_FIREBASE_STORAGE_BUCKET : undefined, "VITE_FIREBASE_STORAGE_BUCKET", "water-temo.firebasestorage.app"),
  messagingSenderId: pickEnv(typeof import.meta !== 'undefined' ? import.meta.env?.VITE_FIREBASE_MESSAGING_SENDER_ID : undefined, "VITE_FIREBASE_MESSAGING_SENDER_ID", "400834347024"),
  appId: pickEnv(typeof import.meta !== 'undefined' ? import.meta.env?.VITE_FIREBASE_APP_ID : undefined, "VITE_FIREBASE_APP_ID", "1:400834347024:web:c256b4df9d01e59f140a95"),
  measurementId: pickEnv(typeof import.meta !== 'undefined' ? import.meta.env?.VITE_FIREBASE_MEASUREMENT_ID : undefined, "VITE_FIREBASE_MEASUREMENT_ID", "G-KD02QZ83QP")
};

export const firestoreDatabaseId = pickEnv(
  typeof import.meta !== 'undefined' ? import.meta.env?.VITE_FIREBASE_DATABASE_ID : undefined,
  "VITE_FIREBASE_DATABASE_ID",
  "(default)"
);

// True when live credentials are set and not a demo placeholder
export const isLiveFirebaseConfigured = Boolean(
  firebaseConfig.apiKey &&
  firebaseConfig.projectId &&
  !firebaseConfig.apiKey.includes("demo-agrispectra")
);

let app = null;
let db = null;
let auth = null;

try {
  app = getApps().length === 0 ? initializeApp(firebaseConfig) : getApp();

  // Initialize Firestore with persistent offline cache in browser environments
  if (typeof window !== 'undefined' && typeof indexedDB !== 'undefined') {
    try {
      db = initializeFirestore(app, {
        localCache: persistentLocalCache({
          tabManager: persistentSingleTabManager()
        })
      }, firestoreDatabaseId);
    } catch (e) {
      db = getFirestore(app, firestoreDatabaseId);
    }
  } else {
    db = getFirestore(app, firestoreDatabaseId);
  }

  // Initialize modular Firebase Authentication.
  // On Capacitor native (especially iOS WKWebView under capacitor://localhost),
  // default getAuth(app) uses indexedDBLocalPersistence which can deadlock during
  // signInWithCredential / createUserWithEmailAndPassword / signInWithEmailAndPassword.
  // Using browserLocalPersistence + inMemoryPersistence avoids IndexedDB locks cleanly.
  try {
    const isNativeContainer = typeof Capacitor !== 'undefined' &&
      typeof Capacitor.isNativePlatform === 'function' &&
      Capacitor.isNativePlatform();
    if (isNativeContainer) {
      try {
        auth = initializeAuth(app, {
          persistence: [browserLocalPersistence, inMemoryPersistence]
        });
      } catch (initErr) {
        auth = getAuth(app);
      }
    } else {
      auth = getAuth(app);
    }
  } catch (e) {
    console.info("[Firebase Auth] Auth initialization note:", e.message);
  }
} catch (e) {
  console.info("[Firebase] Client initialization note:", e.message);
}

export { app, db, auth };
