// Only gives an offline page. It keeps no copy of any page, and while the
// device is online it leaves every request to the browser.
const OFFLINE_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>No connection</title><meta name="theme-color" content="#f9fafb">
<style>
html { height: 100%; background: #f9fafb; color: #212529; font: 16px/1.5 system-ui, sans-serif; }
html.dark { background: #0e1217; color: #e4e6eb; color-scheme: dark; }
body { min-height: 100%; margin: 0; display: grid; place-content: center; justify-items: center; padding: 24px; box-sizing: border-box; text-align: center; }
h1 { font-size: 22px; margin: 0 0 8px; } p { margin: 0 0 20px; text-wrap: balance; }
button { font: inherit; font-weight: 600; min-height: 44px; padding: 0 20px; border: 0; border-radius: 6px; background: #006ad0; color: #fff; cursor: pointer; }
button:focus-visible { outline: 2px solid currentColor; outline-offset: 3px; }
</style>
<script>
if (/(?:^|;\\s*)theme=dark(?:;|$)/.test(document.cookie)) {
  document.documentElement.className = 'dark';
  document.querySelector('meta[name="theme-color"]').content = '#0e1217';
}
addEventListener('online', () => location.reload());
</script></head>
<body><h1>No connection</h1><p>The panel opens again when you are back online.</p>
<button type="button" onclick="location.reload()">Try again</button></body></html>`;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('fetch', (event) => {
  if (navigator.onLine || event.request.mode !== 'navigate' || event.request.method !== 'GET') return;
  event.respondWith(fetch(event.request).catch(() => new Response(OFFLINE_PAGE, {
    status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  })));
});
