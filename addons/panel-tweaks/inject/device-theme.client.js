(function () {
  try {
    // Record the first visit even when the panel already has a dark
    // cookie. If the user later switches to light, the panel deletes
    // that cookie and this marker keeps the choice from being reset.
    if (localStorage.getItem("SEEDED_KEY")) return;
    localStorage.setItem("SEEDED_KEY", "1");
    if (/(?:^|;\s*)theme=/.test(document.cookie)) return;
    if (!window.matchMedia("(prefers-color-scheme: dark)").matches) return;
    // Byte for byte the cookie the panel's own #theme-switch writes
    // with Cookies.set("theme", "dark", { expires: 180, secure: true }),
    // so its switch clears exactly this cookie later.
    document.cookie = "theme=dark; path=/; expires=" +
      new Date(Date.now() + 180 * 864e5).toUTCString() +
      (location.protocol === "https:" ? "; secure" : "");
    document.documentElement.classList.add("dark");
  } catch (e) {}
})();
