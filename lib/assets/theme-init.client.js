
try {
  document.documentElement.classList.toggle('dark', /(?:^|;\s*)theme=dark(?:;|$)/.test(document.cookie));
  // A list whose address has a search, a filter or a sort is drawn once the page's script has followed it.
  document.documentElement.classList.toggle('is-finding', /[?&](find|show|sort)=/.test(location.search));
} catch (e) {}
