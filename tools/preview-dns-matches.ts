/**
 * Design study for DNS profile matches, reachable only in the UI preview:
 * /addons/dns/?variant=today|1|2|3&view=connected|taken|near|dmarc|nothing, with &auto and &sites=60.
 * Zones are fictional; matches come from the real planner.
 */
import type { DnsState } from "../addons/dns/action";
import { dashboardView } from "../addons/dns/app/views";
import type { Change } from "../addons/dns/engine";
import type { Profile } from "../addons/dns/model";
import { seededPolicy } from "../addons/dns/presets";
import type { DnsRecord } from "../addons/dns/provider";
import { describeRecord, diffRecords, renderProfile } from "../addons/dns/records";
import { esc } from "../lib/app-http";
import { plural } from "../lib/app-ui";

const asset = (extension: string): Promise<string> => Bun.file(`${import.meta.dir}/preview-dns-matches.${extension}`).text();
const [SCRIPT, STYLE] = await Promise.all([asset("client.js"), asset("css")]);

type View = "connected" | "taken" | "near" | "dmarc" | "nothing";
type Kind = "full" | "full-nodmarc" | "full-reject" | "full-hosted" | "web" | "newsletter" | "other-mail" | "covered"
  | "no-wildcard" | "no-ipv6" | "unproxied" | "old-mx" | "elsewhere" | "no-zone";
type Dmarc = "missing" | "none" | "reject" | "hosted" | "inherited";

interface Site { domain: string; type: string; kind: Kind }
interface RoleFit { profile: Profile; fit: "match" | "near" | "none"; changes: Change[]; label: string }
interface Fit {
  domain: string;
  state: "match" | "near" | "none";
  http: string | null;
  mail: string | null;
  names: string;
  near: string;
  nearProfile: string;
  changes: Change[];
  note: string;
  dmarc: Dmarc;
}

const IPV4 = "203.0.113.10";
const IPV6 = "2001:db8::10";
const ELSEWHERE = "198.51.100.24";
const OLD_MX = ["aspmx.l.google.com", "alt1.aspmx.l.google.com", "alt2.aspmx.l.google.com", "alt3.aspmx.l.google.com", "alt4.aspmx.l.google.com"];
const [WEB, GOOGLE, DMARC] = seededPolicy().profiles as [Profile, Profile, Profile];

const SITES: Site[] = [
  { domain: "alder-bakery.example", type: "wordpress", kind: "full" },
  { domain: "shop.alder-bakery.example", type: "php", kind: "covered" },
  { domain: "brightwater-yoga.example", type: "wordpress", kind: "full-nodmarc" },
  { domain: "cedar-law.example", type: "wordpress", kind: "full-reject" },
  { domain: "dunmore-cycling.example", type: "static", kind: "web" },
  { domain: "elmtree-school.example", type: "wordpress", kind: "old-mx" },
  { domain: "fernhill-clinic.example", type: "php", kind: "no-ipv6" },
  { domain: "glasshouse-studio.example", type: "wordpress", kind: "no-wildcard" },
  { domain: "harbour-choir.example", type: "wordpress", kind: "elsewhere" },
  { domain: "ivy-and-oak.example", type: "wordpress", kind: "other-mail" },
  { domain: "juniper-press.example", type: "wordpress", kind: "newsletter" },
  { domain: "kestrel-maps.example", type: "nodejs", kind: "no-zone" },
  { domain: "larkfield-farm.example", type: "wordpress", kind: "full-hosted" },
  { domain: "millpond-cafe.example", type: "static", kind: "no-wildcard" },
];

const MORE = "northgate-chess oakdale-vets pinecrest-tennis quarry-climbing rosewood-hotel saltmarsh-tours thornbury-books umber-ceramics valley-plumbing willow-nursery yarrow-herbs zephyr-sails amber-optics birch-carpentry clover-daycare drift-surf ember-pottery foxglove-florist granite-roofing heron-kayaks inkwell-tutors jasmine-tea kiln-bricks lantern-theatre meadow-golf nettle-soap orchard-cider pebble-crafts quill-legal ridgeway-tyres slate-kitchens tidewater-marina upland-hiking velvet-salon wharf-seafood yew-gardens aspen-physio bramble-jam copper-kettle dovecote-inn eider-quilts flint-tools gorse-honey hazel-films isle-ferries jetty-rentals".split(" ");
const MORE_KINDS: Kind[] = ["full", "web", "full-nodmarc", "no-wildcard", "full-reject", "web", "newsletter", "full", "web", "no-ipv6", "full-nodmarc", "full"];

