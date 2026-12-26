/**
 * Design study for DNS profile matches, reachable only in the UI preview:
 * /addons/dns/?variant=today|2&view=connected|taken|near|picked|dmarc|nothing, with &auto and &sites=60.
 * Zones are fictional; matches come from the real planner. Picking rows follows the Addons page.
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

type View = "connected" | "taken" | "near" | "picked" | "dmarc" | "nothing";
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
  // The Mail profile's DMARC switch adds a missing record, so such a site waits for a decision rather than being taken over.
  if (mail.fit !== "none" && dmarc === "missing") {
    const add: Change = { action: "create", subject: `TXT _dmarc.${site.domain}`, detail: "v=DMARC1; p=none" };
    mail.label = [mail.label, "no DMARC record"].filter(Boolean).join(" and ");
    mail.changes.push(add);
    mail.fit = "near";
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

function button(label: string, onclick: string, className = "btn"): string {
  return `<button class="${className}" type="button" onclick="${esc(onclick)}">${esc(label)}</button>`;
}

const line = (text: string): string => (text ? `<span class="hint">${esc(text)}</span>` : "");
const pickBox = (className: string, domain: string, paint: string): string =>
  `<input class="${className} visually-hidden" type="checkbox" autocomplete="off" value="${esc(domain)}" aria-label="Select ${esc(domain)}" onchange="${paint}">`;

function takenNotice(count: number, automatic: boolean): string {
  return `<div class="notice dnsm-quiet dnsm-taken"><div><strong>DNS took over ${plural(count, "site")}.</strong> Their records already matched, so nothing in Cloudflare changed.
      <span class="hint">${automatic ? "Since 14:02 today, DNS puts back later edits to these records." : "Once DNS is Automatic, it puts back later edits to these records."}</span></div>
      <div class="actions">${button("Undo", "dnsmGo('nothing')")}${button("Dismiss", "this.closest('.notice').remove()")}</div></div>`;
}

interface Group { title: string; fits: Fit[] }

function groupsOf(fits: Fit[]): Group[] {
  const groups = new Map<string, Group>();
  for (const fit of fits) {
    if (fit.state !== "near") continue;
    const title = `${fit.nearProfile}, but ${fit.near}`;
    const group = groups.get(title) ?? { title, fits: [] };
    group.fits.push(fit);
    groups.set(title, group);
  }
  return [...groups.values()].sort((a, b) => b.fits.length - a.fits.length);
}

const VERBS: Record<string, string> = { create: "Adds", update: "Changes", delete: "Removes" };

/** What the profile would write, with `{domain}` for each site's own name. */
function changeLines(fit: Fit): string {
  return `<dl class="dnsm-changes">${fit.changes.map((change) => `<div><dt>${VERBS[change.action]}</dt>
    <dd><span>${esc(change.subject.replace(fit.domain, "{domain}"))}</span> <span class="hint">${
      esc(change.before ? `${change.before} to ${change.detail}` : change.detail).replaceAll(" · ", ", ")}</span></dd></div>`).join("")}</dl>`;
}

/** One decision for every site that differs in the same way; picking some of its sites narrows it to them. */
function decideCard(groups: Group[], openFirst: boolean, automatic: boolean): string {
  const total = groups.reduce((count, group) => count + group.fits.length, 0);
  if (!total) return "";
  return `<div class="card card-table dnsm-decide"><div class="dnsm-head"><h2>To decide <span class="hint">${total}</span></h2></div>
    ${groups.map((group, index) => {
      const first = group.fits[0]!;
      const adds = first.changes.every((change) => change.action === "create");
      const names = group.fits.slice(0, 2).map((fit) => fit.domain).join(", ") + (group.fits.length > 2 ? ` and ${group.fits.length - 2} more` : "");
      return `<details class="dnsm-group" name="dnsm-group"${openFirst && index === groups.findIndex((item) => item.title.endsWith("no wildcard record")) ? " open" : ""}>
        <summary><span class="dnsm-title"><strong>${esc(group.title)}</strong><span class="hint">${esc(names)}</span></span><span class="dnsm-count">${plural(group.fits.length, "site")}</span></summary>
        <div class="dnsm-body">${changeLines(first)}
          <div class="dnsm-choices">
            ${button(`Use ${first.names}`, "dnsmGo('taken')")}<span class="hint">${
              adds ? "Adds" : "Changes"} ${plural(first.changes.length, "record")}${group.fits.length > 1 ? "<span data-each> for each site</span>" : ""} ${automatic ? "now" : "once DNS is Automatic"}.</span>
            ${button("Keep as they are", "dnsmGo('taken')")}<span class="hint">Saves their records as a new profile. Nothing in Cloudflare changes.</span>
            ${button("Leave unmanaged", "dnsmGo('taken')")}<span class="hint">DNS does not touch them.</span>
          </div>
          ${group.fits.length > 1 ? `<p class="hint dnsm-scope" role="status" data-all="For all ${group.fits.length} sites. Click a site to decide only for it.">For all ${group.fits.length} sites. Click a site to decide only for it.</p>
          <ul class="dnsm-sites">${group.fits.map((fit) => `<li onclick="dnsmPickSite(event, this)">${pickBox("dnsm-pick", fit.domain, "dnsmPaintGroup(this.closest('details'))")}${esc(fit.domain)}</li>`).join("")}</ul>` : ""}
        </div></details>`;
    }).join("")}</div>`;
}

