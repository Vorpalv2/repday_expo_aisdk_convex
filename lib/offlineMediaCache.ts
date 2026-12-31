import { Platform } from 'react-native';

let swRegistered = false;

/**
 * Proactively register `/sw.js` on web startup so offline app-shell caching
 * works even for users who have not enabled push notifications.
 */
export function ensureOfflineServiceWorker(): void {
  if (Platform.OS !== 'web' || swRegistered) return;
  if (typeof window === 'undefined' || !window.isSecureContext || !('serviceWorker' in navigator)) return;
  swRegistered = true;
  navigator.serviceWorker
    .register('/sw.js', { scope: '/', updateViaCache: 'none' })
    .then(reg => {
      reg.update().catch(() => {});
    })
    .catch(() => {
      swRegistered = false;
    });
}

/**
 * Ask the active service worker to cache exercise images/GIFs (and catalog JSON)
 * for the user's current workout splits so they render seamlessly offline.
 */
export function precacheOfflineExerciseMedia(urls: string[]): void {
  if (Platform.OS !== 'web' || urls.length === 0) return;
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
  const unique = [...new Set(urls.filter(Boolean))];
  if (!unique.length) return;
  navigator.serviceWorker.ready
    .then(registration => {
      registration.active?.postMessage({ type: 'PRECACHE_MEDIA', urls: unique });
    })
    .catch(() => {});
}
