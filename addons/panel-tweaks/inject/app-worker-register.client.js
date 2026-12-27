(function () {
  // Only the installed app registers it, so a browser without the app never gets it.
  if (!navigator.serviceWorker || !matchMedia('(display-mode: standalone)').matches) return;
  window.addEventListener('load', () => navigator.serviceWorker.register('WORKER_URL', { scope: '/' }).catch(() => {}));
})();