/** The Addons page's head: what is picked stands at the right, where Add domain is otherwise. */
function sitesHead(count: number, profiles: Profile[]): string {
  const options = (role: Profile["role"], label: string, none: string) => `<option value="" selected>${label}: keep</option><option value="-">${label}: ${none}</option>${
    profiles.filter((profile) => profile.role === role).map((profile) => `<option value="${esc(profile.id)}">${label}: ${esc(profile.name)}</option>`).join("")}`;
  return `<div class="dnsm-head"><h2>Sites <span class="hint">${count}</span></h2>
    <button class="btn dnsm-idle" type="button" onclick="dnsAddDomain()">Add domain</button>
    <div class="dnsm-basket" hidden>
      <span class="dnsm-picked" role="status"></span>
      <button class="btn dnsm-ghost" type="button" data-pick-all onclick="selectAllSites(true)">Select all</button>
      <button class="btn dnsm-ghost" type="button" onclick="dnsmClear()">Clear</button>
      <span class="dnsm-act"><select id="bulk-http" aria-label="HTTP role for selected sites" onchange="dnsmReadyToAssign()">${options("http", "HTTP", "DNS-only")}</select>
      <select id="bulk-mail" aria-label="Mail role for selected sites" onchange="dnsmReadyToAssign()">${options("mail", "Mail", "None")}</select>
      <button class="btn btn-primary" id="assign-selected" type="button" disabled onclick="dnsAssignSelected()">Assign</button></span>
    </div></div>`;
}

const DMARC_SECTION = `<div id="dnsm-dmarc-section"><h3 class="dns-section">DMARC</h3>
  <label class="dns-switch-row"><span class="switch"><input type="checkbox" checked onchange="this.closest('#dnsm-dmarc-section').querySelector('.form-grid').hidden=!this.checked"><span></span></span><span><strong>Add DMARC where a domain has none</strong><span class="hint">A domain that has one keeps it, also when you change this.</span></span></label>
  <div class="form-grid"><div class="form-field"><label for="dnsm-policy">Mail that fails the check</label><select id="dnsm-policy"><option>Is delivered, only reported (p=none)</option><option>Goes to spam (p=quarantine)</option><option>Is refused (p=reject)</option></select></div>
    <div class="form-field"><label for="dnsm-rua">Send reports to</label><input id="dnsm-rua" type="email" placeholder="dmarc@example.com" autocomplete="off"><div class="hint">Optional.</div></div></div></div>`;

