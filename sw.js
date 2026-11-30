// Service Worker - PWA 离线缓存
// v5（C 波）：静态资源 stale-while-revalidate（内容更新自动生效，无需人工 bump）；
// data/hotspots.js 走 network-first（数据需新鲜）；导航请求 network-first
const CACHE_VERSION = 'hamboo-ws-v5';

// 预缓存清单（icon-180/192/512 为 index.html/manifest 实际引用的根目录图标）
const PRECACHE_URLS = [
  '/',
  '/index.html',
  '/auth.js',
  '/db.js',
  '/supabase.js',
  '/supabase.min.js',
  '/chart.umd.min.js',
  '/manifest.json',
  '/data/hotspots.js',
  '/icon-180.png',
  '/icon-192.png',
  '/icon-512.png',
  '/icons/icon-192.png',
  '/icons/icon-512.png'
];

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(CACHE_VERSION)
      .then(c => c.addAll(PRECACHE_URLS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(
        keys.filter(k => k !== CACHE_VERSION).map(k => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

// network-first（导航与热点数据），失败回退缓存
function networkFirst(e) {
  e.respondWith(
    fetch(e.request).then(res => {
      if (res && res.status === 200 && res.type === 'basic') {
        const copy = res.clone();
        caches.open(CACHE_VERSION).then(c => c.put(e.request, copy));
      }
      return res;
    }).catch(() =>
      caches.match(e.request).then(r => r || caches.match('/index.html'))
    )
  );
}

// stale-while-revalidate（静态资源）：命中缓存立即返回，后台刷新
function staleWhileRevalidate(e) {
  e.respondWith(
    caches.match(e.request).then(cached => {
      const fetching = fetch(e.request).then(res => {
        if (res && res.status === 200 && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE_VERSION).then(c => c.put(e.request, copy));
        }
        return res;
      }).catch(() => cached);
      return cached || fetching;
    })
  );
}

self.addEventListener('fetch', e => {
  // 只处理同源 GET
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);
  if (url.origin !== location.origin) return;

  // 导航请求：network-first，失败回退 index.html
  const isNavigation = e.request.mode === 'navigate' ||
    url.pathname === '/' || url.pathname.endsWith('/index.html');
  if (isNavigation) { networkFirst(e); return; }

  // 热点数据：network-first（需新鲜，文件小）
  if (url.pathname === '/data/hotspots.js') { networkFirst(e); return; }

  // 其余静态资源：stale-while-revalidate
  staleWhileRevalidate(e);
});