function fleet(size: number): Site[] {
  const extra = MORE.slice(0, Math.max(0, size - SITES.length)).map((name, index): Site => ({
    domain: `${name}.example`, type: index % 5 === 3 ? "php" : "wordpress", kind: MORE_KINDS[index % MORE_KINDS.length]!,
  }));
  return [...SITES, ...extra];
}

let recordId = 0;
const record = (type: string, name: string, content: string, extra: Partial<DnsRecord> = {}): DnsRecord =>
  ({ id: `r${++recordId}`, type, name, content, proxied: false, ttl: 1, priority: null, comment: null, ...extra });

function liveRecords({ domain, kind }: Site): DnsRecord[] {
  const proxied = { proxied: kind !== "unproxied" };
  const address = kind === "elsewhere" ? ELSEWHERE : IPV4;
  const records = [record("A", domain, address, proxied)];
  if (kind !== "elsewhere" && kind !== "no-ipv6") records.push(record("AAAA", domain, IPV6, proxied));
  if (kind === "elsewhere") return records;
  if (kind !== "no-wildcard") {
    records.push(record("A", `*.${domain}`, IPV4, proxied));
    if (kind !== "no-ipv6") records.push(record("AAAA", `*.${domain}`, IPV6, proxied));
  }
  if (kind === "web") return records;
  if (kind === "other-mail") {
    return [...records, record("MX", domain, "mx1.mailhost.example", { priority: 10 }), record("TXT", domain, "v=spf1 include:mailhost.example ~all")];
  }
  if (kind === "old-mx") OLD_MX.forEach((host, index) => records.push(record("MX", domain, host, { priority: [1, 5, 5, 10, 10][index]! })));
  else records.push(record("MX", domain, "smtp.google.com", { priority: 1 }));
  records.push(record("TXT", domain, `v=spf1 include:_spf.google.com ${kind === "newsletter" ? "include:newsletter.example " : ""}~all`));
  if (kind === "full-reject") records.push(record("TXT", `_dmarc.${domain}`, `v=DMARC1; p=reject; rua=mailto:dmarc@${domain}`));
  else if (kind === "full-hosted") records.push(record("CNAME", `_dmarc.${domain}`, `${domain}.dmarc-reports.example`));
  else if (kind !== "full-nodmarc") records.push(record("TXT", `_dmarc.${domain}`, "v=DMARC1; p=none"));
  return records;
}

/** Names what a near match lacks in a few words, so sites that differ in the same way read the same. */
function nearLabel(changes: Change[]): string {
  const creates = changes.every((change) => change.action === "create");
  if (creates && changes.every((change) => change.subject.includes(" *."))) return "no wildcard record";
  if (creates && changes.every((change) => change.subject.startsWith("AAAA "))) return "no IPv6 address";
  if (changes.every((change) => change.subject.startsWith("MX "))) return "different MX records";
  if (changes.every((change) => change.action === "update" && change.before?.replace("DNS only", "proxied") === change.detail)) return "not proxied";
  return `${plural(changes.length, "record")} ${changes.length === 1 ? "differs" : "differ"}`;
}

/** A role fits when nothing would change and the zone holds at least one record it wants, or a wildcard in its place. */
function fitRole(profile: Profile, domain: string, zone: string, live: DnsRecord[]): RoleFit {
  const rendered = renderProfile(profile, { domain, zone, ipv4: IPV4, ipv6: IPV6, mailcowHost: "", mailcowSelector: null, mailcowDkim: null });
  const diff = diffRecords(rendered, live);
  const changes = diff.ops.map((op): Change => ({
    action: op.action, subject: `${op.record.type} ${op.record.name}`, detail: describeRecord(op.record),
    ...(op.current && op.action === "update" ? { before: describeRecord(op.current) } : {}),
  }));
  const held = diff.matched.length > 0 || Object.keys(diff.covered).length > 0;
  return { profile, changes, fit: !held || diff.problems.length ? "none" : changes.length ? "near" : "match", label: changes.length ? nearLabel(changes) : "" };
}

