/**
 * Service Worker（PWA 离线缓存管家）
 * 作用：把网页核心文件缓存在手机里，断网或弱网时也能秒开「随手记待办」。
 */

const CACHE_NAME = 'quick-todo-pwa-v1';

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
  // 跳过等待，让新版 Service Worker 尽快接管页面
  self.skipWaiting();
});

// 2. 激活阶段：清理掉旧版本的缓存，避免占空间或读到旧代码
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

// 3. 请求拦截阶段：网络优先，断网时自动回退到本地缓存（既能拿到最新版本，又能离线打开）
self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;

  event.respondWith(
    fetch(event.request)
      .then((networkResponse) => {
        // 如果成功从网络拿到最新文件，顺手更新一份到缓存里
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
