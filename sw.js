// Service Worker
// GitHub Pages はファイルを最大10分キャッシュさせるため、自分のサイトのファイルは
// 毎回サーバーに「変わった？」と確認してから使う（変わっていなければ確認だけで終わる）。
// 電波が無いときは前回のファイルで起動する。
const CACHE = 'p2p-drawing-v1';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  // 自分のサイト以外（Supabase、CDN）はそのまま通す
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return;

  e.respondWith((async () => {
    try {
      const res = await fetch(url.href, { cache: 'no-cache' });
      if (res.ok) {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(e.request, copy));
      }
      return res;
    } catch (err) {
      const hit = await caches.match(e.request);
      if (hit) return hit;
      throw err;
    }
  })());
});