function fitSite(site: Site, zones: Map<string, DnsRecord[]>): Fit {
  const zone = site.kind === "covered" ? site.domain.split(".").slice(1).join(".") : site.domain;
  const live = zones.get(zone);
  const base = { domain: site.domain, http: null, mail: null, names: "", near: "", nearProfile: "", changes: [], dmarc: "missing" as Dmarc };
  if (!live) return { ...base, state: "none", note: "Not in Cloudflare" };
  const http = fitRole(WEB, site.domain, zone, live);
  const mail = fitRole(GOOGLE, site.domain, zone, live);
  const dmarcAt = live.find((entry) => entry.name === `_dmarc.${zone}`);
  const dmarc: Dmarc = zone !== site.domain ? "inherited" : !dmarcAt ? "missing" : dmarcAt.type === "CNAME" ? "hosted" : dmarcAt.content.includes("p=reject") ? "reject" : "none";
  if (http.fit === "none") {
    const at = live.find((entry) => entry.type === "A" && entry.name === site.domain);
    return { ...base, dmarc, state: "none", note: at ? `Points to ${at.content}` : "" };
  }
  const roles = [http, ...(mail.fit === "none" ? [] : [mail])];
  const near = roles.filter((role) => role.fit === "near");
  const mx = live.find((entry) => entry.type === "MX" && entry.name === site.domain);
  return {
    domain: site.domain,
    state: near.length ? "near" : "match",
    http: http.profile.id,
    mail: mail.fit === "none" ? null : mail.profile.id,
    names: roles.map((role) => role.profile.name).join(" and "),
    near: near.map((role) => role.label).join(", "),
    nearProfile: near.map((role) => role.profile.name).join(" and "),
    changes: near.flatMap((role) => role.changes),
    note: mail.fit === "none" && mx ? `Its mail stays with ${mx.content}` : "",
    dmarc,
  };
}

const RANK = { near: 0, match: 1, none: 2 };

function button(label: string, onclick: string, className = "btn"): string {
  return `<button class="${className}" type="button" onclick="${esc(onclick)}">${esc(label)}</button>`;
}

const line = (text: string): string => (text ? `<span class="hint">${esc(text)}</span>` : "");
const sentence = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

function rowStatus(fit: Fit, variant: string): string {
  if (fit.state === "match") return `<span class="dnsm-plain">Matches ${esc(fit.names)}</span>${line(fit.note)}`;
  // The card above the list already asks about these.
  if (fit.state === "near" && variant === "2") return '<span class="dnsm-plain">Near match</span>';
  if (fit.state === "near" && variant === "3") return `<span class="dnsm-plain">Nearly matches ${esc(fit.nearProfile)}</span>`;
  if (fit.state === "near") {
    return `<span class="badge tone-warn">Near match</span><span class="hint">${esc(`${fit.nearProfile}, but ${fit.near}`)}.
      <button class="dnsm-link" type="button" onclick="event.stopPropagation();dnsmCompare('${fit.domain}')">Compare</button></span>`;
  }
  return `<span class="dnsm-plain tone-muted">Not managed</span>${line(fit.note)}`;
}

/** The one line that says when DNS starts putting later edits back. */
function startLine(automatic: boolean): string {
  return automatic ? "From then on, DNS puts back later edits to these records."
    : "Once DNS is Automatic, it puts back later edits to these records.";
}

function strip(fits: Fit[]): string {
  const matches = fits.filter((fit) => fit.state === "match").length;
  if (!matches) return "";
  return `<div class="dnsm-strip"><span><strong>${plural(matches, "site")}</strong> already ${matches === 1 ? "matches" : "match"} your profiles.</span>${
    button("Use matching profiles", "dnsmUseAll()", "btn btn-primary dnsm-use")}</div>`;
}

function takenNotice(count: number, automatic: boolean): string {
  return `<div class="notice dnsm-taken"><div><strong>DNS took over ${plural(count, "site")}.</strong> Their records already matched, so nothing in Cloudflare changed.
      <span class="hint">${automatic ? "Since 14:02 today, DNS puts back later edits to these records." : startLine(false)}</span></div>
      <div class="actions">${button("Undo", "dnsmGo('nothing')")}${button("Keep", "this.closest('.notice').remove()")}</div></div>`;
}