/** The design study's page and what to run on load, or null when the URL asks for none. */
export function dnsMatchesPreview(base: DnsState, url: URL): { html: string; opener: string } | null {
  const variant = url.searchParams.get("variant");
  if (variant !== "today" && variant !== "2") return null;
  const view = (url.searchParams.get("view") ?? "connected") as View;
  const automatic = url.searchParams.has("auto");
  const today = variant === "today";
  const all = fleet(Number(url.searchParams.get("sites") ?? SITES.length))
    .filter((site) => view !== "nothing" || site.kind === "elsewhere" || site.kind === "no-zone");
  const zones = new Map(all.filter((site) => site.kind !== "covered" && site.kind !== "no-zone").map((site) => [site.domain, liveRecords(site)]));
  const fits = new Map(all.map((site) => [site.domain, fitSite(site, zones)]));
  const sites = all.map((site): DnsState["sites"][number] => {
    const fit = fits.get(site.domain)!;
    const managed = !today && fit.state === "match";
    const zoneName = site.kind === "covered" ? site.domain.split(".").slice(1).join(".") : site.domain;
    return {
      domain: site.domain, type: site.type, httpRole: managed ? "site" : "dns-only",
      httpProfileId: managed ? fit.http : null, mailProfileId: managed ? fit.mail : null, ssl: null,
      plan: managed ? {
        domain: site.domain, httpProfileId: fit.http, mailProfileId: fit.mail, mode: automatic ? "enforce" : "report",
        zone: { id: "0".repeat(32), name: zoneName, status: "active", nameServers: [], account: "Example Agency", connection: "Agency", connectionId: "cf-1", provider: "cloudflare" },
        changes: [], problems: [], zoneChoices: [], certificateNames: [],
      } : null,
    };
  }).sort((a, b) => a.domain.localeCompare(b.domain));
  const profiles = (today ? [WEB, GOOGLE, DMARC] : [WEB, GOOGLE]).map((profile) => ({
    ...profile, sites: sites.filter((site) => (profile.role === "http" ? site.httpProfileId : site.mailProfileId) === profile.id).length,
  }));
  const state: DnsState = {
    ...base, automatic, profiles, sites, connections: base.connections.slice(0, 1).map((connection) => ({ ...connection, zones: zones.size })),
    accounts: base.accounts.slice(0, 1), orphans: [], panelHost: null, customDomain: null, log: [], defaultHttpProfileId: null, defaultMailProfileId: null,
    mailcow: { ...base.mailcow, url: "", host: "", dkimSource: "", sharedMailbox: "", hasKey: false, linked: false, affectedSites: [] },
    smtpRelays: [], presets: base.presets.filter((preset) => !preset.mailcow && (today || preset.id !== "dmarc")),
  };
  const html = dashboardView(state);
  if (today) return { html, opener: "" };

  const taken = sites.filter((site) => site.plan).length;
  const groups = groupsOf([...fits.values()]);
  let domain = "";
  let managed = false;
  const rewriter = new HTMLRewriter()
    .on("#dns-mode-banner", { element(el) { el.setAttribute("class", "notice dns-mode-bar dnsm-quiet"); } })
    .on("#dns-mode-banner .btn", { element(el) { if (!taken) el.setAttribute("class", "btn"); } })
    .on(".dns-site-card", { element(el) { el.before((taken ? takenNotice(taken, automatic) : "") + decideCard(groups, view === "near", automatic), { html: true }); } })
    .on(".dns-site-card > .card-header", { element(el) { el.replace(sitesHead(sites.length, profiles), { html: true }); } })
    .on(".dns-site-card th.site-select", { element(el) { el.remove(); } })
    .on(".dns-site-card td.site-select", { element(el) { el.remove(); } })
    .on(".dns-site-card tr[data-domain]", { element(el) {
      domain = el.getAttribute("data-domain")!;
      managed = Boolean(sites.find((site) => site.domain === domain)!.plan);
    } })
    .on(".dns-site-card td.site-cell", { element(el) { el.prepend(pickBox("site-checkbox", domain, "paintFleetSelection()"), { html: true }); } })
    .on(".dns-site-card td.dns-status", { element(el) {
      const fit = fits.get(domain)!;
      el.setInnerContent(`<span class="dnsm-plain">${managed ? "In sync" : fit.state === "near" ? "To decide" : "Not managed"}</span>${managed || fit.state === "near" ? "" : line(fit.note)}`, { html: true });
      // Without Details beside it, the text has that column too.
      if (!managed) el.setAttribute("colspan", "2");
    } })
    .on(".dns-site-card td.action-cell", { element(el) { if (!managed) el.remove(); } })
    .on("#dns-mailcow-section", { element(el) { el.before(DMARC_SECTION, { html: true }); } });
  if (view === "nothing") rewriter.on(".dns-site-card > .card-footer .hint", { element(el) { el.prepend("No other site matches a profile. "); } });

  const data = JSON.stringify({ dmarc: Object.fromEntries([...fits.values()].map((fit) => [fit.domain, fit.dmarc])) }).replaceAll("<", "\\u003c");
  const openers: Partial<Record<View, string>> = {
    dmarc: "dnsEditProfile('google', 'mail')",
    picked: "dnsmPick(['alder-bakery.example', 'brightwater-yoga.example', 'dunmore-cycling.example'])",
  };
  return {
    html: `<style>${STYLE}</style>${rewriter.transform(html)}<script>const dnsmData = ${data};\n${SCRIPT}</script>`,
    opener: `dnsmReady();${openers[view] ?? ""}`,
  };
}
