
(function () {
  // Started here rather than inside the handler below, so the request is in
  // flight while the browser is still parsing the table it describes.
  var wanted = panel();
  function panel() {
    return fetch("ADDON_URL/api/panel", {
      credentials: "same-origin",
      headers: { Accept: "application/json" }
    })
      .then(function (response) { return response.ok ? response.json() : null; })
      .catch(function () { return null; });
  }

  // --- which columns are on ---------------------------------------------
  //
  // A phone has room for two values beside each other, and which two is a
  // question about this screen rather than about the box: the answer is kept
  // per browser, and a narrow screen keeps a different one from a wide one, so
  // a desktop losing the runtime column is not a phone's decision. What a
  // column costs is the same either way -- every one of them is in the reply
  // the table is painted from already.
  var COLUMNS = [
    { key: "user", label: "Site user", wide: true, narrow: false, native: 2 },
    { key: "app", label: "Application", wide: true, narrow: false, native: 3 },
    { key: "ssl", label: "SSL", wide: true, narrow: true },
    { key: "runtime", label: "Runtime", wide: true, narrow: false },
    { key: "disk", label: "Disk", wide: true, narrow: true },
    { key: "created", label: "Created", wide: false, narrow: false },
    { key: "cloudflare", label: "Cloudflare", wide: false, narrow: false },
    { key: "varnish", label: "Varnish", wide: false, narrow: false }
  ];
  // The narrow column set belongs to the cards; without them a narrow screen
  // keeps the desktop table, and its columns. A phone's desktop mode has no
  // cards either: the block switched their sheets off before the table.
  var desktopSite = document.documentElement.classList.contains("clp-tweaks-desktop-site");
  var NARROW_QUERY = SITES_MOBILE_JSON && !desktopSite ? "(max-width: 1100px)" : "not all";
  var COLUMNS_ON = SITES_TABLE_JSON;
  // The tab's copy of the last reply; see start(). Panel Tweaks' own preview
  // is where the switches change, so it draws from each reply and keeps no copy.
  var PANEL_KEY = SITES_PREVIEW_JSON ? null : "clp_tweaks_panel";
  var columnStyle = null;
  var tagged = false;
  var chosen = {};

  function narrowNow() {
    return Boolean(window.matchMedia && window.matchMedia(NARROW_QUERY).matches);
  }

  function storeKey(narrow) {
    return narrow ? "clp_tweaks_columns_narrow" : "clp_tweaks_columns_wide";
  }

  // The defaults are what a column is worth on a screen that size, and only the
  // keys somebody moved are stored, so a column added by a later release
  // arrives at its own default rather than switched off by an old answer.
  function readChoice(narrow) {
    var picked = {};
    for (var i = 0; i < COLUMNS.length; i++) {
      picked[COLUMNS[i].key] = narrow ? COLUMNS[i].narrow : COLUMNS[i].wide;
    }
    try {
      var saved = JSON.parse(window.localStorage.getItem(storeKey(narrow)) || "{}");
      for (var key in saved) {
        if (Object.prototype.hasOwnProperty.call(picked, key)) picked[key] = saved[key] === true;
      }
    } catch (e) {}
    return picked;
  }

  function writeChoice(narrow, picked) {
    try {
      window.localStorage.setItem(storeKey(narrow), JSON.stringify(picked));
    } catch (e) {}
  }

  // One rule sheet rather than an attribute on every cell: this runs while the
  // browser is still parsing the table, so a column that is off is never
  // painted at all. Until the cells are named, the panel's own two are hidden
  // by their position, which is the only thing about them known this early; the
  // sheet is written again without those rules as soon as they are named.
  function paintColumns(picked) {
    var css = "";
    for (var i = 0; i < COLUMNS.length; i++) {
      var column = COLUMNS[i];
      if (picked[column.key] !== false) continue;
      css += 'table.table-sites [data-col="' + column.key + '"] { display: none !important; }\n';
      if (!tagged && column.native) {
        css += "table.table-sites tr > :nth-child(" + column.native + ") { display: none !important; }\n";
      }
    }
    if (!columnStyle) {
      columnStyle = document.createElement("style");
      (document.head || document.documentElement).appendChild(columnStyle);
    }
    columnStyle.textContent = css;
  }

  if (COLUMNS_ON) {
    chosen = readChoice(narrowNow());
    paintColumns(chosen);
  }

  // The switch as the reply has it, which a page rendered before it moved does
  // not: off gives the panel's own columns back, on starts from this browser's.
  function columnsFollow(on) {
    if (!on) {
      if (columnStyle) columnStyle.remove();
      columnStyle = null;
      chosen = {};
    } else if (!columnStyle) {
      chosen = readChoice(narrowNow());
      tagged = true;
      paintColumns(chosen);
    }
  }

  function start() {
    var table = document.querySelector("table.table-sites");
    var tbody = table && table.querySelector("tbody");
    var toolbar = document.getElementById("clp-tweaks-toolbar");
    if (!table || !tbody || !toolbar) {
      // A page whose markup this no longer recognises keeps its own action
      // links, rather than losing them to a menu that will never be built.
      document.documentElement.classList.remove("clp-tweaks-menu");
      if (toolbar) toolbar.hidden = true;
      return;
    }

    var rows = [];
    function noToolbar() { toolbar.hidden = true; }
    var bodyRows = tbody.querySelectorAll("tr");
    for (var r = 0; r < bodyRows.length; r++) {
      var row = bodyRows[r];
      var link = row.querySelector("td a");
      var domain = link ? link.textContent.trim() : "";
      if (!domain) continue;
      rows.push({ el: row, domain: domain, site: null });
    }
    if (rows.length === 0) return noToolbar();

    table.classList.add("clp-tweaks-table");
    scroll(table);
    labelNativeCells(rows);
    copyDetails(rows);
    if (COLUMNS_ON) {
      tagged = true;
      paintColumns(chosen);
    }
    placeTypes(rows);
    var pendingTypePlacement = null;
    window.addEventListener("resize", function () {
      if (pendingTypePlacement) cancelAnimationFrame(pendingTypePlacement);
      pendingTypePlacement = requestAnimationFrame(function () {
        pendingTypePlacement = null;
        placeTypes(rows);
      });
    });
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(function () { placeTypes(rows); });
    if (document.documentElement.classList.contains("clp-tweaks-menu")) buildMenus(rows);
    var ordered = rows;
    var sortTo = function () {};
    var variant = typeof clpSitesVariant === "function" ? clpSitesVariant(SITES_VARIANT_JSON, table, rows, {
      chosen: function () { return chosen; },
      ordered: function () { return ordered; },
      sort: function (key, direction) { sortTo(key, direction); },
      standIn: isStandIn,
      application: function (row) { return applicationName(row.site); }
    }) : null;

    // A certificate ssl.client.js installed after creating the site.
    window.addEventListener("clp-addons:ssl-installed", function (event) {
      wanted.then(panel).then(function (payload) {
        var sites = payload && payload.ok === true && payload.data ? payload.data.sites : [];
        for (var i = 0; i < rows.length; i++) {
          var current = rows[i].el.querySelector('td[data-col="ssl"]');
          if (rows[i].domain !== event.detail || !rows[i].site || !current) continue;
          for (var s = 0; s < sites.length; s++) {
            if (sites[s].domain === event.detail) rows[i].site.certificate = sites[s].certificate;
          }
          current.replaceWith(sslCell(rows[i].site));
          copyDetails([rows[i]]);
          placeTypes([rows[i]]);
          if (variant) variant.repaint([rows[i]]);
        }
      });
    });

    // The reply comes after the page is first drawn, so the table was drawn as
    // the panel's and redrawn with these columns a frame later. The tab keeps
    // the last reply, cut to the sites it showed, and a table of the same
    // sites is drawn from it before the first paint; the reply then corrects
    // whatever has changed since. Another account's table, or another set of
    // sites, is not drawn from it.
    // Drawn from at the end of start(), once the tables below are assigned;
    // the reply is never handled before then.
    var shown = null;
    // Signing out leaves the tab, so it leaves nothing of the account in it.
    document.addEventListener("click", function (event) {
      var link = event.target && event.target.closest ? event.target.closest('a[href$="/logout"]') : null;
      if (link) forgetPanel();
    });
    wanted.then(function (payload) {
      if (!payload || payload.ok !== true || !payload.data) {
        forgetPanel();
        return shown ? undefined : noToolbar();
      }
      var fresh = cutToRows(payload.data, rows);
      storePanel(fresh);
      if (!shown) return apply(fresh, rows);
      if (JSON.stringify(fresh) === JSON.stringify(shown)) return;
      var was = shown.tweaks || {};
      var now = fresh.tweaks || {};
      // Other switches mean other columns and toolbar: the page is drawn again
      // from the copy just stored, which has them. The facts in the cells are
      // corrected in place.
      if (Boolean(was.sitesTable) === Boolean(now.sitesTable) && Boolean(was.diskUsage) === Boolean(now.diskUsage)) {
        refresh(fresh, rows);
      } else {
        window.location.reload();
      }
    });

    function cutToRows(data, rows) {
      var wantedDomains = {};
      for (var i = 0; i < rows.length; i++) wantedDomains[rows[i].domain] = true;
      var sites = [];
      for (var s = 0; s < (data.sites || []).length; s++) {
        if (wantedDomains[data.sites[s].domain]) sites.push(data.sites[s]);
      }
      return { tweaks: data.tweaks || {}, sites: sites, redirectsUrl: data.redirectsUrl || null };
    }

    function storedPanel(rows) {
      var stored = null;
      if (!PANEL_KEY) return null;
      try { stored = JSON.parse(window.sessionStorage.getItem(PANEL_KEY) || "null"); } catch (error) { return null; }
      if (!stored || !stored.tweaks || !stored.sites || stored.sites.length !== rows.length) return null;
      // Saving a switch on the addon's page, in any tab, moves the revision
      // every tab shares, and a copy taken before it would draw the old
      // switches' columns and toolbar.
      if (stored.rev !== switchesRevision()) return null;
      var have = {};
      for (var s = 0; s < stored.sites.length; s++) have[stored.sites[s].domain] = true;
      for (var r = 0; r < rows.length; r++) if (!have[rows[r].domain]) return null;
      // As cutToRows() gives it, so a reply with nothing new compares equal.
      return { tweaks: stored.tweaks, sites: stored.sites, redirectsUrl: stored.redirectsUrl || null };
    }

    function switchesRevision() {
      try { return window.localStorage.getItem("clp_tweaks_rev") || ""; } catch (error) { return ""; }
    }

    function storePanel(data) {
      var copy = { rev: switchesRevision(), tweaks: data.tweaks, sites: data.sites, redirectsUrl: data.redirectsUrl };
      if (PANEL_KEY) try { window.sessionStorage.setItem(PANEL_KEY, JSON.stringify(copy)); } catch (error) {}
    }

    function forgetPanel() {
      if (PANEL_KEY) try { window.sessionStorage.removeItem(PANEL_KEY); } catch (error) {}
    }

    // The same cells, built again from the reply, where the stored copy had
    // them; the columns, toolbar and menus stay as they were built.
    function refresh(data, rows) {
      redirectsUrl = data.redirectsUrl;
      var byDomain = {};
      for (var i = 0; i < data.sites.length; i++) byDomain[data.sites[i].domain] = data.sites[i];
      for (var r = 0; r < rows.length; r++) {
        var row = rows[r];
        row.site = byDomain[row.domain] || null;
        var builders = {
          ssl: function () { return sslCell(row.site, row.domain); },
          runtime: function () { return runtimeCell(row.site); },
          disk: function () { return diskCell(row.site); },
          created: function () { return createdCell(row.site); },
          cloudflare: function () { return switchCell("Cloudflare", "cloudflare", row.site && row.site.cloudflareOnly); },
          varnish: function () { return switchCell("Varnish", "varnish", row.site && row.site.varnish); }
        };
        for (var key in builders) {
          var current = row.el.querySelector('td[data-col="' + key + '"]');
          if (current) current.replaceWith(builders[key]());
        }
      }
      nameApplications(rows);
      copyDetails(rows);
      placeTypes(rows);
      if (variant) variant.repaint();
      // The applications, the search and the sort chosen so far follow the new cells.
      if (refilter) refilter();
      if (resort) resort();
    }

    var refilter = null;
    var resort = null;
    var appHeading;
    var redirectsUrl = null;

    function apply(data, rows) {
      var tweaks = data.tweaks || {};
      redirectsUrl = data.redirectsUrl;
      var byDomain = {};
      for (var i = 0; i < data.sites.length; i++) byDomain[data.sites[i].domain] = data.sites[i];
      for (var r = 0; r < rows.length; r++) rows[r].site = byDomain[rows[r].domain] || null;

      nameApplications(rows);
      columnsFollow(Boolean(tweaks.sitesTable));
      var appHead = table.querySelector('thead th[data-col="app"]');
      if (appHead) appHead.textContent = tweaks.sitesTable ? "Application" : appHeading;
      if (!tweaks.sitesTable) { placeTypes(rows); return noToolbar(); }
      addColumns(rows, Boolean(tweaks.diskUsage));
      copyDetails(rows);
      placeTypes(rows);
      addCount(rows);
      buildToolbar(rows);
      buildColumnPicker(Boolean(tweaks.diskUsage));
      buildDownload(rows, Boolean(tweaks.diskUsage));
      makeSortable(rows);
      if (variant) variant.ready();
    }

    // The added columns can outgrow the panel's fixed-width container, and a
    // table that pushes the page sideways takes the heading and the toolbar
    // with it. Scrolling the table alone keeps everything else where it is.
    function scroll(table) {
      var scroller = document.createElement("div");
      scroller.className = "clp-tweaks-scroll";
      table.parentNode.insertBefore(scroller, table);
      scroller.appendChild(table);
    }

    // --- the panel's own four columns ------------------------------------

    function headings() {
      var cells = table.querySelectorAll("thead th");
      var labels = [];
      for (var i = 0; i < cells.length; i++) labels.push(cells[i].textContent.trim());
      return labels;
    }

    // Done before the data arrives, because it needs nothing but the document:
    // a phone gets its labelled cards on the first paint rather than on the
    // reply. The third column is the panel's own App column.
    function labelNativeCells(rows) {
      var labels = headings();
      var heads = table.querySelectorAll("thead th");
      // The panel's own two middle columns answer to the picker as well, so
      // they are named here with the keys it knows them by. The third is headed
      // Application rather than the panel's own App, which is what the picker calls
      // it, and on a phone it is the tag beside the hostname.
      if (heads[1]) heads[1].setAttribute("data-col", "user");
      if (heads[2]) {
        heads[2].setAttribute("data-col", "app");
        appHeading = heads[2].textContent;
        if (COLUMNS_ON) heads[2].textContent = "Application";
      }
      for (var i = 0; i < rows.length; i++) {
        var cells = rows[i].el.children;
        for (var c = 0; c < cells.length && c < labels.length; c++) {
          if (c === 0) cells[c].classList.add("clp-tweaks-domain");
          else if (c === cells.length - 1) cells[c].classList.add("clp-tweaks-actions");
          else if (c === 2) { cells[c].classList.add("clp-tweaks-type"); cells[c].setAttribute("data-col", "app"); }
          else {
            cells[c].setAttribute("data-label", labels[c]);
            if (c === 1) cells[c].setAttribute("data-col", "user");
          }
        }
        // Keep the native column for the desktop table. The mobile copy moves
        // between the hostname and a detail heading without moving either.
        if (!cells[2]) continue;
        var tag = document.createElement("span");
        tag.className = "clp-tweaks-mobile-type";
        tag.setAttribute("data-col", "app");
        tag.textContent = cells[2].textContent;
        cells[0].appendChild(tag);
      }
    }

    // A single mobile group keeps the detail columns aligned across the full
    // card width. Copy only data; the hostname link and controls stay live.
    function copyDetails(rows) {
      for (var i = 0; i < rows.length; i++) {
        var domain = rows[i].el.querySelector(".clp-tweaks-domain");
        var group = domain.querySelector(".clp-tweaks-details");
        var tag = domain.querySelector(".clp-tweaks-mobile-type");
        if (!group) {
          group = document.createElement("div");
          group.className = "clp-tweaks-details";
          domain.appendChild(group);
        }
        // A previous placement may have put Application inside a heading that is
        // about to be rebuilt.
        if (tag && group.contains(tag)) domain.insertBefore(tag, group);
        group.textContent = "";
        var cells = rows[i].el.querySelectorAll("td[data-label]");
        for (var c = 0; c < cells.length; c++) {
          var copy = document.createElement("div");
          copy.className = cells[c].className;
          copy.setAttribute("data-label", cells[c].getAttribute("data-label"));
          copy.setAttribute("data-col", cells[c].getAttribute("data-col"));
          if (cells[c].title) copy.title = cells[c].title;
          var heading = document.createElement("div");
          heading.className = "clp-tweaks-detail-heading";
          var label = document.createElement("span");
          label.className = "clp-tweaks-detail-label";
          label.textContent = cells[c].getAttribute("data-label");
          heading.appendChild(label);
          copy.appendChild(heading);
          var value = document.createElement("div");
          value.className = "clp-tweaks-detail-value";
          for (var n = 0; n < cells[c].childNodes.length; n++) value.appendChild(cells[c].childNodes[n].cloneNode(true));
          copy.appendChild(value);
          group.appendChild(copy);
        }
      }
    }

    // Application never receives a width and never makes the hostname or metadata
    // columns narrower. It uses the hostname row only when both full values fit
    // there; otherwise it moves into the spare end of the right detail heading.
    // Every row is reset, then measured, then written, so the page is laid out
    // once rather than once a row. A wide screen shows no such label, and a row
    // never placed is already as it wants it.
    function placeTypes(rows) {
      var narrow = narrowNow();
      var items = [];
      for (var i = 0; i < rows.length; i++) {
        if (!narrow && !rows[i].placed) continue;
        var domain = rows[i].el.querySelector(".clp-tweaks-domain");
        var host = domain && domain.querySelector("a");
        var tag = domain && domain.querySelector(".clp-tweaks-mobile-type");
        var group = domain && domain.querySelector(".clp-tweaks-details");
        if (!domain || !host || !tag || !group) continue;
        domain.classList.remove("clp-tweaks-type-at-host");
        domain.classList.remove("clp-tweaks-type-beside-last-host-line");
        tag.classList.remove("clp-tweaks-type-in-empty-field");
        domain.insertBefore(tag, group);
        tag.title = tag.textContent.trim();
        rows[i].placed = narrow;
        if (narrow) items.push({ domain: domain, host: host, tag: tag, group: group });
      }

      for (var m = 0; m < items.length; m++) measure(items[m]);
      for (var w = 0; w < items.length; w++) write(items[w]);

      function measure(item) {
        if (window.getComputedStyle(item.tag).display === "none") return;
        item.shown = true;
        var domain = item.domain;
        var range = document.createRange();
        range.selectNodeContents(item.host);
        var lines = range.getClientRects();
        var hostWidth = lines.length === 1 ? lines[0].width : Infinity;
        var tagWidth = item.tag.getBoundingClientRect().width;
        item.atHost = hostWidth + tagWidth + 4 <= domain.clientWidth;
        if (item.atHost) return;
        var domainRect = domain.getBoundingClientRect();
        item.besideLastLine = lines.length === 2 && lines[1].right + 4 <= domainRect.right - tagWidth;
        item.visible = [];
        var fields = item.group.children;
        for (var f = 0; f < fields.length; f++) {
          if (fields[f].getClientRects().length) item.visible.push(fields[f]);
        }
      }

      function write(item) {
        if (!item.shown) return;
        var visible = item.visible;
        var tag = item.tag;
        if (item.atHost) {
          item.domain.classList.add("clp-tweaks-type-at-host");
          return;
        }
        if (item.besideLastLine) item.domain.classList.add("clp-tweaks-type-beside-last-host-line");
        if (visible.length > 1) {
          var heading = visible[1].querySelector(".clp-tweaks-detail-heading");
          if (heading) heading.appendChild(tag);
        } else {
          tag.classList.add("clp-tweaks-type-in-empty-field");
          item.group.appendChild(tag);
        }
      }
    }

    var APPLICATION_NAMES = APPLICATION_LABELS_JSON;

    function applicationName(site) {
      if (!site) return "";
      var name = (site.application || "").trim();
      if (!name) return (site.type || "").trim();
      return APPLICATION_NAMES[name] || name;
    }

    // CloudPanel prints the site's type here, uppercased, so a WordPress reads
    // as PHP and a reverse proxy as REVERSE-PROXY. The application it recorded
    // is both more use and what the filter beside the table offers.
    function nameApplications(rows) {
      for (var i = 0; i < rows.length; i++) {
        var cell = rows[i].el.children[2];
        var name = applicationName(rows[i].site);
        if (cell && name) cell.textContent = name;
        var tag = rows[i].el.querySelector(".clp-tweaks-mobile-type");
        if (tag && name) tag.textContent = name;
      }
    }

    // --- the columns this addon adds -------------------------------------

    function header(label, key, numeric) {
      var th = document.createElement("th");
      th.textContent = label;
      th.className = "clp-tweaks-sortable";
      th.setAttribute("data-sort", key);
      th.setAttribute("data-col", key);
      if (numeric) th.setAttribute("data-numeric", "1");
      th.setAttribute("scope", "col");
      th.tabIndex = 0;
      return th;
    }

    function cell(label, key) {
      var td = document.createElement("td");
      td.setAttribute("data-label", label);
      td.setAttribute("data-col", key);
      return td;
    }

    function badge(text, tone, title, detail, compact) {
      var link = document.createElement("a");
      link.className = "clp-tweaks-badge clp-tweaks-" + tone;
      if (detail) {
        link.classList.add("clp-tweaks-badge-timed");
        var full = document.createElement("span");
        full.className = "clp-tweaks-badge-full";
        full.textContent = text + " · " + detail;
        link.appendChild(full);
        var short = document.createElement("span");
        short.className = "clp-tweaks-badge-compact";
        short.setAttribute("aria-hidden", "true");
        short.textContent = compact;
        link.appendChild(short);
      } else link.textContent = text;
      if (title) link.title = title;
      return link;
    }

    var CERTIFICATE_NAMES = CERTIFICATE_LABELS_JSON;
    var CERTIFICATE_SHORT_NAMES = CERTIFICATE_SHORT_LABELS_JSON;
    var SELF_SIGNED = SELF_SIGNED_JSON;

    function certificateName(type) {
      return CERTIFICATE_NAMES[String(type || "").trim()] || (type ? String(type) : "Certificate");
    }

    function shortCertificateName(type) {
      return CERTIFICATE_SHORT_NAMES[String(type || "").trim()] || "";
    }

    function daysUntil(value) {
      if (!value) return null;
      var at = Date.parse(String(value).replace(" ", "T") + "Z");
      if (isNaN(at)) at = Date.parse(value);
      if (isNaN(at)) return null;
      return Math.floor((at - Date.now()) / 86400000);
    }

    // CloudPanel gives every new site a self-signed certificate, so reporting
    // that as covered would mark the whole fleet green. It is named as the
    // placeholder it is; only a certificate a browser accepts counts down. An
    // origin certificate runs for years rather than months, and a four-digit
    // day count reads as noise, so a long one counts down in years.
    function sslCell(site, domain) {
      var td = cell("SSL", "ssl");
      function show(link, value) {
        link.href = "/site/" + encodeURIComponent(domain) + "/certificates";
        td.appendChild(link);
        td.setAttribute("data-value", value);
        return td;
      }
      if (!site || !site.certificate) return show(badge("None", "none"), "0");
      // An imported certificate arrives with the name it was issued under,
      // which is the only one the panel's own wording cannot tell apart.
      var name = site.certificate.issuer || certificateName(site.certificate.type);
      if (String(site.certificate.type) === SELF_SIGNED) {
        return show(badge(name, "none", site.certificate.expiresAt || ""), "1");
      }
      var left = daysUntil(site.certificate.expiresAt);
      var tone = left !== null && left < 14 ? "warn" : "ok";
      var counted = left < 0 ? "expired" : left >= 730 ? Math.floor(left / 365) + "y" : left + "d";
      var note = left === null ? "" : left < 0 ? "expired" : counted + " left";
      var short = site.certificate.issuer || shortCertificateName(site.certificate.type);
      return show(badge(name, tone, site.certificate.expiresAt || "", note,
        short ? short + " · " + counted : counted), String(left === null ? 2 : left + 100000));
    }

    function runtimeCell(site) {
      var td = cell("Runtime", "runtime");
      var text = site && site.runtime ? site.runtime : "";
      if (text) {
        td.textContent = text;
      } else {
        td.textContent = "—";
        td.className += " clp-tweaks-muted";
      }
      td.setAttribute("data-value", text);
      return td;
    }

    var UNITS = ["B", "KB", "MB", "GB", "TB"];

    function humanBytes(bytes) {
      var size = Number(bytes) || 0;
      var unit = 0;
      while (size >= 1024 && unit < UNITS.length - 1) {
        size = size / 1024;
        unit++;
      }
      return (unit === 0 ? size : size < 10 ? size.toFixed(1) : Math.round(size)) + " " + UNITS[unit];
    }

    function diskCell(site) {
      var td = cell("Disk", "disk");
      td.className += " clp-tweaks-size";
      var disk = site && site.disk;
      if (!disk) {
        td.textContent = "—";
        td.className += " clp-tweaks-muted";
        td.title = "Not measured yet. Use Measure now, or wait for the next scheduled sweep.";
        td.setAttribute("data-value", "-1");
        return td;
      }
      var total = (Number(disk.bytes) || 0) + (Number(disk.databaseBytes) || 0);
      td.textContent = humanBytes(total);
      td.title = "Files " + humanBytes(disk.bytes) +
        (disk.databaseBytes ? " · databases " + humanBytes(disk.databaseBytes) : "") +
        " · measured " + new Date(disk.measuredAt).toLocaleString();
      td.setAttribute("data-value", String(total));
      return td;
    }

    // CloudPanel writes its timestamps in UTC without saying so, the way
    // SQLite does: "2026-09-10 09:30:00". The cell shows the date in the
    // reader's own zone and sorts on the instant behind it.
    function createdAtOf(site) {
      if (!site || !site.createdAt) return NaN;
      var at = Date.parse(String(site.createdAt).replace(" ", "T") + "Z");
      return isNaN(at) ? Date.parse(site.createdAt) : at;
    }

    function createdCell(site) {
      var td = cell("Created", "created");
      var at = createdAtOf(site);
      if (isNaN(at)) {
        td.textContent = "—";
        td.className += " clp-tweaks-muted";
        td.setAttribute("data-value", "0");
        return td;
      }
      td.textContent = new Date(at).toLocaleDateString();
      td.title = new Date(at).toLocaleString();
      td.setAttribute("data-value", String(at));
      return td;
    }

    // Two of the panel's own per-site switches. They are modes rather than
    // problems, so neither is coloured as one: what an operator wants from a
    // column of them is to see which sites are unlike the rest.
    function switchCell(label, key, on) {
      var td = cell(label, key);
      if (on) {
        td.textContent = "On";
        td.setAttribute("data-value", "1");
        return td;
      }
      td.textContent = "—";
      td.className += " clp-tweaks-muted";
      td.setAttribute("data-value", "0");
      return td;
    }

    // Every column is built for every row, whether or not it is switched on:
    // what hides one is a rule keyed on its name, so the picker turns a column
    // back on without the table being built again.
    function addColumns(rows, withDisk) {
      var headRow = table.querySelector("thead tr");
      var actionHead = headRow ? headRow.lastElementChild : null;
      if (!headRow || !actionHead) return;
      headRow.insertBefore(header("SSL", "ssl", true), actionHead);
      headRow.insertBefore(header("Runtime", "runtime", false), actionHead);
      if (withDisk) headRow.insertBefore(header("Disk", "disk", true), actionHead);
      headRow.insertBefore(header("Created", "created", true), actionHead);
      headRow.insertBefore(header("Cloudflare", "cloudflare", true), actionHead);
      headRow.insertBefore(header("Varnish", "varnish", true), actionHead);

      for (var i = 0; i < rows.length; i++) {
        var row = rows[i];
        var actionCell = row.el.lastElementChild;
        row.el.insertBefore(sslCell(row.site, row.domain), actionCell);
        row.el.insertBefore(runtimeCell(row.site), actionCell);
        if (withDisk) row.el.insertBefore(diskCell(row.site), actionCell);
        row.el.insertBefore(createdCell(row.site), actionCell);
        row.el.insertBefore(switchCell("Cloudflare", "cloudflare", row.site && row.site.cloudflareOnly), actionCell);
        row.el.insertBefore(switchCell("Varnish", "varnish", row.site && row.site.varnish), actionCell);
      }
    }

    // --- the column picker -------------------------------------------------

    // Checking a box is not a submission: it paints the table again and is
    // remembered for this browser, so the menu stays open for the next one.
    // Closing it is the button again, a click outside it, or Escape.
    function buildColumnPicker(withDisk) {
      var holder = document.getElementById("clp-tweaks-columns");
      var button = document.getElementById("clp-tweaks-columns-button");
      var menu = document.getElementById("clp-tweaks-columns-menu");
      if (!holder || !button || !menu) return;

      var count = document.getElementById("clp-tweaks-columns-count");
      var boxes = [];
      // Domain and Action are always shown; they are listed so the menu
      // accounts for every column, but cannot be turned off.
      function locked(text) {
        var label = document.createElement("label");
        label.className = "clp-tweaks-locked";
        label.title = text + " is always shown";
        var box = document.createElement("input");
        box.type = "checkbox";
        box.checked = true;
        box.disabled = true;
        label.appendChild(box);
        label.appendChild(document.createTextNode(text));
        return label;
      }
      menu.appendChild(locked("Domain"));
      for (var i = 0; i < COLUMNS.length; i++) {
        var column = COLUMNS[i];
        if (column.key === "disk" && !withDisk) continue;
        var label = document.createElement("label");
        var box = document.createElement("input");
        box.type = "checkbox";
        box.checked = chosen[column.key] !== false;
        box.setAttribute("data-column", column.key);
        label.appendChild(box);
        label.appendChild(document.createTextNode(column.label));
        menu.appendChild(label);
        boxes.push(box);
        bindBox(box, column.key);
      }
      menu.appendChild(locked("Action"));
      var reset = document.createElement("button");
      reset.type = "button";
      reset.className = "clp-tweaks-columns-reset";
      reset.textContent = "Reset to default";
      menu.appendChild(reset);
      // The default is the screen's, as for a browser that never chose.
      reset.addEventListener("click", function () {
        var narrow = narrowNow();
        try { window.localStorage.removeItem(storeKey(narrow)); } catch (e) {}
        repaint(readChoice(narrow));
      });

      function paintCount() {
        if (!count) return;
        var on = 0;
        for (var b = 0; b < boxes.length; b++) if (boxes[b].checked) on++;
        count.textContent = on + "/" + boxes.length;
        button.setAttribute("aria-label", "Columns, " + on + " of " + boxes.length + " shown");
      }
      paintCount();

      function repaint(picked) {
        chosen = picked;
        for (var b = 0; b < boxes.length; b++) {
          boxes[b].checked = chosen[boxes[b].getAttribute("data-column")] !== false;
        }
        paintColumns(chosen);
        placeTypes(rows);
        paintCount();
        if (variant) variant.repaint();
      }

      function bindBox(box, key) {
        box.addEventListener("change", function () {
          chosen[key] = box.checked;
          writeChoice(narrowNow(), chosen);
          paintColumns(chosen);
          placeTypes(rows);
          paintCount();
          if (variant) variant.repaint();
        });
      }

      function close() {
        menu.hidden = true;
        button.setAttribute("aria-expanded", "false");
      }

      button.addEventListener("click", function (event) {
        event.preventDefault();
        event.stopPropagation();
        var open = !menu.hidden;
        menu.hidden = open;
        button.setAttribute("aria-expanded", open ? "false" : "true");
      });
      document.addEventListener("click", function (event) {
        if (!menu.hidden && !holder.contains(event.target)) close();
      });
      document.addEventListener("keydown", function (event) {
        if (event.key !== "Escape" && event.key !== "Esc") return;
        if (menu.hidden) return;
        // Taken back only from inside the menu, so Escape pressed elsewhere on
        // the page does not pull focus to this button.
        var inside = holder.contains(document.activeElement);
        close();
        if (inside) button.focus();
      });

      // A window dragged across the breakpoint is a different screen with a
      // different answer, so the other one is read back and the boxes follow.
      if (window.matchMedia) {
        var query = window.matchMedia(NARROW_QUERY);
        var moved = function () { repaint(readChoice(query.matches)); };
        if (query.addEventListener) query.addEventListener("change", moved);
        else if (query.addListener) query.addListener(moved);
      }

      holder.hidden = false;
    }

    // --- the download ------------------------------------------------------

    // The sites the search and the filter leave, in the order the table is
    // sorted, with every column whether or not it is shown: a spreadsheet is
    // where an operator picks columns. Values are as the panel recorded them --
    // UTC timestamps and bytes -- rather than as a cell paints them. A value a
    // spreadsheet would read as a formula is quoted as text, because every one
    // of them came out of somebody's database.
    function buildDownload(rows, withDisk) {
      var button = document.getElementById("clp-tweaks-download");
      if (!button) return;

      function field(value) {
        var text = value === null || value === undefined ? "" : String(value);
        if (/^[=+\-@\t\r]/.test(text)) text = "'" + text;
        return '"' + text.replace(/"/g, '""') + '"';
      }

      function csv() {
        var head = ["Domain", "Site user", "Application", "Runtime", "SSL", "SSL expires (UTC)"];
        if (withDisk) head.push("Files (bytes)", "Databases (bytes)", "Measured at");
        head.push("Created (UTC)", "Cloudflare only", "Varnish");
        var lines = [head.map(field).join(",")];
        var shown = rows.filter(function (row) { return !row.el.hidden; }).sort(function (a, b) {
          return a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
        });
        for (var i = 0; i < shown.length; i++) {
          var row = shown[i];
          var site = row.site;
          var certificate = site && site.certificate;
          var disk = site && site.disk;
          var line = [
            row.domain,
            site ? site.user : "",
            applicationName(site),
            site ? site.runtime : "",
            certificate ? certificate.issuer || certificateName(certificate.type) : "None",
            certificate ? certificate.expiresAt : ""
          ];
          if (withDisk) {
            line.push(disk ? Number(disk.bytes) || 0 : "", disk ? Number(disk.databaseBytes) || 0 : "",
              disk ? disk.measuredAt : "");
          }
          line.push(site ? site.createdAt : "", site && site.cloudflareOnly ? "yes" : "no",
            site && site.varnish ? "yes" : "no");
          lines.push(line.map(field).join(","));
        }
        // The byte-order mark is what makes Excel read the file as UTF-8.
        return "﻿" + lines.join("\r\n") + "\r\n";
      }

      button.addEventListener("click", function () {
        var url = URL.createObjectURL(new Blob([csv()], { type: "text/csv;charset=utf-8" }));
        var link = document.createElement("a");
        link.href = url;
        link.download = "sites-" + location.hostname + "-" + new Date().toISOString().slice(0, 10) + ".csv";
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
      });
      button.hidden = false;
    }


    // --- the row menu ------------------------------------------------------

    // The list is put in the body and positioned against the button, because
    // the cell it came from is inside a scroller that would clip it. Every way
    // out of a menu closes it: the button again, a click anywhere else, Escape,
    // a scroll, a resize, or the focus leaving it.
    function buildMenus(rows) {
      var open = null;

      function close() {
        if (!open) return;
        open.list.hidden = true;
        open.button.setAttribute("aria-expanded", "false");
        open = null;
      }

      function place(entry) {
        var rect = entry.button.getBoundingClientRect();
        var list = entry.list;
        list.hidden = false;
        var width = list.offsetWidth;
        var height = list.offsetHeight;
        var room = document.documentElement.clientWidth;
        var left = Math.max(8, Math.min(rect.right - width, room - width - 8));
        var top = rect.bottom + 4;
        if (top + height > window.innerHeight - 8) top = Math.max(8, rect.top - height - 4);
        list.style.left = left + "px";
        list.style.top = top + "px";
      }

      function build(row) {
        var cellEl = row.el.lastElementChild;
        if (!cellEl) return;
        var found = cellEl.querySelectorAll("a, button");
        if (found.length === 0) return;
        // The panel's own actions first, then what the addons added, then the
        // ones an addon thought too rare for a link in the row at all --
        // whatever order the templates were patched in.
        var native = [];
        var added = [];
        var rare = [];
        for (var f = 0; f < found.length; f++) {
          var link = found[f];
          if (link.classList.contains("MENU_ONLY_CLASS")) rare.push(link);
          else if (link.classList.contains("ROW_ACTION_CLASS")) added.push(link);
          else native.push(link);
        }
        var actions = native.concat(added, rare);

        var list = document.createElement("div");
        list.className = "ROW_MENU_CLASS";
        list.hidden = true;
        for (var i = 0; i < actions.length; i++) list.appendChild(actions[i]);
        document.body.appendChild(list);
        row.menu = list;

        var button = document.createElement("button");
        button.type = "button";
        button.className = "clp-tweaks-menu-button";
        button.setAttribute("aria-haspopup", "true");
        button.setAttribute("aria-expanded", "false");
        button.setAttribute("aria-label", "Actions for " + row.domain);
        button.textContent = "⋮";
        cellEl.appendChild(button);

        var entry = { button: button, list: list };
        button.addEventListener("click", function (event) {
          event.preventDefault();
          event.stopPropagation();
          var already = open && open.list === list;
          close();
          if (already) return;
          open = entry;
          button.setAttribute("aria-expanded", "true");
          place(entry);
          var first = list.querySelector("a, button");
          if (first) first.focus();
        });
        // Whatever the operator picked is now under way; the menu has no more
        // to say. The event still reaches the document, where WP Tools' and
        // Terminal's own link listeners wait for it.
        list.addEventListener("click", function () { close(); });
      }

      for (var r = 0; r < rows.length; r++) build(rows[r]);

      document.addEventListener("click", function (event) {
        if (open && !open.list.contains(event.target)) close();
      });
      document.addEventListener("keydown", function (event) {
        if (event.key !== "Escape" && event.key !== "Esc") return;
        if (!open) return;
        // Opening put focus on the first item in the menu, so closing has to
        // hand it back rather than leave it on what is now hidden.
        var opener = open.button;
        close();
        opener.focus();
      });
      document.addEventListener("focusin", function (event) {
        if (open && open.button !== event.target && !open.list.contains(event.target)) close();
      });
      window.addEventListener("resize", close);
      window.addEventListener("scroll", close, true);
    }

    // --- the count beside the heading ------------------------------------

    var counter = null;

    function addCount(rows) {
      var heading = document.querySelector(".page-title h1");
      if (!heading) return;
      var pill = document.createElement("span");
      pill.className = "clp-tweaks-count";
      // Its own box, trimmed to the digits, so they sit in the middle whatever the font.
      counter = document.createElement("span");
      counter.textContent = String(rows.length);
      pill.appendChild(counter);
      heading.appendChild(pill);
      // The count says what the summary would, so that is left to screen readers.
      var summary = document.getElementById("clp-tweaks-summary");
      if (summary) summary.classList.add("clp-tweaks-spoken");
    }

    function paintCount(shown, total) {
      if (counter) counter.textContent = shown === total ? String(total) : shown + " / " + total;
      var summary = document.getElementById("clp-tweaks-summary");
      if (summary) {
        summary.textContent = shown === total
          ? total + (total === 1 ? " site" : " sites")
          : shown + " of " + total + " sites shown";
      }
    }

    // --- search and filter -----------------------------------------------


    function buildToolbar(rows) {
      var search = document.getElementById("clp-tweaks-search");
      var picker = document.getElementById("clp-tweaks-type");
      if (!search || !picker) return;
      // With a mouse, the filter's list is drawn like the Columns menu
      // (sites.css), and it is held at its widest option as the options below
      // arrive; see select-width.client.js, which targets.ts puts ahead of
      // this script.
      clpHoldSelectWidths(picker.parentNode);

      // Again when a reply corrects the cells, keeping the choice while it is still offered.
      function fillKinds() {
        var chosen = picker.value;
        var seen = {};
        var kinds = [];
        for (var i = 0; i < rows.length; i++) {
          var label = applicationName(rows[i].site);
          if (!label || seen[label] || isStandIn(rows[i])) continue;
          seen[label] = true;
          kinds.push(label);
        }
        kinds.sort();
        for (var o = picker.options.length - 1; o >= 0; o--) if (picker.options[o].value) picker.remove(o);
        for (var k = 0; k < kinds.length; k++) {
          var option = document.createElement("option");
          option.value = kinds[k];
          option.textContent = kinds[k];
          picker.appendChild(option);
        }
        picker.value = seen[chosen] ? chosen : "";
      }
      fillKinds();

      var empty = document.createElement("div");
      empty.className = "clp-tweaks-empty";
      empty.textContent = "No site matches that search.";
      empty.hidden = true;
      table.parentNode.insertBefore(empty, table.nextSibling);

      function filter() {
        var needle = search.value.trim().toLowerCase();
        var kind = picker.value;
        var shown = 0;
        var standIns = paintRedirects(rows, redirectsUrl);
        for (var i = 0; i < rows.length; i++) {
          var row = rows[i];
          var haystack = (row.domain + " " + (row.site ? row.site.user + " " + applicationName(row.site) + " " + row.site.runtime : "")).toLowerCase();
          var visible = !isStandIn(row) && (!needle || haystack.indexOf(needle) !== -1) && (!kind || applicationName(row.site) === kind) && (!variant || variant.allows(row));
          row.el.hidden = !visible;
          if (visible) shown++;
        }
        var total = rows.length - standIns;
        empty.textContent = total === 0 ? "No sites besides redirects." : "No site matches that search.";
        empty.hidden = shown !== 0;
        paintCount(shown, total);
        if (variant) variant.filtered();
      }

      search.addEventListener("input", filter);
      picker.addEventListener("change", filter);
      refilter = function () { fillKinds(); filter(); };
      toolbar.hidden = false;
      filter();
    }

    // Redirects' stand-ins are redirects rather than sites, so they are left
    // out of the table and counted in a control that leads to Redirects for an
    // administrator.
    function isStandIn(row) {
      return Boolean(row.site && row.site.standIn);
    }

    function paintRedirects(rows, url) {
      var hidden = 0;
      for (var i = 0; i < rows.length; i++) if (isStandIn(rows[i])) hidden++;
      var control = document.getElementById("clp-tweaks-redirects");
      if (!control) return hidden;
      control.hidden = hidden === 0;
      control.textContent = "Redirects (" + hidden + ")";
      control.title = hidden === 1
        ? "1 stand-in site that only serves a redirect is hidden"
        : hidden + " stand-in sites that only serve redirects are hidden";
      if (url) control.setAttribute("href", url);
      else control.removeAttribute("href");
      return hidden;
    }

    // --- sorting ----------------------------------------------------------

    function sortKey(row, index, numeric) {
      // The hostname cell also carries the mobile type label.
      if (index === 0) return row.domain.toLowerCase();
      var cells = row.el.children;
      var td = cells[index];
      if (!td) return numeric ? 0 : "";
      var raw = td.hasAttribute("data-value") ? td.getAttribute("data-value") : td.textContent.trim();
      return numeric ? Number(raw) || 0 : raw.toLowerCase();
    }

    function makeSortable(rows) {
      var headCells = table.querySelectorAll("thead th");
      var order = {};
      var runs = {};
      sortTo = function (key, direction) { runs[key](direction); };
      for (var i = 0; i < headCells.length; i++) {
        var th = headCells[i];
        if (i === headCells.length - 1) continue;
        if (!th.classList.contains("clp-tweaks-sortable")) {
          th.className += " clp-tweaks-sortable";
          th.tabIndex = 0;
        }
        bind(th, i);
      }

      function bind(th, index) {
        runs[index === 0 ? "" : th.getAttribute("data-col")] = run;
        function run(wantedDirection) {
          var direction = typeof wantedDirection === "string" ? wantedDirection : order[index] === "asc" ? "desc" : "asc";
          order = {};
          order[index] = direction;
          sortBy(direction);
          resort = function () { sortBy(direction); };
        }
        function sortBy(direction) {
          var numeric = th.hasAttribute("data-numeric");
          var sign = direction === "asc" ? 1 : -1;
          var sorted = rows.slice().sort(function (a, b) {
            var left = sortKey(a, index, numeric);
            var right = sortKey(b, index, numeric);
            if (left < right) return -sign;
            if (left > right) return sign;
            return a.domain < b.domain ? -1 : 1;
          });
          ordered = sorted;
          for (var s = 0; s < sorted.length; s++) tbody.appendChild(sorted[s].el);
          for (var h = 0; h < headCells.length; h++) {
            headCells[h].classList.remove("clp-tweaks-asc");
            headCells[h].classList.remove("clp-tweaks-desc");
            headCells[h].removeAttribute("aria-sort");
          }
          th.classList.add(direction === "asc" ? "clp-tweaks-asc" : "clp-tweaks-desc");
          th.setAttribute("aria-sort", direction === "asc" ? "ascending" : "descending");
          if (variant) variant.filtered();
        }
        th.addEventListener("click", run);
        th.addEventListener("keydown", function (event) {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            run();
          }
        });
      }
    }

    shown = storedPanel(rows);
    if (shown) apply(shown, rows);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start, { once: true });
  else start();
})();