function nearCard(fits: Fit[], open: boolean, automatic: boolean): string {
  const near = fits.filter((fit) => fit.state === "near");
  if (!near.length) return "";
  return `<div class="card card-table"><div class="card-header"><div><h2>${plural(near.length, "site")} to decide</h2></div></div>
    <div class="dnsm-list">${near.map((fit, index) => `<details class="dnsm-near"${open && index === near.findIndex((item) => item.near === "no wildcard record") ? " open" : ""}>
      <summary><strong>${esc(fit.domain)}</strong><span class="dnsm-why">Nearly matches ${esc(fit.nearProfile)}: ${esc(fit.near)}</span></summary>
      <div class="dnsm-near-body"><div data-changes="${esc(fit.domain)}"></div>
        <p class="hint">${automatic ? `${esc(fit.names)} would write this now, and put back later edits.` : "Nothing is written until DNS is Automatic."}</p>
        <div class="actions">${button("Leave as it is", "this.closest('details').remove()")}${button(`Use ${fit.names}`, "dnsmGo('taken')")}</div></div></details>`).join("")}</div></div>`;
}

interface Group { key: string; title: string; fits: Fit[]; state: Fit["state"] }

function groupsOf(fits: Fit[]): Group[] {
  const groups = new Map<string, Group>();
  for (const fit of fits) {
    const key = fit.state === "none" ? "none" : `${fit.state}:${fit.state === "near" ? `${fit.nearProfile}:${fit.near}` : fit.names}`;
    const title = fit.state === "none" ? "No match" : fit.state === "near" ? `${fit.nearProfile}, but ${fit.near}` : fit.names;
    const group = groups.get(key) ?? { key, title, fits: [], state: fit.state };
    group.fits.push(fit);
    groups.set(key, group);
  }
  const rank = { match: 0, near: 1, none: 2 };
  return [...groups.values()].sort((a, b) => rank[a.state] - rank[b.state] || b.fits.length - a.fits.length);
}

function groupCard(fits: Fit[], automatic: boolean): string {
  const groups = groupsOf(fits).filter((group) => group.state !== "none");
  const total = fits.filter((fit) => fit.state === "match").length;
  if (!groups.length) return "";
  const names = (group: Group) => {
    const shown = group.fits.slice(0, 2).map((fit) => fit.domain).join(", ");
    return group.fits.length > 2 ? `${shown} and ${group.fits.length - 2} more` : shown;
  };
  const rows = groups.map((group) => {
    const count = `<span class="dnsm-count${group.state === "near" ? " badge tone-warn" : ""}">${plural(group.fits.length, "site")}</span>`;
    const pick = group.state === "match"
      ? `<input type="checkbox" checked data-count="${group.fits.length}" onchange="dnsmPick()" aria-label="${esc(group.title)}, ${plural(group.fits.length, "site")}">` : "<span></span>";
    const index = groups.indexOf(group);
    return `<div class="dnsm-group">${pick}<details><summary><strong>${esc(group.title)}</strong><span class="hint">${esc(names(group))}</span></summary>
        <ul>${group.fits.map((fit) => `<li>${esc(fit.domain)}${fit.note ? `<span class="hint">${esc(fit.note)}</span>` : ""}</li>`).join("")}</ul></details>
      ${count}${group.state === "near" ? button("Compare", `dnsmCompareGroup(${index})`) : "<span></span>"}</div>`;
  }).join("");
  return `<div class="card card-table dnsm-groups"><div class="card-header"><div><h2>Sites to set up</h2>
      <p class="hint">Choose which sites DNS manages. ${startLine(automatic)}</p></div>
      ${total ? button(`Use for ${plural(total, "site")}`, "dnsmUseAll()", "btn btn-primary dnsm-use") : ""}</div>
    <div class="dnsm-list">${rows}</div></div>`;
}

const DMARC_CHOICES: [string, string][] = [["", "Not managed"], ["none", "Monitor"], ["quarantine", "Quarantine"], ["reject", "Reject"]];

function dmarcCell(fit: Fit, managed: boolean): string {
  if (fit.dmarc === "inherited") return `<td data-label="DMARC" class="dns-role-cell dnsm-dmarc-cell"><span class="hint">From its zone</span></td>`;
  if (fit.dmarc === "hosted") return `<td data-label="DMARC" class="dns-role-cell dnsm-dmarc-cell"><span class="hint">Hosted elsewhere</span></td>`;
  const value = managed && fit.dmarc !== "missing" ? fit.dmarc : "";
  return `<td data-label="DMARC" class="dns-role-cell dnsm-dmarc-cell"><select class="dns-role-select${value ? "" : " dns-role-default"}" aria-label="DMARC for ${esc(fit.domain)}">${
    DMARC_CHOICES.map(([id, label]) => `<option value="${id}"${id === value ? " selected" : ""}>${label}</option>`).join("")}</select></td>`;
}

