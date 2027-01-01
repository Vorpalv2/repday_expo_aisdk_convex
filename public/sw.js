/* Repday service worker: push notifications + offline gym app shell & exercise media cache.
 * Account APIs (/api/*), Firebase Auth, and Firestore requests are NEVER cached here. */
let pendingTasks = Promise.resolve();
function serial(task) {
  const pending = pendingTasks.catch(() => {}).then(task);
  pendingTasks = pending;
  return pending;
}
const STATE_CACHE = 'repday-rest-alert-state-v1';
const STATE_URL = new URL('/__repday-rest-alert-state', self.location.origin).href;
const SHELL_CACHE = 'repday-shell-v1';
const MEDIA_CACHE = 'repday-exercise-media-v2';
const EXERCISE_DATASET_PREFIX = 'https://raw.githubusercontent.com/hasaneyldrm/exercises-dataset/7455efae41b330c265e7cd4b78dfa848e7ce5ebd/';
const MAX_MEDIA_ENTRIES = 160;

async function readState() {
  const response = await (await caches.open(STATE_CACHE)).match(STATE_URL);
  return response ? response.json() : { enabled: false, deadline: null };
}
async function writeState(state) {
  await (await caches.open(STATE_CACHE)).put(STATE_URL, new Response(JSON.stringify(state)));
}

async function trimCache(cacheName, maxEntries) {
  try {
    const cache = await caches.open(cacheName);
    const keys = await cache.keys();
    if (keys.length <= maxEntries) return;
    const excess = keys.length - maxEntries;
    await Promise.all(keys.slice(0, excess).map(key => cache.delete(key)));
  } catch {
    // Best-effort cache pruning
  }
}

async function precacheMediaUrls(urls) {
  if (!Array.isArray(urls) || urls.length === 0) return;
  const cache = await caches.open(MEDIA_CACHE);
  const unique = [...new Set(urls.filter(u => typeof u === 'string' && u.startsWith(EXERCISE_DATASET_PREFIX)))].slice(0, 80);
  for (const url of unique) {
    try {
      const existing = await cache.match(url);
      if (existing) continue;
      const response = await fetch(url, { mode: 'cors' });
      if (response.ok) await cache.put(url, response);
    } catch {
      // Ignore individual asset failures while offline or on flaky networks
    }
  }
  await trimCache(MEDIA_CACHE, MAX_MEDIA_ENTRIES);
}

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(SHELL_CACHE)
      .then(cache => cache.addAll(['/', '/manifest.webmanifest', '/icons/repday-192.png']).catch(() => {}))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(
        keys
          .filter(key => key.startsWith('repday-') && ![STATE_CACHE, SHELL_CACHE, MEDIA_CACHE].includes(key))
          .map(key => caches.delete(key)),
      ))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);

  // Never intercept APIs, Firebase/Firestore, Auth, or third-party billing calls.
  if (url.origin === self.location.origin) {
    if (url.pathname.startsWith('/api/') || url.pathname === '/sw.js') return;

    // App shell navigation: network-first so fresh deploys load immediately,
    // falling back to cached '/' when offline in the gym.
    if (request.mode === 'navigate') {
      event.respondWith(
        fetch(request)
          .then(response => {
            if (response.ok && response.type === 'basic') {
              const copy = response.clone();
              caches.open(SHELL_CACHE).then(cache => cache.put('/', copy)).catch(() => {});
            }
            return response;
          })
          .catch(async () => {
            const cached = await caches.open(SHELL_CACHE).then(cache => cache.match('/'));
            return cached || new Response('Offline', { status: 503, headers: { 'Content-Type': 'text/plain' } });
          }),
      );
      return;
    }

    // Hashed static bundles, fonts, icons, manifest: cache-first with network fallback.
    if (
      url.pathname.startsWith('/_expo/static/') ||
      url.pathname.startsWith('/assets/') ||
      url.pathname.startsWith('/icons/') ||
      url.pathname === '/manifest.webmanifest' ||
      url.pathname === '/manifest.json' ||
      url.pathname === '/favicon.ico' ||
      url.pathname === '/apple-touch-icon.png'
    ) {
      event.respondWith(
        caches.open(SHELL_CACHE).then(async cache => {
          const cached = await cache.match(request);
          if (cached) return cached;
          const response = await fetch(request);
          if (response.ok && response.type === 'basic') {
            cache.put(request, response.clone()).catch(() => {});
          }
          return response;
        }),
      );
      return;
    }
    return;
  }

  // Exercise dataset catalog & JPG/GIF media: stale-while-revalidate so cached
  // gym exercises render instantly offline and stay fresh online.
  if (request.url.startsWith(EXERCISE_DATASET_PREFIX)) {
    event.respondWith(
      caches.open(MEDIA_CACHE).then(async cache => {
        const cached = await cache.match(request);
        const networkPromise = fetch(request)
          .then(response => {
            if (response.ok) {
              cache.put(request, response.clone()).then(() => trimCache(MEDIA_CACHE, MAX_MEDIA_ENTRIES)).catch(() => {});
            }
            return response;
          })
          .catch(() => cached);
        return cached || networkPromise;
      }),
    );
  }
});

