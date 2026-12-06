/// <reference lib="webworker" />
import { cleanupOutdatedCaches, precacheAndRoute, createHandlerBoundToURL } from "workbox-precaching";
import { clientsClaim }                            from "workbox-core";
import { registerRoute, NavigationRoute }         from "workbox-routing";
import { NetworkFirst, CacheFirst, StaleWhileRevalidate } from "workbox-strategies";

declare const self: ServiceWorkerGlobalScope;

// ── Take control immediately on activation ────────────────────────────────────
self.skipWaiting();
clientsClaim();

// ── Pre-cache the app shell (injected by vite-plugin-pwa at build time) ───────
cleanupOutdatedCaches();
precacheAndRoute(self.__WB_MANIFEST);  // __WB_MANIFEST is replaced at build time

// ── Runtime caching strategies ────────────────────────────────────────────────

// Firebase Firestore & Auth — Network first, fall back to cache
// (When offline, Firestore's own SDK handles this; SW just ensures
//  the auth/config scripts are available.)
registerRoute(
  ({ url }) =>
    url.hostname.includes("firebaseapp.com") ||
    url.hostname.includes("googleapis.com")  ||
    url.hostname.includes("firestore.googleapis.com"),
  new NetworkFirst({ cacheName: "firebase-cache", networkTimeoutSeconds: 4 })
);

// Google Fonts
registerRoute(
  ({ url }) => url.hostname === "fonts.googleapis.com" || url.hostname === "fonts.gstatic.com",
  new CacheFirst({ cacheName: "google-fonts", plugins: [] })
);

// Static assets (JS chunks, CSS, images) — Stale-while-revalidate
registerRoute(
  ({ request }) =>
    request.destination === "script"  ||
    request.destination === "style"   ||
    request.destination === "image",
  new StaleWhileRevalidate({ cacheName: "static-assets" })
);

// ── Offline fallback ──────────────────────────────────────────────────────────
// Any page navigation is answered with the pre-cached app shell, so the React
// app boots offline from any URL (e.g. a reload on a deep link).
//
// This replaces a hand-written "fetch" listener that looked up "/index.html"
// with caches.match(). Workbox stores pre-cached files under a revisioned key
// ("/index.html?__WB_REVISION__=…"), so that lookup never matched and an
// offline reload could end in a browser error page. The listener also tried to
// respond to requests Workbox had already handled.
registerRoute(
  new NavigationRoute(createHandlerBoundToURL("/index.html"), {
    denylist: [/^\/api\//],
  })
);