const DMARC_DEFAULT = `<span class="dnsm-default"><label class="hint" for="dnsm-default-dmarc">New sites DMARC</label><select id="dnsm-default-dmarc">${
  DMARC_CHOICES.map(([id, label]) => `<option value="${id}">${label}</option>`).join("")}</select></span>`;

const DMARC_SECTION = `<div id="dnsm-dmarc-section"><h3 class="dns-section">DMARC</h3>
  <label class="dns-switch-row"><span class="switch"><input type="checkbox" checked onchange="this.closest('#dnsm-dmarc-section').querySelector('.form-grid').hidden=!this.checked"><span></span></span><span><strong>Add DMARC where a domain has none</strong><span class="hint">A domain that already has one keeps it.</span></span></label>
  <div class="form-grid"><div class="form-field"><label for="dnsm-policy">Mail that fails the check</label><select id="dnsm-policy"><option>Is delivered, only reported (p=none)</option><option>Goes to spam (p=quarantine)</option><option>Is refused (p=reject)</option></select></div>
    <div class="form-field"><label for="dnsm-rua">Send reports to</label><input id="dnsm-rua" type="email" placeholder="dmarc@example.com" autocomplete="off"><div class="hint">Optional.</div></div></div></div>`;

const DIALOG = `<dialog id="dnsm-dialog" class="dns-wide-dialog" aria-labelledby="dnsm-heading">
  <div class="dialog-header"><h2 id="dnsm-heading"></h2></div><p id="dnsm-text"></p><div id="dnsm-body"></div>
  <div class="actions dialog-actions" id="dnsm-actions"></div></dialog>`;

