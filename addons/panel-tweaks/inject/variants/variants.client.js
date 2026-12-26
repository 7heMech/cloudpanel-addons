// The phone layouts being compared: 1 one line of values, 2 one chosen column,
// 3 open a site in the list, 4 certificates to look at first.
function clpSitesVariant(number, table, rows, api) {
  var KEYS = [
    ["ssl", "SSL", "SSL expiry", "asc"],
    ["disk", "Disk", "Largest disk", "desc"],
    ["app", "Application", "Application", "asc"],
    ["runtime", "Runtime", "Runtime", "asc"],
    ["user", "Site user", "Site user", "asc"],
    ["created", "Created", "Newest", "desc"],
    ["cloudflare", "Cloudflare", "Cloudflare", "desc"],
    ["varnish", "Varnish", "Varnish", "desc"]
  ];
  var wide = window.matchMedia("(min-width: 1100.02px)");
  var sorted = { key: "", direction: "asc" };
  var column = "ssl";
  var chip = "";

  function make(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  }
  function cell(row, key) { return row.el.querySelector('td[data-col="' + key + '"]'); }
  function text(row, key) {
    var td = cell(row, key);
    var value = td ? td.textContent.trim() : "";
    return value === "\u2014" ? "" : value;
  }
  function has(key) { return Boolean(cell(rows[0], key)); }

  // The certificate as sites.client.js already worded it.
  function certificate(row) {
    var link = row.el.querySelector('td[data-col="ssl"] > a');
    if (!link) return null;
    var short = link.querySelector(".clp-tweaks-badge-compact");
    var full = link.querySelector(".clp-tweaks-badge-full");
    var tone = link.classList.contains("clp-tweaks-warn") ? "warn" : link.classList.contains("clp-tweaks-none") ? "none" : "ok";
    var words = short ? short.textContent : link.textContent;
    return { tone: tone, short: words, count: words.split(" \u00b7 ").pop(), full: full ? full.textContent : link.textContent,
      left: Number(cell(row, "ssl").getAttribute("data-value")) - 100000, href: link.href };
  }
  function badge(state, words) {
    var node = make("span", "clp-v-badge is-" + state.tone, words);
    node.title = state.full;
    return node;
  }
  /** Without a heading beside it, None has to say what there is none of. */
  function plain(state) { return state.short === "None" ? "No certificate" : state.short; }
  function values(row, keys) {
    var out = [];
    for (var i = 0; i < keys.length; i++) {
      var key = keys[i];
      var value = text(row, key);
      if (key === "disk" && !value) value = "Size not measured";
      if (key === "created" && value) value = "Created " + value;
      if (key === "cloudflare" && value) value = "Cloudflare only";
      if (key === "varnish" && value) value = "Varnish";
      if (value) out.push(make("span", "", value));
    }
    return out;
  }
  function chosenKeys() {
    var chosen = api.chosen();
    var out = [];
    for (var i = 1; i < KEYS.length; i++) if (has(KEYS[i][0]) && chosen[KEYS[i][0]] !== false) out.push(KEYS[i][0]);
    return out;
  }
  function facts(row) {
    var list = make("dl", "clp-v-facts");
    for (var i = 0; i < KEYS.length; i++) {
      var key = KEYS[i][0];
      if (!has(key)) continue;
      var state = key === "ssl" ? certificate(row) : null;
      var value = state ? state.full : text(row, key);
      if (key === "disk" && !value) value = "Not measured";
      if (!value) continue;
      var pair = list.appendChild(make("div"));
      pair.appendChild(make("dt", "", KEYS[i][1]));
      var dd = pair.appendChild(make("dd", "", state && number === 3 ? "" : value));
      if (state && number === 3) dd.appendChild(badge(state, value));
    }
    return list;
  }
  function slot(row, className, tag) {
    var domain = row.el.querySelector(".clp-tweaks-domain");
    var found = domain.querySelector("." + className);
    if (!found) found = domain.appendChild(make(tag || "div", className));
    found.textContent = "";
    return found;
  }
  function fill(into, nodes) { for (var i = 0; i < nodes.length; i++) into.appendChild(nodes[i]); }

  function paintRow(row) {
    var state = certificate(row);
    if (number === 3) return paintToggle(row, state);
    if (!state) return void (number === 1 && slot(row, "clp-v-meta"));
    if (row.menu) {
      var link = row.menu.querySelector(".clp-v-ssl");
      if (!link) {
        link = make("a", "clp-v-ssl", "SSL/TLS");
        row.menu.insertBefore(link, row.menu.children[1] || null);
      }
      link.href = state.href;
    }
    if (number === 1) {
      var line = slot(row, "clp-v-meta");
      if (api.chosen().ssl !== false) line.appendChild(badge(state, plain(state)));
      fill(line, values(row, chosenKeys()));
    }
    if (number === 2) {
      var value = slot(row, "clp-v-value");
      if (column === "ssl" || state.tone === "warn") value.appendChild(badge(state, (column === "ssl" ? "" : "SSL ") + state.count));
      if (column !== "ssl") value.appendChild(make("span", "", text(row, column) || "\u2014"));
      if (row.menu) {
        var old = row.menu.querySelector(".clp-v-facts");
        if (old) old.remove();
        row.menu.insertBefore(facts(row), row.menu.firstChild);
      }
    }
    if (number === 4) paintChecked(row, state);
  }

  // --- 3 ---
  function paintToggle(row, state) {
    var domain = row.el.querySelector(".clp-tweaks-domain");
    var button = domain.querySelector(".clp-v-toggle");
    if (!button) {
      button = domain.appendChild(make("button", "clp-v-toggle"));
      button.type = "button";
      button.setAttribute("aria-expanded", "false");
      button.addEventListener("click", function () { toggle(row, button.getAttribute("aria-expanded") !== "true"); });
    }
    button.textContent = "";
    var name = button.appendChild(make("span", "clp-v-name"));
    breakable(name, row.domain);
    if (!state) return;
    if (state.tone !== "ok" || sorted.key === "ssl") button.appendChild(badge(state, state.tone === "none" ? plain(state) : "SSL " + state.count));
    if (sorted.key && sorted.key !== "ssl") {
      button.appendChild(make("span", "clp-v-meta clp-v-sorted", text(row, sorted.key) || "\u2014"));
    }
    var open = domain.querySelector(".clp-v-open");
    if (open) open.replaceChild(facts(row), open.firstChild);
  }
  function toggle(row, on) {
    var domain = row.el.querySelector(".clp-tweaks-domain");
    var button = domain.querySelector(".clp-v-toggle");
    var at = button.getBoundingClientRect().top;
    if (on) for (var i = 0; i < rows.length; i++) if (rows[i] !== row) set(rows[i], false);
    set(row, on);
    // Closing a site above moves this one, so it is put back under the finger.
    window.scrollBy(0, button.getBoundingClientRect().top - at);
  }
  function set(row, on) {
    var domain = row.el.querySelector(".clp-tweaks-domain");
    var open = domain.querySelector(".clp-v-open");
    if (!open) {
      if (!on) return;
      open = domain.appendChild(make("div", "clp-v-open"));
      open.appendChild(facts(row));
      var actions = open.appendChild(make("div", "clp-v-actions"));
      while (row.menu && row.menu.firstChild) actions.appendChild(row.menu.firstChild);
      var state = certificate(row);
      var link = make("a", "", "SSL/TLS");
      if (state) link.href = state.href;
      if (state) actions.insertBefore(link, actions.children[1] || null);
    }
    open.hidden = !on;
    domain.querySelector(".clp-v-toggle").setAttribute("aria-expanded", String(on));
  }

  // --- 4 ---
  function toCheck(row) { var state = certificate(row); return Boolean(state && state.tone !== "ok"); }
  function paintChecked(row, state) {
    var line = slot(row, "clp-v-meta");
    var check = state.tone !== "ok";
    var fix = row.el.querySelector(".clp-v-fix");
    row.el.classList.toggle("clp-v-check", check);
    if (!check) {
      if (fix) fix.remove();
      if (api.chosen().ssl !== false) line.appendChild(make("span", "", state.short.replace(" \u00b7 ", " ")));
    } else {
      line.appendChild(badge(state, state.tone === "none" ? plain(state)
        : state.left < 0 ? "Expired" : state.left === 0 ? "Expires today" : "Expires in " + state.left + (state.left === 1 ? " day" : " days")));
      if (!fix) {
        fix = make("a", "clp-v-fix", "SSL/TLS");
        fix.setAttribute("aria-label", "SSL/TLS for " + row.domain);
        row.el.insertBefore(fix, row.el.lastElementChild);
      }
      fix.href = state.href;
    }
    fill(line, values(row, chosenKeys()));
  }
  function arrange() {
    if (number !== 4) return;
    var body = table.querySelector("tbody");
    var old = body.querySelectorAll(".clp-v-group");
    for (var o = 0; o < old.length; o++) old[o].remove();
    var ordered = api.ordered();
    var check = [], fine = [], shownCheck = 0, shownFine = 0;
    for (var i = 0; i < ordered.length; i++) {
      var first = !wide.matches && toCheck(ordered[i]);
      (first ? check : fine).push(ordered[i]);
      if (!ordered[i].el.hidden) { if (first) shownCheck++; else shownFine++; }
    }
    function rank(row) { return certificate(row).tone === "warn" ? 0 : 1; }
    check.sort(function (a, b) { return rank(a) - rank(b) || ordered.indexOf(a) - ordered.indexOf(b); });
    if (shownCheck) group("SSL needs attention (" + shownCheck + ")");
    for (var c = 0; c < check.length; c++) body.appendChild(check[c].el);
    if (shownCheck && shownFine) group("SSL OK (" + shownFine + ")");
    for (var f = 0; f < fine.length; f++) body.appendChild(fine[f].el);
    function group(words) {
      var tr = make("tr", "clp-v-group");
      tr.appendChild(make("td", "", words)).colSpan = 9;
      body.appendChild(tr);
    }
  }
  function paintChips() {
    var holder = document.getElementById("clp-v-chips");
    var picker = document.getElementById("clp-tweaks-type");
    if (number !== 4 || !holder || !picker) return;
    var at = holder.scrollLeft;
    var focused = holder.contains(document.activeElement) ? chip : null;
    holder.textContent = "";
    var sites = rows.filter(function (row) { return !api.standIn(row); });
    var checks = sites.filter(toCheck).length;
    if (chip === "!check" && !checks) chip = "";
    add("", "All", sites.length);
    if (checks) add("!check", "SSL needs attention", checks);
    for (var o = 1; o < picker.options.length; o++) {
      var name = picker.options[o].value;
      add(name, name, sites.filter(function (row) { return api.application(row) === name; }).length);
    }
    holder.scrollLeft = at;
    function add(value, words, count) {
      var button = make("button", "", words);
      button.type = "button";
      button.appendChild(make("span", "", String(count)));
      button.setAttribute("aria-pressed", String(chip === value));
      button.addEventListener("click", function () {
        chip = value;
        picker.value = value === "!check" ? "" : value;
        picker.dispatchEvent(new Event("change"));
      });
      holder.appendChild(button);
      if (focused === value) button.focus({ preventScroll: true });
    }
  }

  // --- 2 ---
  function buildHead() {
    var head = make("div", "clp-v-head");
    var byDomain = head.appendChild(make("button", "", "Domain"));
    var pick = head.appendChild(make("select", "form-select"));
    var byColumn = head.appendChild(make("button"));
    byDomain.type = byColumn.type = "button";
    byDomain.setAttribute("data-sort", "domain");
    byColumn.setAttribute("data-sort", "column");
    byDomain.appendChild(make("i"));
    byColumn.appendChild(make("i"));
    pick.setAttribute("aria-label", "Column shown");
    for (var i = 0; i < KEYS.length; i++) {
      if (!has(KEYS[i][0])) continue;
      var option = pick.appendChild(make("option", "", KEYS[i][1]));
      option.value = KEYS[i][0];
    }
    try { column = window.localStorage.getItem("clp_tweaks_phone_column") || column; } catch (e) {}
    pick.value = column;
    if (!pick.value) pick.value = column = "ssl";
    function first() { return KEYS.filter(function (entry) { return entry[0] === column; })[0][3]; }
    function paint() {
      var mine = sorted.key === column;
      byDomain.setAttribute("aria-pressed", String(!sorted.key));
      byColumn.setAttribute("aria-pressed", String(mine));
      byColumn.setAttribute("aria-label", "Sort by " + pick.options[pick.selectedIndex].text);
      byDomain.lastChild.textContent = sorted.key ? "\u2195" : sorted.direction === "asc" ? "\u2191" : "\u2193";
      byColumn.lastChild.textContent = !mine ? "\u2195" : sorted.direction === "asc" ? "\u2191" : "\u2193";
    }
    function flip() { return sorted.direction === "asc" ? "desc" : "asc"; }
    byDomain.addEventListener("click", function () { sort("", sorted.key ? "asc" : flip()); paint(); });
    byColumn.addEventListener("click", function () { sort(column, sorted.key === column ? flip() : first()); paint(); });
    pick.addEventListener("change", function () {
      column = pick.value;
      try { window.localStorage.setItem("clp_tweaks_phone_column", column); } catch (e) {}
      if (sorted.key) sort(column, first());
      paint();
      repaint();
    });
    paint();
    var scroller = table.parentNode;
    scroller.parentNode.insertBefore(head, scroller);
  }

  function sort(key, direction) {
    sorted = { key: key, direction: direction };
    api.sort(key, direction);
    if (number === 3) repaint();
  }

  function breakable(node, domain) {
    node.textContent = "";
    var parts = domain.split(/(?<=[.])/);
    for (var i = 0; i < parts.length; i++) {
      if (i) node.appendChild(document.createElement("wbr"));
      node.appendChild(document.createTextNode(parts[i]));
    }
  }

  function buildPanel() {
    var button = document.getElementById("clp-v-options");
    var panel = document.getElementById("clp-v-panel");
    var order = document.getElementById("clp-v-sort");
    var picker = document.getElementById("clp-tweaks-type");
    if (!button || !panel || !order) return;
    order.appendChild(make("option", "", "Domain")).value = "";
    for (var i = 0; i < KEYS.length; i++) if (has(KEYS[i][0])) order.appendChild(make("option", "", KEYS[i][2])).value = KEYS[i][0];
    order.addEventListener("change", function () {
      var entry = KEYS.filter(function (item) { return item[0] === order.value; })[0];
      sort(order.value, entry ? entry[3] : "asc");
    });
    function show(on) {
      panel.classList.toggle("is-open", on);
      button.setAttribute("aria-expanded", String(on));
    }
    button.addEventListener("click", function () { show(!panel.classList.contains("is-open")); });
    document.addEventListener("click", function (event) {
      if (!panel.contains(event.target) && !button.contains(event.target)) show(false);
    });
    document.addEventListener("keydown", function (event) {
      if (event.key !== "Escape" || !panel.classList.contains("is-open")) return;
      show(false);
      button.focus();
    });
    picker.addEventListener("change", function () { button.classList.toggle("is-filtered", number !== 4 && picker.value !== ""); });
  }

  function repaint(some) {
    var list = some || rows;
    for (var i = 0; i < list.length; i++) paintRow(list[i]);
    arrange();
    paintChips();
  }

  for (var r = 0; r < rows.length; r++) {
    breakable(rows[r].el.querySelector(".clp-tweaks-domain > a"), rows[r].domain);
    paintRow(rows[r]);
  }
  wide.addEventListener("change", arrange);
  return {
    ready: function () { if (number === 2) buildHead(); buildPanel(); repaint(); },
    repaint: repaint,
    filtered: function () { arrange(); paintChips(); },
    allows: function (row) { return chip !== "!check" || toCheck(row); }
  };
}
