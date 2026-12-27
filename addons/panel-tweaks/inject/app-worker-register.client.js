(function () {
  // Only the installed app gets the worker, so no other visit pays for it.
  if (!navigator.serviceWorker || !matchMedia('(display-mode: standalone)').matches) return;
  window.addEventListener('load', () => navigator.serviceWorker.register('WORKER_URL', { scope: '/' }).catch(() => {}));
})();