/** The design study's page and what to run on load, or null when the URL asks for none. */
export function dnsMatchesPreview(base: DnsState, url: URL): { html: string; opener: string } | null {
  const variant = url.searchParams.get("variant");
  if (!variant || !["today", "1", "2", "3"].includes(variant)) return null;
  const view = (url.searchParams.get("view") ?? "connected") as View;
  const automatic = url.searchParams.has("auto");
  const today = variant === "today";
  const rowDmarc = variant === "1";
  const all = fleet(Number(url.searchParams.get("sites") ?? SITES.length))
    .filter((site) => view !== "nothing" || site.kind === "elsewhere" || site.kind === "no-zone");
  const zones = new Map(all.filter((site) => site.kind !== "covered" && site.kind !== "no-zone").map((site) => [site.domain, liveRecords(site)]));
  const fits = new Map(all.map((site) => [site.domain, fitSite(site, zones)]));
  const taken = !today && (view === "taken" || view === "dmarc" || variant === "2");
  const google = rowDmarc ? { ...GOOGLE, records: [...GOOGLE.records, ...DMARC.records] } : GOOGLE;
  const sites = all.map((site): DnsState["sites"][number] => {
    const fit = fits.get(site.domain)!;
    const managed = taken && fit.state === "match";
    // Only the two designs that keep DMARC in the Mail profile add a missing one with it.
    const adds = managed && variant !== "2" && fit.mail && fit.dmarc === "missing";
    const zoneName = site.kind === "covered" ? site.domain.split(".").slice(1).join(".") : site.domain;
    return {
      domain: site.domain, type: site.type, httpRole: managed ? "site" : "dns-only",
      httpProfileId: managed ? fit.http : null, mailProfileId: managed ? fit.mail : null, ssl: null,
      plan: managed ? {
        domain: site.domain, httpProfileId: fit.http, mailProfileId: fit.mail, mode: automatic ? "enforce" : "report",
        zone: { id: "0".repeat(32), name: zoneName, status: "active", nameServers: [], account: "Example Agency", connection: "Agency", connectionId: "cf-1", provider: "cloudflare" },
        changes: adds ? [{ action: "create", subject: `TXT _dmarc.${site.domain}`, detail: "v=DMARC1; p=none" }] : [], problems: [], zoneChoices: [], certificateNames: [],
      } : null,
    };
  });
  const order = (domain: string) => {
    const plan = sites.find((site) => site.domain === domain)!.plan;
    if (today) return 1;
    if (plan) return plan.changes.length ? 0 : 1;
    return variant === "1" ? RANK[fits.get(domain)!.state] : 1;
  };
  sites.sort((a, b) => order(a.domain) - order(b.domain) || a.domain.localeCompare(b.domain));
  const profiles = (today ? [WEB, GOOGLE, DMARC] : [WEB, google]).map((profile) => ({
    ...profile, sites: sites.filter((site) => (profile.role === "http" ? site.httpProfileId : site.mailProfileId) === profile.id).length,
  }));
  const state: DnsState = {
    ...base, automatic, profiles, sites, connections: base.connections.slice(0, 1).map((connection) => ({ ...connection, zones: zones.size })),
    accounts: base.accounts.slice(0, 1), orphans: [], panelHost: null, customDomain: null, log: [], defaultHttpProfileId: null, defaultMailProfileId: null,
    mailcow: { ...base.mailcow, url: "", host: "", dkimSource: "", sharedMailbox: "", hasKey: false, linked: false, affectedSites: [] },
    smtpRelays: [], presets: base.presets.filter((preset) => !preset.mailcow),
  };
  const html = dashboardView(state);
  if (today) return { html, opener: "" };

  const fitList = [...fits.values()];
  const open = fitList.filter((fit) => !sites.find((site) => site.domain === fit.domain)!.plan);
  const count = fitList.length - open.length;
  let domain = "";
  const rewriter = new HTMLRewriter()
    .on("#dns-mode-banner", { element(el) { el.setAttribute("class", "notice dns-mode-bar dnsm-quiet"); } })
    .on("#dns-mode-banner .btn", { element(el) { if (!count) el.setAttribute("class", "btn"); } })
    .on(".dns-site-card tr[data-domain]", { element(el) { domain = el.getAttribute("data-domain")!; } })
    .on(".dns-site-card td.dns-status", {
      element(el) {
        const fit = fits.get(domain)!;
        const managed = !open.includes(fit);
        if (!managed) el.setInnerContent(rowStatus(fit, variant), { html: true });
        else if (fit.dmarc === "missing" && fit.mail && variant !== "2") {
          el.setInnerContent(`<span class="badge tone-warn">${automatic ? "1 change to make" : "1 difference"}</span>${line("Adds the missing DMARC")}`, { html: true });
        } else el.setInnerContent('<span class="dnsm-plain">In sync</span>', { html: true });
      },
    });
  if (variant === "1") rewriter.on(".dns-site-card .fleet-filter", { element(el) { el.before(strip(open), { html: true }); } });
  if (variant === "2") {
    rewriter.on("label[for=dns-default-mail]", { element(el) { el.before(DMARC_DEFAULT, { html: true }); } });
    rewriter.on(".dns-site-card", { element(el) { el.before((count ? takenNotice(count, automatic) : "") + nearCard(open, view === "near", automatic), { html: true }); } })
      .on('.dns-site-card th[data-sort="mail"]', { element(el) { el.after("<th>DMARC</th>", { html: true }); } })
      .on(".dns-site-card td.dns-mail-cell", { element(el) { el.after(dmarcCell(fits.get(domain)!, !open.includes(fits.get(domain)!)), { html: true }); } })
      .on('.dns-site-card th[data-sort="type"]', { element(el) { el.remove(); } })
      .on(".dns-site-card td.type-cell", { element(el) { el.remove(); } });
  }
  if (variant === "3") {
    rewriter.on(".dns-site-card", { element(el) { el.before(groupCard(open, automatic), { html: true }); } })
      .on("#dns-mailcow-section", { element(el) { el.before(DMARC_SECTION, { html: true }); } });
  }
  if (view === "nothing") rewriter.on(".dns-site-card > .card-footer .hint", { element(el) { el.prepend("No unmanaged site matches a profile. "); } });

  const data = JSON.stringify({ variant, automatic, start: startLine(automatic), fits: fitList, groups: groupsOf(open) }).replaceAll("<", "\\u003c");
  const openers: Partial<Record<string, string>> = {
    "1:near": "dnsmCompare('glasshouse-studio.example')", "1:dmarc": "dnsEditProfile('google', 'mail')",
    "3:near": "dnsmCompareGroup(dnsmData.groups.findIndex((group) => group.state === 'near'))", "3:dmarc": "dnsEditProfile('google', 'mail')",
  };
  const ask = url.searchParams.has("ask-all") ? "dnsmUseAll()" : "";
  return {
    html: `<style>${STYLE}</style>${rewriter.transform(html)}${DIALOG}<script>const dnsmData = ${data};\n${SCRIPT}</script>`,
    opener: `dnsmReady();${ask || (openers[`${variant}:${view}`] ?? "")}`,
  };
}
