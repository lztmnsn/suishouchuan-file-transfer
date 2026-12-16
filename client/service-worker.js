/*
 * 随手传（Suishouchuan）离线缓存与版本更新
 * Modified by 网工2402第五组 on 2026-12-06
 * Based on Snapdrop (commit f88d46e, GPL-3.0 License)
 * Changes: 静态资源改为网络优先；/api、/health、/server、/status.html 与探测文件一律不缓存；
 *          缓存名随版本更新，activate 清理旧缓存（修复 D-07）；
 *          OPT-1 新增 polish.css 与 ux-motion.js 预缓存；
 *          OPT-2B-1 新增 styles/ux-opt2.css 与 scripts/ux-room-guide.js 预缓存；
 *          OPT-2B-2B 新增 styles/ux-opt2b2.css、scripts/ux-conn-model.js 与 scripts/ux-conn-card.js 预缓存；
 *          OPT-3B 新增 styles/ux-opt3.css、scripts/ux-transfer-model.js 与 scripts/transfer-hub.js 预缓存；
 *          OPT-4B 新增 styles/ux-opt4.css、scripts/ux-lifecycle-model.js 与 scripts/ux-lifecycle.js 预缓存，
 *          并移除 install 阶段无条件 skipWaiting（改为由传输感知刷新胶囊在空闲时发送 SKIP_WAITING 触发）；
 *          Phase 2B-2B（15E-2）新增 scripts/opfs-worker.js、scripts/opfs-stream.js 与 scripts/opfs-bridge.js 预缓存
 */

const CACHE_NAME = 'suishouchuan-v2.1.0';
const urlsToCache = [
    './',
    'index.html',
    'styles.css',
    'styles/polish.css',
    'styles/ux-opt2.css',
    'styles/ux-opt2b2.css',
    'styles/ux-opt3.css',
    'styles/ux-opt4.css',
  'scripts/v2-ui-adapter.js',
  'scripts/room-rejoin-scheduler.js',
  'styles/ux-v2-airdrop.css',
    'manifest.json',
    'scripts/rtc-stats.js',
    'scripts/qrcode.min.js',
    'scripts/jsQR.min.js',
    'scripts/m3-resume-store.js',
    'scripts/m3-batch-queue.js',
    'scripts/network.js',
    'scripts/room.js',
    'scripts/qr-scanner.js',
    'scripts/ui.js',
    'scripts/opfs-worker.js',
    'scripts/opfs-stream.js',
    'scripts/opfs-bridge.js',
    'scripts/ux-motion.js',
    'scripts/ux-room-guide.js',
    'scripts/ux-conn-model.js',
    'scripts/ux-conn-card.js',
    'scripts/ux-transfer-model.js',
    'scripts/transfer-hub.js',
    'scripts/ux-lifecycle-model.js',
    'scripts/ux-lifecycle.js',
    'scripts/clipboard.js',
    'sounds/blop.mp3',
    'images/favicon-96x96.png',
];

// 这些路径只走网络，绝不进缓存
function isDynamicPath(pathname) {
    return pathname.startsWith('/api/')
        || pathname === '/health'
        || pathname.startsWith('/server')
        || pathname === '/status.html'
        || pathname.startsWith('/probe/');
}

// hotfix-qr-dedup-1: install 阶段强制穿透 HTTP 缓存拉取最新静态资源
self.addEventListener('install', function (event) {
    event.waitUntil(
        caches.open(CACHE_NAME)
            .then(function (cache) {
                return cache.addAll(urlsToCache.map(function (u) {
                    return new Request(u, { cache: 'reload' });
                }));
            })
    );
});

self.addEventListener('fetch', function (event) {
    if (event.request.method !== 'GET') return;

    let url;
    try {
        url = new URL(event.request.url);
    } catch (e) {
        return;
    }
    if (url.origin !== self.location.origin) return;
    if (isDynamicPath(url.pathname)) return; // 交给浏览器直接访问网络

    // 页面导航：网络优先，失败回退缓存
    if (event.request.mode === 'navigate') {
        event.respondWith(
            fetch(event.request).then(function (response) {
                const copy = response.clone();
                caches.open(CACHE_NAME).then(function (cache) {
                    cache.put('index.html', copy);
                });
                return response;
            }).catch(function () {
                return caches.match('index.html');
            })
        );
        return;
    }

    // 静态资源：网络优先，失败回退缓存
    event.respondWith(
        fetch(event.request).then(function (response) {
            if (response && response.status === 200) {
                const copy = response.clone();
                caches.open(CACHE_NAME).then(function (cache) {
                    cache.put(event.request, copy);
                });
            }
            return response;
        }).catch(function () {
            return caches.match(event.request);
        })
    );
});

self.addEventListener('activate', function (event) {
    event.waitUntil(
        caches.keys().then(function (cacheNames) {
            return Promise.all(
                cacheNames.filter(function (cacheName) {
                    return cacheName !== CACHE_NAME;
                }).map(function (cacheName) {
                    return caches.delete(cacheName);
                })
            );
        }).then(function () {
            return self.clients.claim();
        })
    );
});

self.addEventListener('message', function (event) {
    if (event.data === 'SKIP_WAITING' || (event.data && event.data.type === 'SKIP_WAITING')) {
        self.skipWaiting();
    }
});

self.addEventListener('notificationclick', function (event) {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (clientList) {
      for (var i = 0; i < clientList.length; i++) {
        var client = clientList[i];
        if ('focus' in client) {
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow('./');
      }
    })
  );
});
