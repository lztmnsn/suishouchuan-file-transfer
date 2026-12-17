/*
 * 随手传（Suishouchuan）V3.0 离线缓存与版本更新
 * Modified by 网工2402第五组 on 2026-12-17
 * Based on Snapdrop (commit f88d46e, GPL-3.0 License)
 */

const CACHE_NAME = 'suishouchuan-v3.1.0';
const urlsToCache = [
    './',
    'index.html',
    'styles/v3-apple.css',
    'manifest.json',
    'scripts/rtc-stats.js',
    'scripts/qrcode.min.js',
    'scripts/jsQR.min.js',
    'scripts/m3-resume-store.js',
    'scripts/m3-batch-queue.js',
    'scripts/network.js',
    'scripts/room-rejoin-scheduler.js',
    'scripts/room.js',
    'scripts/qr-scanner.js',
    'scripts/ui.js',
    'scripts/v2-ui-adapter.js',
    'scripts/opfs-worker.js',
    'scripts/opfs-stream.js',
    'scripts/opfs-bridge.js',
    'scripts/ux-motion.js',
    'scripts/ux-room-guide.js',
    'scripts/v31-inline-room.js',
    'scripts/ux-conn-model.js',
    'scripts/ux-conn-card.js',
    'scripts/ux-transfer-model.js',
    'scripts/transfer-hub.js',
    'scripts/ux-lifecycle-model.js',
    'scripts/ux-lifecycle.js',
    'scripts/fanout-scheduler.js',
    'scripts/ux-fanout.js',
    'scripts/clipboard.js',
    'sounds/blop.mp3',
    'images/favicon-96x96.png',
];

function isDynamicPath(pathname) {
    return pathname.startsWith('/api/')
        || pathname === '/health'
        || pathname.startsWith('/server')
        || pathname === '/status.html'
        || pathname.startsWith('/probe/');
}

self.addEventListener('install', function (event) {
    event.waitUntil(
        caches.open(CACHE_NAME).then(function (cache) {
            return cache.addAll(urlsToCache.map(function (u) {
                return new Request(u, { cache: 'reload' });
            }));
        })
    );
});

self.addEventListener('fetch', function (event) {
    const req = event.request;
    if (req.method !== 'GET') return;
    let url;
    try {
        url = new URL(req.url);
    } catch (e) {
        return;
    }
    if (url.origin !== self.location.origin || isDynamicPath(url.pathname)) return;

    event.respondWith(
        fetch(req).then(function (res) {
            if (res && res.status === 200 && res.type === 'basic') {
                const clone = res.clone();
                caches.open(CACHE_NAME).then(function (cache) {
                    cache.put(req, clone).catch(function () {});
                });
            }
            return res;
        }).catch(function () {
            return caches.match(req);
        })
    );
});

self.addEventListener('activate', function (event) {
    event.waitUntil(
        caches.keys().then(function (names) {
            return Promise.all(names.map(function (name) {
                if (name !== CACHE_NAME) return caches.delete(name);
            }));
        }).then(function () {
            return self.clients.claim();
        })
    );
});

self.addEventListener('message', function (event) {
    if (event.data && (event.data === 'SKIP_WAITING' || event.data.type === 'SKIP_WAITING')) {
        self.skipWaiting();
    }
});

self.addEventListener('notificationclick', function (event) {
    event.notification.close();
    event.waitUntil(
        self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (clientList) {
            for (let i = 0; i < clientList.length; i++) {
                const client = clientList[i];
                if ('focus' in client) return client.focus();
            }
            if (self.clients.openWindow) return self.clients.openWindow('./');
        })
    );
});