self.addEventListener('message', event => {
  if (event.data?.type === 'PRECACHE_MEDIA') {
    event.waitUntil(precacheMediaUrls(event.data.urls));
    return;
  }
  if (event.data?.type !== 'REST_TIMER_STATE') return;
  event.waitUntil(serial(async () => {
    try {
      const previous = await readState();
      await writeState({ ...previous, enabled: event.data.enabled === true, deadline: event.data.deadline });
      if (!event.data.enabled || previous.deadline !== event.data.deadline) {
        const notifications = await self.registration.getNotifications({ tag: 'repday-rest' });
        notifications.forEach(notification => notification.close());
      }
      event.ports[0]?.postMessage({ ok: true });
    } catch { event.ports[0]?.postMessage({ ok: false }); }
  }));
});

self.addEventListener('push', event => {
  event.waitUntil(serial(async () => {
    let payload;
    try { payload = event.data?.json(); } catch { return; }
    if (payload?.type === 'rest-test') {
      await self.registration.showNotification(payload.title || 'Rest alerts working', {
        body: payload.body || 'You’ll get a notification here when your rest timer ends.',
        icon: '/icons/repday-192.png',
        badge: '/icons/repday-192.png',
        tag: 'repday-rest-test',
        data: { url: '/' },
      });
      return;
    }
    if (payload?.type === 'workout-reminder' || payload?.type === 'workout-reminder-test') {
      await self.registration.showNotification(payload.title || 'Time to train', {
        body: payload.body || 'Open Repday to start your workout.',
        icon: '/icons/repday-192.png',
        badge: '/icons/repday-192.png',
        tag: payload.type === 'workout-reminder-test' ? `repday-reminder-test-${payload.sentAt || Date.now()}` : `repday-workout-reminder-${payload.dayKey || 'today'}`,
        data: { url: payload.url || '/' },
        timestamp: typeof payload.sentAt === 'number' ? payload.sentAt : Date.now(),
      });
      return;
    }
    if (payload?.type !== 'rest-complete' || typeof payload.timerId !== 'string' || !Number.isFinite(payload.deadline)) return;
    const now = Date.now();
    if (payload.deadline > now + 5000 || payload.deadline < now - 60000) return;
    const state = await readState();
    if (!state.enabled || state.deadline !== payload.deadline || state.lastTimerId === payload.timerId) return;
    await self.registration.showNotification('Rest complete', {
      body: 'Time for your next set.', icon: '/icons/repday-192.png', badge: '/icons/repday-192.png',
      tag: 'repday-rest', data: { url: '/' }, timestamp: payload.deadline,
    });
    await writeState({ ...state, lastTimerId: payload.timerId });
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil(serial(async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const existing = windows.find(client => new URL(client.url).origin === self.location.origin);
    if (existing) return existing.focus();
    return self.clients.openWindow('/');
  }));
});
