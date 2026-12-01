// 앱 설치용 최소 서비스 워커. 파일을 저장(캐시)하지 않아서 수정하면 항상 최신 버전이 열린다.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => {});
