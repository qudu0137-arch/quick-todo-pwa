/**
 * Service Worker（PWA 离线缓存管家）
 * 作用：缓存静态页面外壳（HTML/CSS/JS/图标），跨源 AWS 云端 API 请求始终直连网络不缓存。
 */

const CACHE_NAME = 'quick-todo-pwa-v2';

// 需要提前缓存的核心静态资源（统一使用相对路径，兼容 GitHub Pages）
const CORE_ASSETS = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './manifest.json',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

// 1. 安装阶段：把核心文件放进本地缓存
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(CORE_ASSETS))
  );
  self.skipWaiting();
});

// 2. 激活阶段：清理掉旧版本的缓存，确保用户立刻加载新版云端同步代码
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((oldKey) => caches.delete(oldKey))
      )
    )
  );
  self.clients.claim();
});

// 3. 请求拦截阶段：仅缓存同源静态资源；AWS Cognito 与 Lambda API 请求直接放行走网络
self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;

  const requestUrl = new URL(event.request.url);
  if (requestUrl.origin !== self.location.origin) {
    return;
  }

  event.respondWith(
    fetch(event.request)
      .then((networkResponse) => {
        if (networkResponse && networkResponse.status === 200) {
          const responseCopy = networkResponse.clone();
          caches.open(CACHE_NAME).then((cache) => {
            cache.put(event.request, responseCopy);
          });
        }
        return networkResponse;
      })
      .catch(() => caches.match(event.request))
  );
});
