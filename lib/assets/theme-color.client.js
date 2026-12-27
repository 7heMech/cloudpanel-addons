(function () {
  const root = document.documentElement;
  const meta = document.querySelector('meta[name="theme-color"]');
  const follow = () => { meta.content = root.classList.contains('dark') ? '#25282f' : '#ffffff'; };
  follow();
  new MutationObserver(follow).observe(root, { attributeFilter: ['class'] });
})();
