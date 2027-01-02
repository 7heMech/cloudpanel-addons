# DNS

## Scope

DNS keeps CloudPanel sites and administrator-added DNS-only domains synced to
HTTP and Mail profiles across Cloudflare and PowerDNS Authoritative API v1,
replacing external IaC for managed records. Redirects run in
[Redirects](redirects.md), which never manages mail; DNS only flags covered
rows. Mailcow is an optional Mail role integration that provisions domains,
DKIM keys, and shared-mailbox sender permissions.

## Provider adapter and capabilities

`addons/dns/provider.ts` defines the provider-neutral `DnsProvider` interface
and `ProviderCapabilities`: `proxy`, `createZone`, `autoTtl`, and `comments`.
Before diffing, `normalizeRenderedForProvider` strips `proxied` when
`!capabilities.proxy` and maps `ttl === 1` to `provider.defaultTtl` when
`!capabilities.autoTtl`.

- **Cloudflare in `addons/dns/cloudflare-provider.ts`.** Wraps
  `lib/cloudflare/api.ts`, enables all four capabilities, and applies ordered
  per-record POST, PATCH, and DELETE calls. Zone-wide SSL/TLS, Always Use
  HTTPS, Full SSL rules, and WAF skip IPs live in
  [Firewall](firewall.md#cloudflare-edge-defaults).
- **PowerDNS in `addons/dns/powerdns.ts`.** Talks to Authoritative HTTP API v1
  over `ProviderHttp` with `redirect: "error"`, `X-API-Key`, a 15-second
  deadline, and an 8 MiB response cap. `proxy`, `autoTtl`, and `comments` are
  `false`; `createZone` follows the connection's switch.
  - **Transport policy.** `parsePowerDnsUrl` accepts `https://` for any valid
    host, and plain `http://` only for `localhost`, `127.0.0.0/8`, RFC 1918
    ranges, `100.64.0.0/10` for Tailscale, `::1`, and `fc00::/7`. Public plain
    HTTP, embedded credentials, query strings, and fragments are rejected.
    Changing a connection URL without supplying a new API key is refused so
    saved keys never leak to another host.
  - **Wire formatting.** Outgoing zone names, RRset names, and CNAME, MX, and
    SRV targets append a trailing dot; incoming names strip it. MX formats as
    `<priority> <target>.`, SRV as `<priority> <weight> <port> <target>.`, CAA
    as `<flags> <tag> "<value>"`, and TXT chunks at most 255 UTF-8 octets per
    quoted string without splitting multi-byte code points.
  - **Atomic RRset patching and synthetic IDs.** `applyRecords` merges managed
    changes with the full zone inventory so unmanaged enabled and disabled
    RRset siblings stay verbatim, then sends one `PATCH` using `REPLACE` or
    `DELETE`. Because PowerDNS has no record UUIDs, records get deterministic
    IDs `pdns:<sha256(type|name|priority|content)>`, disambiguated by raw wire
    text for non-canonical TXT records, for orphan tracking in `managed.json`.
    PowerDNS API v1 lacks member-level mutation and optimistic concurrency;
    `dns.lock` serializes our reads and writes, so external writers should not
    concurrently edit managed RRsets. Zone maps key by `connectionId:zoneId` so
    duplicate zone names across servers trigger a zone choice instead of
    colliding.
  - **Zone creation.** `createZone` posts `kind: "Native"` with canonical
    nameservers to fit replicated PowerDNS deployments without AXFR.

Cloudflare-only Proxy controls hide when no Cloudflare connection exists and
note Cloudflare-only scope when both providers are configured. On non-proxying
zones, the panel hostname stays unproxied and gets no rules.

## Profiles and roles

Each domain combines an independent HTTP role, either an HTTP profile or
DNS-only, with a Mail role, either None or a Mail profile. Profiles carry
`role: "http"` or `role: "mail"`, avoiding combinatorial profiles. Leaving both
roles unset makes DNS ignore the site. Defaults for new sites store
`defaultHttpProfileId` and `defaultMailProfileId` alongside existing site IDs
so new defaults never apply retroactively.

HTTP profiles cannot enable Mailcow or reference `{mailcow.*}`. Whole-zone
Cloudflare edge settings belong to
[Firewall](firewall.md#cloudflare-edge-defaults). When both roles apply,
`composeProfiles` concatenates their rows so duplicate records, SPF collisions,
and a CNAME that cannot share its name fail before writing.

Record rows specify type, `A`, `AAAA`, `CNAME`, `MX`, `TXT`, `SRV`, or `CAA`,
plus name, content, proxy, TTL, priority for MX and SRV, and an `apex only`
flag. Names and content accept `{domain}`, `{zone}`, `{sub}`, and
`{mailcow.selector}`; content also accepts `{ipv4}`, `{ipv6}`,
`{mailcow.host}`, and `{mailcow.dkim}`. Rendered names must lie inside the
site's zone. A row with an empty address placeholder, such as missing IPv6,
writes nothing but still owns its name to remove stale records. An address that
cannot be told stops affected sites; see [Server addresses](#server-addresses).
Saves validate by rendering both an apex and a subdomain site, refusing duplicates and
multiple CNAMEs at one name.

Fresh unlinked installs seed HTTP Web, Mail Google Workspace, and Mail DMARC on
read, omitting Mailcow until linked. Linking Mailcow adds the Mailcow Mail
profile automatically when under the 48-profile `MAX_PROFILES` cap; at the cap,
the connection saves and prompts the operator to free a slot.

### Policy v1 to v2 migration

`parsePolicy` upgrades saved v1 single-profile policies to v2 without changing
live records: pure HTTP and Mail profiles keep their IDs; mixed profiles split
into HTTP and Mail halves deduplicated by `profileEffect`, keeping
`{mailcow.*}` rows in Mail; unused default "Web and Mailcow" on unlinked
installs is dropped; redirect-referenced profiles keep all non-web rows in Mail
and drop address rows at the redirect's own names; v1 redirects with mail rows
become DNS-only domains with `{ http: null, mail }`. Split policies exceeding 48
profiles still load and save, refusing only new profile creation until under
48. Until Firewall migrates legacy Cloudflare edge options,
`legacyProfileZones` keeps folded `zone` blocks on v2 profiles, preserving
disagreements as a list so `migrateCloudflareEdgeFromDns` leaves conflicting
settings for review.

## What a profile owns

Ownership comes from rendered names and record kinds, never record comments:

- `A` and `AAAA` own their type plus any `CNAME` at that name; `MX`, `SRV`, and
  `CAA` own their type; `TXT` owns only `TXT` of its own kind, SPF or DKIM, and
  DMARC as below. No mail row owns a `CNAME`, which is what serves the
  website, such as a tunnel made by hand. Only at a name with an underscore
  label, such as `s1._domainkey`, where no website is, do any row and a `CNAME`
  of either role replace each other. Generic `TXT` values are ensured without
  touching siblings such as verification records.
- A Mail profile's `CNAME` owns the whole name. An HTTP profile's owns only `A`,
  `AAAA` and `CNAME` there, so that row never deletes a name's MX, SPF or
  verification records.
- A `CNAME` shares its name with mail records only where Cloudflare flattens it,
  at the zone's own name or proxied, since elsewhere it hides them. For any
  other, and on PowerDNS, which keeps a `CNAME` alone (`cnameBesideOthers`), the
  site stops with a problem, unless one role alone writes there and nothing is
  left to write. If Cloudflare refuses a pair all the same, the addresses the
  `CNAME` was to replace are put back.
- Unrendered names are never written, and removing a row leaves existing
  records untouched. Delegated NS sub-zones, NS or SOA replaced by a CNAME, and
  cross-site conflicts at the same name stop the affected sites. A site whose
  roles own a name without wanting a record there conflicts with a site that
  does want one, since it would delete it.

**Wildcard coverage.** When a subdomain site wants only `A` or `AAAA` records
and an unobstructed wildcard matches the exact address set and proxy state
under RFC 4592, DNS omits explicit records and removes redundant `A`, `AAAA`,
or `CNAME` records there. Any record at or below the subdomain, or at an
intermediate ancestor lacking its own wildcard, blocks the broader wildcard;
DNS writes explicit records and names the blocker. Within a zone, execution
orders wildcard writers first, explicit and non-address writers deepest-first,
blocked explicit subdomains next, and wildcard-covered sites last, re-planning
against live records before writing. Pre-enforce planning runs two passes so
reviews preview planned wildcards and blockers, while saved plans and orphan
checks evaluate strictly against live records. Relied-on wildcards remain in
the site's wanted names so deleting an apex site never removes a wildcard
needed by a managed subdomain. Editing a wildcard site or a blocking sibling
pulls affected managed subdomains into the same review. A site with a Mail role
only has no address of its own to write, so when its mail records end the
wildcard that gave it one, the plan says so in a note.

**DMARC is added, or replaced where the profile says so.** A DMARC row, a
`v=DMARC1` `TXT` or a `CNAME` at a `_dmarc` name, by default writes only where
the name has none. Any published `v=DMARC1` `TXT`, several at one name
included, and a `CNAME` or `NS` that hands `_dmarc` to a hosted service stay as
they are in every mode and are no difference, so a profile never weakens a
policy or drops a report address unasked. Any other row at a name with such a
`CNAME` stops the site with a problem, as the two cannot share it. On PowerDNS
another `TXT` at the name sets the TTL they share. Editing the row leaves
published records alone, those DNS added included: `managed.json` tracks records
equal to the profile's whoever made them, and PowerDNS keeps no comments, so
nothing tells DNS's own apart. A record equal to the row is tracked like any
other, stays tracked while unchanged after the row is edited, and is offered with
a deleted site's records; one that differed from the start, or was edited since,
never is.

A Mail profile with `replaceDmarc` makes DNS the authority: its row owns every
DMARC record at its name, hosted `CNAME` and `NS` records included, and later
edits are put back like any other managed record's. A value that differs only in
spacing or tag order is left as written. Only names whose first label is
`_dmarc` count, checked again where the deletions are listed, so no row can take
a zone's or a delegated subdomain's `NS` records. A `v=DMARC1` row at any other
name is refused, except the `_report._dmarc` ones that accept another domain's
reports, and so are two rows for one filled-in name. A stored profile with either
can still be saved, and its other records are managed: a misplaced row only adds
what is missing, and at a name with two rows DMARC is left alone. Between a
site's roles the Mail profile's row stands for the HTTP profile's, which never
replaces anything.

The planner compares the levels (`p`, then `sp`, then `pct` at the same `p`)
and puts a warning on each change that weakens one or takes it from a host, whose
level cannot be read, and on a subdomain's new record below what its zone sets
for subdomains. The review that saving, assigning and turning on Automatic
already need lists those sites first. A warned change outside a review that
showed it, such as in a zone that could not be read at the time, waits for one;
the site's other records go on. Where `managed.json` tracks a DMARC record at
the name it is DNS's own, and an edit to it is put back at once; nothing at a
name is tracked anew while a loss there waits.

A name whose own `CNAME`, or a wildcard's, leads to `*.cfargotunnel.com`, directly or
over other names in its zone, is served through a Cloudflare Tunnel, and ending that
would cut it off. One rule covers what DNS writes: `takesOffTunnel` compares which names
the tunnel answers before and after each operation, for every site, DNS-only domain and
panel name in the zone and each address a plan writes. So it also finds a mail record
that ends a wildcard for its own site, one above it, or one beside it under a parent
that had no records, and a `CNAME` that other names lead to. A plan with such a loss names them, and
all its changes wait outside a review that did. Meanwhile no certificate is requested.
It reads a zone by the same functions as the rule for the
[panel hostname](#panel-hostname): what answers for a name, over which `CNAME`s, now and
as each operation leaves it.

`waiting` in `addons/dns/engine.ts` is the one record of what a plan holds back, for a
tunnel, lost DMARC, a new site or the panel hostname. A change can wait for several of
them. One that would show the panel hostname says so (`waits: "panel"`), which brings that
name into its review, and the review then settles every reason it showed, but for a new
site's: that one stays held until its own review.

**Sync DNS** is refused then, as is a verification `TXT` that would end the tunnel for a
name, since giving that name an address instead would cut it off too. **Remove records**
names them in its review. A plan with nothing to write loses nothing.

Cloudflare has no transaction. When a record cannot be created after a `CNAME` or
`NS` in its way was deleted, or a `CNAME` after whatever was at its name, the
deleted ones are created again and the site shows the error, and says so if that
fails too. Records that can stand beside the new one are not put back. A
record whose own delete fails is not created again, as it may still be there; the
next check reads the zone and goes on.

The editor shows a Mail profile's one DMARC `TXT` row as a level and a report
address, not among the records. The server edits that row in place, so other
tags, further report addresses, TTL and **Apex only** stay as written. A `CNAME`,
several rows, or a value without a known level stays among the records. A new
row is **Apex only**, so a subdomain follows its parent domain.

**SPF merging.** SPF follows RFC 7208: existing senders, order, `all` or
`redirect=` ending, and modifiers stay intact while missing profile senders
insert before the ending. Duplicate SPF records with matching endings merge and
save before deleting duplicates. Conflicting endings, macros, fail or neutral
terms before a pass, trailing terms after `all`, a profile `redirect=` the
published record lacks, or merges exceeding ten DNS lookups report a problem
instead of writing.

## Ask first and Automatic

Without a provider connection, the page shows a single Connect Cloudflare or
Connect PowerDNS setup card. Once connected, `.section-shell` splits the page
into Sites, Profiles, Mailcow, Settings, and Activity, with deep links opening
their owning section.

In the Sites and Mailcow tables a status is a word or two; its tooltip and the
window the row opens say why. That window names the zone, its connection and a
wildcard that covers the site. CloudPanel's domain has no such window, so its card
names them.

One global switch controls writing across all profiles and zones. DNS starts in
Ask first, reading providers and reporting waiting changes without writing.
Automatic enforces plans, deletes conflicting records at owned names, and
creates missing zones.

Any edit that alters what Automatic would write, including enabling Automatic,
changing profiles, assigning sites, or changing addresses, Mailcow settings,
new-zone accounts, or zone choices, is planned against live reads and held for
15 minutes in a root-only pending review file with a random token, plan digest,
and current-policy hash. Confirming re-plans and refuses if the policy changed,
or re-prompts if the live plan drifted. Reviews containing any site problem
cannot be confirmed. Renames, Ask-first edits, and switching back to Ask first
save directly.

Legacy per-profile modes read as Automatic only if every assigned profile
enforced. Legacy `zone` blocks on `policy.json` are preserved on save until
`migrateCloudflareEdgeFromDns` finishes, and `cli/repair.ts` skips DNS's repair
hook if startup migration fails while legacy DNS edge state remains pending.

## Server addresses

A wrong address would be written into every site's DNS, so not knowing one is
better than guessing. `{ipv4}` is, in this order:

1. What the operator typed under **Server addresses**, for which nothing is looked
   up: one of several public addresses, a load balancer's, or behind a VPN.
2. The only public IPv4 on an interface. It wins over what others see, because
   traffic to it arrives here even where the server's own leaves by a VPN. With
   several, the one CloudPanel shows, if it is one of them.
3. With none, as behind a router, the address seen from outside.
4. Until that has settled, the address CloudPanel shows, unless the last look
   contradicts it. CloudPanel asks when somebody opens it or `clpctl` runs,
   without checking the certificate, and keeps the answer an hour, so it is known
   only part of the day.

`{ipv6}` is the operator's, or the only global one on an interface. Several are a
question for the operator where they may be there on purpose. Behind a router they
are not: a PC gives itself a stable and a temporary one, or gets one by SLAAC and
one by DHCPv6. There `chooseIpv6` in `lib/addresses.ts` takes one from the
interface of the IPv4 default route, so not a container bridge's or a VPN's, that
the kernel does not list as temporary, deprecated, tentative or a duplicate; one
set by hand first, then by text, so each check picks the same. It reads
`/proc/net/if_inet6` and `/proc/net/route`, which take no command and no waiting,
also for a page. When they cannot be read, or none is sure to last, none is chosen.

Every lasting one reaches the server, so the one in use stays until it is gone or
deprecated: a name keeps the one it has, whoever wrote it, as the router may let in
only that one. Another name gets the one this server's own names have in its zone,
else the one DNS's records have elsewhere or the last check used. A new prefix is
therefore followed once the router retires the old one or its lifetime ends.

**Looking.** Each check, scheduled or by **Check now**, looks once before it
plans; opening a page never does. `addons/dns/public-address.ts` asks Cloudflare's
`/cdn-cgi/trace` at `1.1.1.1`, then `1.0.0.1`: by address, so over IPv4 for certain
and with no name to look up, and with a certificate that covers both. The request
has an empty `User-Agent` and says nothing about the server. It is made only while a
provider is connected and rules 1 and 2 give nothing. Each look opens a connection of
its own, as one that is kept can stay on the line it was opened on.

**Following.** Behind a router and with Automatic on, the root gateway looks too, as
it starts and every 30 seconds (`addons/dns/address-watch.ts`). Once an address
settles that the last check did not go by, it starts the scheduled check, which does
all the writing; so the records follow within about a minute. It starts one check for
an address, so what that one could not write is left to the next scheduled check, and
tries again only while another check runs. It reads the policy at each look, and
writes the file only when the page would show something else.

Both read the saved look again after the answer and replace it at once, without a
lock: what the other saved in that instant is at most one look old, and the next look
puts it right. DNS's own lock would leave the gateway waiting for a check whose
provider does not answer. A check that starts within 20 seconds of a good look goes by
it and does not ask again, so a line that drops once more does not hold up the change.

**Believing.** An address is used once two looks in a row found it, so one wrong
answer, or a line that switches for a moment, changes nothing. Looks less than 20
seconds apart count as one, and one that fails in between does not count. Taking the
typed address out of the field looks at once and uses what it finds, as the operator
sees it in the review, and is refused when it finds none. A look that fails keeps the
last address, and never means there is none. What a VPN misled stays so until a look
succeeds. These are never believed:

- anything while the route to the resolver asked is not over an Ethernet-like
  interface, as with WireGuard, `tun` or `tap`, or the trace says WARP or Gateway:
  it is the VPN's address;
- private, shared (`100.64.0.0/10`), reserved and Cloudflare's own addresses, and
  `25.0.0.0/8`, which Hamachi gives out. While CloudPanel's list of Cloudflare's
  ranges cannot be read, the look fails.

A VPN on the router, and a provider that shares one address among customers, cannot
be told from here.

**While the last look did not confirm the address**, a DDNS client may already have
written the new one. The same goes for CloudPanel's address when the look failed. DNS
then stops a site where it would put the address in place of another one that answers
now, or delete another one because its own is there or in a wildcard, and, once the
look saw another address, where it would write it at all. Records that hold the old
address are no difference, so an ordinary change shows no problem. After the second
look the records DNS wrote follow in Automatic, and in Ask first they show as waiting
changes. Those a DDNS client moved already match. Any other foreign change is put
back as always.

A published SPF that names the old address and not yet the new one gets the new one
in its place, or the old one, soon someone else's, would stay allowed to send. That
is only for an address the server gave up: one that was detected, as the new one is,
and that is on no interface. And it is only in a record `managed.json` has with the
old address and without the new one, kept there until that is written: any other that
names the old one, as in a later edit or another zone, may mean another server.
Beside one typed in, such as a load balancer's, mail may still leave from the old
one, so both stay. The last five are remembered, for a change that comes before DNS
could write the one before it.

Behind a router means that the interfaces have only private IPv4 and there is an IPv4
default route: Docker's bridge on a server with IPv6 only is no router.

A token limited to an address stops working when the address changes, just when
DNS has to write. Behind a router the Connect Cloudflare dialogs of DNS, Redirects
and Firewall therefore suggest no address for it (`tokenAddresses`).

The look is saved in `public-address.json`, where `lib/addresses.ts` reads it for
DNS, Redirects, Firewall, Setup and the CLI. Once nothing keeps it current it goes:
as DNS is disabled, or at the first check that does not look and comes after any
review that may show it has expired.

## Sites with no role

Each full check compares every site with no role with the profiles, by planning
each profile against the site's zone. A profile fits when nothing would change,
and comes near when some of its own records are there. DMARC and an SPF record
that names no sender are on many servers' domains, so they never count alone. A
site whose web records fit no HTTP profile, or whose own A, AAAA or CNAME points
elsewhere, is served elsewhere and left alone, whatever its mail and its
wildcard. A zone's wildcard counts as the address of a name with no such record
of its own.

DNS gives a site its roles by itself only the first time it reads the site's
zone, and only once a full plan for it, Mailcow included, has no change and no
problem. So nothing is written, in either mode; Automatic then keeps the records
as they were. Every other site is only offered its profile under To decide:

- one that comes near, also once its records match later;
- one made after a provider was first connected, also while none is, which
  follows the New sites defaults;
- in an install with a policy or a check from before `takeover.json`, whether or
  not a provider is connected, every site there, since nothing told a site set
  to None from one nobody had looked at;
- one that had a role, also where an older release cleared it after a rollback.

`takeover.json` tells the two apart from then on. It lists as unmanaged each
site whose last role was cleared, by assigning None, deleting a profile or Undo,
each given None while it had none, and each left with **Leave unmanaged**. Those
are never offered or taken over again until given a role. All of this holds for
a site by its CloudPanel ID: one made again under a deleted site's name is a new
site, and Undo leaves its roles alone. As a restore can change every ID too,
such a site is only offered its profile. What was decided on a site is
remembered while a read of the panel database lacks it. A damaged file counts as
one not written yet. The file is separate from the policy, so what a check
learns leaves an open review valid.

A site stays open, neither offered nor passed over, while its zone cannot be
read, is pending, is in no connection, or is in more than one; its row says
which. DNS-only domains, the panel's own names and redirects served at the edge
are never compared, and a redirect's stand-in takes an HTTP role only.

Under To decide, sites with the same profiles and the same changes share one
answer. **Use** assigns the profiles, with the review Automatic needs. **Keep as
they are** reads the zones again, refuses unless each still differs as the page
showed (`decisionKey`), saves the profile changed to what is published, and
assigns it only if a second read then shows no change; it is not offered where
only Mailcow lacks the site. **Undo** reverts only sites whose roles were never
changed since. All of it is for administrators, enforced by the server as for
the rest of the page.

## DNS-only domains

Administrators can add up to 500 `MAX_DOMAINS` domains with no CloudPanel site
via admin-only `add-domain` and `remove-domain`, assigning Mail and optional
HTTP roles planned under the same switch, review, log, and lock. Adding refuses
existing CloudPanel sites including hidden stand-ins, duplicates, and the panel
hostname; panel hostname setup likewise refuses listed domains. Removing
refuses domains that now have a CloudPanel site.

`adoptNewSites` never prunes listed domains. When a site is created at a listed
domain, it takes over the domain's roles and gains the default HTTP profile if
unset. Removing a domain keeps its live records under deleted-site orphans.
Admins can trigger `provision` via **Apply now**; non-admins and certificate
requests require a real site.

## Redirects' domains and stand-ins

DNS reads Redirects' state through `lib/redirect-domains.ts`, without importing
Redirects and whether or not it is enabled:

- **Row warning.** Rows matching a redirect source or its served hosts show a
  "Redirected" badge that links to Redirects; DNS still plans them normally.
- **Stand-ins at the edge.** Blank static stand-in sites adopt the default HTTP
  role only, never the default Mail role. While Redirects serves the redirect
  at Cloudflare's edge, determined by `readEdgeSources` from Redirects'
  `status.json`, DNS excludes the stand-in so it never overwrites `AAAA 100::`
  placeholders, preserving its roles, site ID, and tracked records. A redirect
  set to `mode: "local"` is never excluded: DNS points it at this server. If
  `status.json` is unreadable or untrusted, all other stand-ins are excluded; if
  stand-in metadata is unreadable, all edge-served source sites are excluded.
  Other addons exclude stand-ins via `lib/stand-ins.ts`.

On upgrade, `upgradeSavedPolicy` turns v1 redirects that carried mail profiles
into DNS-only domains; DNS preserves v1 `redirects` in `policy.json` until the
Redirects migration finishes, ignoring them on v2 reads.

## Panel hostname

The panel hostname, **CloudPanel's domain** on the page and in Setup, is planned
alongside sites and DNS-only domains with a fixed `A` and `AAAA`-only profile
and no mail. Saving requires a DNS connection, refuses existing site domains,
and exposes CloudPanel's current custom domain for one-click adoption when
unset. The UI includes a Random generator producing an eight-character
unambiguous lowercase label starting with `a-z` and continuing with `a-z` and
`2-9` excluding `i`, `l`, `o`, `0`, and `1`. Because Let's Encrypt publishes
leaf names to Certificate Transparency logs, a random name deters casual
guessing while [Panel access](firewall.md#panel-access) enforces access control.
Setup asks only for the name in front of one of the connected domains, with a
random one filled in while none is saved. A whole name typed or pasted there is
never saved as another: one under a connected domain is split, and a connected
domain itself stands as typed. Any other with a dot could be meant either way,
so Setup has the domain or **As typed** chosen before it saves. A wildcard does
not spare it: CloudPanel requests its certificate for one exact name. DNS's page
takes any name, as does Setup, since DNS can create a zone; while no connected
domain is known or the saved name is outside them, Setup has one plain field.
Records track as orphans on removal. While this name or CloudPanel's custom
domain is a CNAME to a Cloudflare Tunnel, no plan touches it, whichever entry or
row covers it, as addresses in its place would cut the panel off. Where a wildcard or
another name leads it there, its record waits for a review as a site's does, and its
rules are not written before that.

On Cloudflare the name is proxied from the start, so its record never publishes
the server's address. CloudPanel requests its certificate by HTTP-01 and redirects
HTTP to its own self-signed certificate, so behind the proxy the check fails on a
redirect loop under Flexible, on the certificate under Full (strict), and on a
closed port 80. `addons/dns/panel-acme.ts` therefore keeps two rules, each for
`/.well-known/acme-challenge/` at that one host:

- `http_config_settings`: `set_config` with `ssl: "full"`, which accepts any
  certificate at the origin. The last match wins, so it stands after every
  enabled rule that sets another mode and is moved to the end when one follows
  it. None is made where a rule for the whole zone, such as Firewall's, already
  has that effect.
- `http_request_dynamic_redirect`: a 302 from HTTP to HTTPS at the edge, so the
  origin's port 80 is not needed.

Both have the ref `clp_dns_panel_acme_` and a hash of the host. They are created,
changed and deleted one at a time; Firewall and Redirects skip that prefix
(`isPanelAcmeRule`), so a rule is no zone default, conflict or redirect there,
unless someone edited it to match more than that host's check.
The review lists them before the record, and they are written before it, also
where the end of an unproxied wildcard gives the name its own record.

A rule counts as impossible when the token's policies lack **Config Rules: Edit**
or **Single Redirect: Edit** and it is not there yet, or Cloudflare answered 400
or 403. A review, check or removal that involves the name reads a token's policies
again if they lacked one of the two when last read, as it may have been added
since. A 400 to making the phase's ruleset is first taken as someone else having
made it: it is read and the rule added. Without the first rule, or in a zone that
is not active, records are unproxied until the certificate is there, checked by
`lib/panel-custom-domain.ts`, or until the rule can be made; without the second
they stay proxied. A `note` in the plan, one sentence in the review and on the
card, says what that means and why. What a confirmation ends with that its review
did not say, such as the limit of rules, which shows only on writing, leads to
another review (`panelRefused` in the pending one), of the same kind as the
first: on the DNS page with the sites the record takes a wildcard from. The
hostname is saved by then, so if that review is left, the checks plan the name
and its changes wait as below. A run that is not for the name does not read its
rules, and takes its record as proxied or not as it is. A timeout or 5xx is no
refusal: nothing is written until the rules can be read and made.

Without an administrator's agreement, no write shows anything at the name on
Cloudflare that it did not show before. `newlyShows` in `addons/dns/engine.ts`
is that one rule: it applies a plan's operations in turn and compares what
answers for the name, its own records or else a wildcard's, where a proxy or a
tunnel shows nothing and a CNAME within the zone shows what its target does. Every
plan and write goes by it, and `tests/test-dns-panel-shown.test.ts` goes over what
a zone can hold, looking after every request. The name's own changes then wait
together, and the card offers the review. An administrator agrees by confirming a
plan that shows it. `panelShown` in `status.json` keeps the name for that, so
checks can follow a changed server address, once it is
[believed](#server-addresses), and put the record back. Without it a new address
is one the name did not show, and waits. It ends once the name is proxied, a
proxied plan is confirmed, or the hostname changes. What a provider without a proxy shows is no such agreement. 2.5.0 kept no
such thing: what it left unproxied on Cloudflare, by records of its own or a
wildcard, counts as agreed to, which the first run saves.

A write for another entry can do that too, or leave the name with no address: a
wildcard is added, deleted or loses its proxy, or a record below the name comes
or goes. `keepPanel` first gives the name its own record: proxied if the rules can
be made, or if it was proxied already. Where that cannot be, a site's records that
show the name wait (`waits: "panel"`), its others are written, and its page and
the card offer one review of both. If the record fails for now, or the write is a
verification TXT record or a removal, that write is refused. A delegated user's
always is, without naming the hostname. In Ask first DNS gives no name a record,
so a removal may take the address away there, but still not show it.

A proxy that is on stays on whatever happens to the rules or the certificate. That
holds for the name's own proxied record, which then stays beside a wildcard, and,
once CloudPanel uses the name, for a proxied wildcard that covers it. The
certificate watcher runs `sync-panel-host`, which reaches Cloudflare only for an
issued certificate of a name that was last seen unproxied, and never under Ask
first; its three-second follow-up pass catches `/etc/.clp_custom_domain` written
right after the cert.

Cloudflare applies a new rule within seconds and does not say when it has done so
everywhere. A confirmation within ten seconds of one being written, by any run
(`panelRulesAt`), answers what is left of them as `waitMs`, and the Custom Domain
helper submits CloudPanel's form only after it, if its dialog is still open. The
browser waits, so `dns.lock` is free meanwhile. Asking Cloudflare's edge instead
would tell of one location, while Let's Encrypt checks from several.

The rules are tracked in `managed.json` beside the host's records, as DNS wrote
them and with their own zone. Once the hostname is removed or another, they are
listed and removed with those, and only while unchanged, name and ref included.
Once the zone of the records is gone, rules of an earlier zone stay listed. A site or DNS-only
domain that takes the name has its own records tracked there, and the rules are
still offered, alone. A rule the token may not delete stays, as the review says,
and stays tracked; a removal that fails halfway keeps what is left.

### Custom Domain helper on Admin Settings

`addons/dns/inject/custom-domain.ts` injects an optional `custom-domain-dns`
helper into `Admin/Settings/index.html.twig` using unnamed controls so Symfony
rejects nothing. It warms CSRF via `/addons/dns/api/session` and queries
`panel-host-helper`, answered from local state without taking `dns.lock` or
calling providers; with no DNS connection it renders nothing.

When connected, it adds the Random button, a connected-zone `<datalist>`, and
**Write its DNS record**, ticked for a name in a connected zone, with
CloudPanel's own Save moved beside it. CloudPanel's line that a record is needed
shows only while that is off. Submitting with it ticked posts `{ name, prepareOnly:
true }` to `/addons/dns/api/panel-host`, planning only the panel hostname
against live records in both Automatic and Ask first modes without touching
other sites or Mailcow. Confirming posts `/addons/dns/api/confirm`, writes only
the panel hostname without altering `policy.automatic`, and returns zone
status, nameservers, `zoneCreated`, and `waitMs`. If the zone is not `active` or
was just created, including newly created PowerDNS zones awaiting registrar delegation,
the helper halts CloudPanel's form and renders `lib/nameserver-notice.ts` with
copy buttons; otherwise it submits CloudPanel's form once.

`follow-domain.client.js` then takes the browser to the saved domain, with or
without a DNS connection. CloudPanel answers a save with a redirect to the
address it was sent from, and removes the previous domain's vhost first, so
whoever worked there would land on a page that is gone. The script therefore
sends the form itself, treats a redirect or a lost answer as saved, and goes on
only once an image loads from the new domain, which takes a trusted certificate
and CloudPanel behind it. What keeps that from loading, such as a sign-in at
Cloudflare Access, leaves a link. An error of CloudPanel's shows on the page.

## Cloudflare connections

DNS, Redirects, and Firewall share root-owned Cloudflare connections under
`/var/lib/clp-addons/cloudflare/` via `lib/cloudflare/store.ts` and the Connect
Cloudflare dialog in `lib/cloudflare/connect-dialog.ts`. Its link opens
Cloudflare's form for a new token with every permission any addon can use
(`TOKEN_TEMPLATE`), so one token serves them all and turning something on later
never means editing it. That includes Cloudflare Access and the tunnel, which
reach the whole account: the token is readable by root only, the dialog asks to
limit it to the server's addresses, and whoever wants a narrower one takes
permissions out in Cloudflare's form. What a narrower token lacks is still
required only once something uses it, and is then named.

A connection's row has **Edit token**, which opens the token at Cloudflare in
another tab. Its other window, for the name and a replacement, keeps the guide
to a new token folded, unless the saved one stopped working. The same link stands
beside what a token lacks in the window of a site or redirect, on a zone in
Firewall, in Panel access and in Setup's Action needed; it names only the
missing permissions. Such an error carries `TOKEN_LACKS`, by which a page knows
it. For half an hour after the link was pressed, `cfAfterTokenEdit` has every
token read anew each time the page is back in view, through the manager's
`cloudflare-check`, which also drops what Cloudflare refused before the edit. The
page's own check follows until its result was shown for what that read said, and
each time while a token cannot read itself, so what was added counts without
another click, also when it took several visits or a check failed. It says
nothing when it succeeds, and never draws over an open window, picked rows or a
form's field that differs from its saved value (`cfInUse`): it is then due at the
next return. A search box keeps its text and holds nothing back. A link
names its check, one of `TOKEN_CHECKS`; no text of a caller becomes code. In a
redirect's window it does nothing while something typed there is not saved.

`lib/cloudflare/tokens.ts` is the single definition of every permission's
dashboard label, template key, API group names, scope, consumer among `dns`,
`redirects`, `edge`, `panelGate`, `panelTunnel`, and `shared`, and purpose. The
template URL uses Cloudflare's documented keys plus undocumented dashboard keys
`config_settings`, `zone_waf`, `dynamic_redirect`, and `argotunnel`; because
Cloudflare drops unknown keys silently, the dialog also lists every permission by name and shows
detected server IPs for Client IP Address Filtering. Refusals returning bare
"Authentication error" are reported with the required permission label.

### What a token holds

Saving a connection and running a full check verify the token and read its
policies from `/user/tokens/{id}` or `/accounts/{account}/tokens/{id}`, needing
API Tokens: Read or Account API Tokens: Read. Partial checks (but for
[the panel hostname's](#panel-hostname)), timeouts, 429s and 5xx failures keep
the previous read, with the connection's
accounts and zones and each site's zone; `withLastRead` in
`lib/cloudflare/store.ts` decides it for every addon. A token Cloudflare
refuses or calls inactive keeps none of it. Without self-read permission, the
connection still works and displays permissions Cloudflare refused; partial
checks accumulate refusals, and a full check clears those of permissions it saw
work, so one addon's check never clears what another found. Refusals always
override policy reads.

Policies are stored in `status.json` as allow and deny grants and evaluated
locally in `lib/cloudflare/access.ts` with zero page-load API calls:

- Permissions match by group name because Cloudflare omits group IDs; Write
  satisfies Read. A nameless group marks the whole read unavailable.
- Resources cover `com.cloudflare.api.account.zone.*`, zone IDs, account IDs
  covering their zones, nested account and zone maps, and user tags. Deny
  overrides allow. Unrecognized resources mark affected permissions unknown
  only where they could flip the result.
- Zone permissions check every listed zone and account permissions check every
  listed account, naming up to three lacking targets. With nothing listed, only
  wildcard grants with no deny count as held. Reach summarizes DNS Write allows
  minus overlapping denies.
- Required versus optional rows depend on the viewing addon via
  `listedPermissions` scope flags, which require only what a feature in use
  needs: DNS its DNS: Edit and self-read, and Zone: Edit and Account Settings:
  Read on the connection it has a zone to create through or is set to put new
  zones in (`createsZones` in `addons/dns/engine.ts`). The rest is optional,
  shown as "Not added" or unknown and never missing.
- `connectionPermissions(stored, edge, options)` feeds Setup's Action needed;
  `cloudflareTokenHolds(connectionId, permission, zone)` lets other addons
  check permissions offline, returning `null` when unknown.
- `tokenEditUrl` links to a user token's own page by the ID Cloudflare returns
  when it verifies the token, an address Cloudflare does not document. An
  account's token, and one read before the ID was kept, link to the list.

Tokens verify before saving. Each site matches the longest active zone across
connections, ignoring moved, deleted, and deactivated zones. One zone reached
by two tokens defaults to the first connection; same-named zones in different
accounts require an explicit choice, and an unreachable chosen zone prompts
again instead of falling back. Missing zones are created for the registrable
domain in the configured or sole reachable account, reporting a problem when
multiple accounts exist with none chosen. While any connection cannot be read,
unmatched sites read as unreachable rather than missing so existing zones are
never duplicated elsewhere.

## Mailcow

Mailcow-linked profiles add missing domains with `key_size: 0` so Mailcow skips
auto-generation, then duplicate or generate the configured DKIM key; existing
keys are kept verbatim. Shared-mailbox sender lists are read fresh, appended
with missing `@domain` entries, written in one call, and read back; Mailcow
lacks compare-and-swap, so missing lists are noted rather than overwritten.
Mailcow domains are never deleted.

Mailcow takes one hostname, or HTTPS origin with port, reused as
`{mailcow.host}`. `list` offers relay host and username imported read-only from
SMTP Relay's root-owned config without passwords; values copy into DNS settings
on save so later SMTP Relay edits never alter DNS without a review.

Removing Mailcow clears its key and settings immediately without review and
touches nothing remotely. Domains assigned a Mailcow Mail role stay assigned,
showing warning badges, an Action needed item pointing to `#mailcow`, and plan
problems holding their records until reconnected or reassigned.

## New sites and certificates

Through `newSites` in [Platform integration](platform.md#new-sites), new sites
receive default HTTP and Mail roles and, when Automatic, write records within
seconds ahead of SMTP Relay. When Automatic and Panel Tweaks' `autoSsl` is
enabled in its trusted root-owned `tweaks.json`, `sync-sites` and `check` also
enqueue new self-signed sites with an HTTP role created within
`NEW_SITE_WINDOW` of 15 minutes into `ssl.json`.

A new site writes records at empty names, including a missing `*.{domain}`, and
its own site and `www` addresses immediately without review. If its profile
would update, delete, or add beside existing records at other names, the site is
held: own address records and Mailcow domain and DKIM creation still proceed
while other changes and shared-mailbox sender updates wait for review, and `www`
is omitted from cert names while an apex wildcard is held. An empty panel read
never alters assignments. A new site at the panel hostname, or at a panel
identity hostname or alias, receives no roles.

Panel Tweaks' completion page calls `POST /addons/dns/api/provision`, reachable
by non-administrators for sites verified via `panelUserOwnsSite`. It returns
readiness, a generic reason for non-admins to hide sibling domains and provider
errors, pending or newly created zone nameservers, `zoneCreated`, and cert names
from HTTP profile addresses or unobstructed wildcards only. Non-admin calls hit
providers only for sites created within 15 minutes and reuse cached checks for
older sites to protect `dns.lock` and rate limits. The pass that gives a new
site its roles also answers for it, unless its DNS is not ready yet, which is
tried once more, without creating a zone for a non-admin. Newly created zones
record `connectionId:zoneId`, timestamp, and nameservers in `status.json` for
`NEW_SITE_WINDOW` so `provision` pauses immediate Let's Encrypt issuance even on
PowerDNS Native zones that immediately report `status: "active"`. With `--ssl`,
`provision` records an automatic SSL request. `shared` in its answer has the page
call `POST /addons/dns/api/certificate`, the first attempt at a
[shared certificate](#shared-certificates), instead of posting CloudPanel's form.
The 15-minute pass goes on after two minutes, then 5, 15, 60, and 360 minutes up
to five attempts, or hourly without end for a shared one, saving the count before
each. As in a manual retry, `dns.lock` is free meanwhile, so each site is judged
again, by its last saved plan, when its turn comes. Real certificates end the
request; unassigned sites drop it.

On a site's SSL/TLS tab, users with admin or delegated DNS access fetch
`GET /addons/dns/api/site/detail?cached=1` to render a compact DNS and SSL card
with a Retry Let's Encrypt button when `Site Write` applies. For anyone else, or
when that fails, `GET /addons/dns/api/site` displays `lib/nameserver-notice.ts`
with per-nameserver copy buttons while the zone is pending. Both answer from
cached state with zero provider calls or lock waits. The injected
script's API URL is written server-side, never read from the page.

## Shared certificates

`addons/dns/shared-certificates.ts` keeps one certificate per zone that DNS
writes, `example.com` with `*.example.com`, for all its sites. Every name a
certificate is issued for stays on public Certificate Transparency lists, so a
certificate per site would give each subdomain away; a wildcard shows none.

- **Names.** `sharedNames` alone decides them, and sites with the same names share
  one. A deeper `a.b.example.com` gets `*.b.example.com`, which shows `b` only. A
  name below the zone is never ordered except as a wildcard. A zone that is a
  subdomain itself is named for its own site, and sites below it get its wildcard
  alone. `www.shop.example.com` is not covered, as that would take showing `shop`.
- **Which sites.** `sharing` answers with the names, `own` or `wait`. The names need
  Automatic, an HTTP role, an active zone a connection reaches, and a token not
  known to lack DNS: Edit. `own` is for a site DNS positively does not manage. A
  missing zone is that only where the plan says `noZone`: there is no connection, or all
  answered and there is no account to create it in, or a token or provider that cannot. Every
  other missing zone, such as one in two connections or with two accounts and none
  chosen, one not created yet, a role that could not be planned or a provider that
  does not answer, is `wait`, as is a pending one: nobody asks for a certificate.
  Whoever creates a site thus
  gets a certificate only where DNS would already point that name here for them,
  and never its key: that is in root's state and CloudPanel's database, and
  `/etc/nginx` is closed to site users.
- **CloudPanel's own method** stays for every other site. For a shared one it
  stands in only at a registered domain and its `www`, on a placeholder or in the
  last seven days, only after an order really failed, and then after an hour, six
  hours and once a day. A subdomain never falls back, as that would publish it.
  For the same reason only names still secret make a site `wait`: one that serves
  nothing but registered domains and their `www` gets CloudPanel's own meanwhile.
- **One way in.** `giveCertificate` serves the page of a new site, **Retry Let's
  Encrypt** and the pass. Redirects, Instatic and Stager ask by
  `lib/site-certificate.ts`, which runs `clp-addons action dns new-certificate`,
  so they import nothing of DNS. While DNS fails the answer is `pending`, not
  CloudPanel's method. Redirects, which holds its lock meanwhile, adds `--later`,
  and DNS orders in its own next check.
- **Somebody else's certificate.** `clpctl site:install:certificate` removes every
  other certificate of the site but self-signed ones, and CloudPanel calls ours
  imported like an uploaded one. Ours are told apart by fingerprint from
  `certificates.json`, never by issuer. Right before each install all the site's
  rows are read: one imported certificate that is not ours, used or not, leaves the
  site alone. So does a Let's Encrypt one that has, or whose vhost serves, a name
  the shared one lacks. The site's own `www` and `www1`, which CloudPanel writes into
  every vhost, count only when the certificate has them. On a placeholder, or on
  ours, other vhost names do not count: neither covers them, and leaving the site
  alone would leave it without a certificate.
- **A lost record.** A damaged `certificates.json` is an error and an Action needed
  item, since read as empty it would make ours look uploaded. With the file gone,
  an imported certificate near its end with exactly the shared names is reported,
  never replaced. A fingerprint stays on record while a site has the certificate,
  and a failure dated in the future holds nothing up, so a wrong clock heals.
- **Installing.** Key, certificate and chain go to `clpctl` as root-only files in a
  root-only directory, removed whatever happens. It counts once the database has
  the new fingerprint.
- **Renewal.** In the pass, which asks Let's Encrypt for its window every few hours.
  The old certificate stays until the new one is checked. Sites get it one after
  the other, past any that fails; the next pass finds those by fingerprint. Failed
  orders are tried again after 10 and 30 minutes, 2 hours, then every 6, and after a
  week of failing once a day. A CloudPanel certificate moves to the shared one with
  a third of it left, well before CloudPanel's own renewal at seven days, at most
  ten sites a check. None moves while a renewal fails, or to one that ends sooner.
  The check starts no order after ten minutes and no install after 25, as it is
  stopped after 30.
- **Telling the administrator.** Action needed from 14 days before the end: twice
  CloudPanel's seven days, since nothing else renews a subdomain, and only once two
  checks in a row found the site behind, as 45-day lifetimes start renewal just a
  day before that. **Retry Let's Encrypt** then works for it too. A site's own pages
  give the reason to administrators only: for a placeholder what the site's own last
  try ended with, the order or the installing. After a retry by hand that failed,
  the check starts over with the site's tries.
  The addons have no mail to administrators to use for it.
- **Looking up.** `challenge-lookup.ts` asks the zone's nameservers directly and
  takes only authoritative answers, by whichever address answers. A silent one is
  waited for half a minute, then left out. Where none can
  be reached, `cloudflare-dns.com` is asked over HTTPS, after half a minute, since a
  resolver that misses the records remembers that.
- **Records.** TXT values go beside others at the name with their TTL. A `CNAME` or
  `NS` there, or an `NS` that hands a name above it to other nameservers, is named
  before anything is ordered. Two servers that write the same PowerDNS zone at the
  same moment can undo each other's values, as it replaces a whole set; the order
  then fails and is tried again. A record below a name ends a wildcard's
  address for it (RFC 4592), so for a deeper wildcard the sites concerned get
  addresses of their own first. The change log leaves these records out.
- **CloudPanel's domain** does not use this yet. `SharedCertificates.current` gives
  the certificate without a site. It would go to
  `/etc/nginx/ssl-certificates/custom-domain.key` and `.crt`, with an Nginx reload,
  and has to be renewed before its last seven days, when CloudPanel orders its own.

## The ACME engine

`addons/dns/acme.ts`, `acme-certificate.ts` and `acme-issue.ts` get a
certificate from Let's Encrypt by DNS-01 (RFC 8555), wildcards included.
`issueCertificate` takes the functions that write, remove and look up TXT
values, and its caller installs the result.

- **Records.** All values of an order are written at once, since a zone and its
  wildcard are both proven at the zone's own `_acme-challenge` name. They go on a
  cleanup list first, and an order removes only its own, as soon as the names are
  proven or it fails. `removeLeftovers` is a pass of its own for what runs that
  died left: it takes only what is older than an order can last, so orders can
  run side by side. What cannot be removed is reported and stays listed, and
  `remove` has to throw for a zone it cannot reach. The list has a lock of its
  own, held for a moment; `dns.lock` is for the caller's writes, never for a whole
  order. A damaged list counts as empty, one root should not trust is refused.
- **Looking up.** Let's Encrypt is asked only once every authoritative nameserver
  shows the records, because five failed checks an hour block a name.
- **Time.** An order has 15 minutes in all and can be stopped by a signal; both
  end every request, wait and DNS call. Removing its records has a minute of its
  own. A refused nonce is replaced, and a `Retry-After` of up to a minute is
  waited for. A longer one goes to the caller as `retryAt`, at most a day away.
- **Lost answers.** Only one loop repeats requests. A check or finalize without
  an answer is sent again only while the order reads as unchanged.
- **Runs that die.** `save` gets the private key and the order's address before
  the order is finalized. With them as `resume`, the next run finishes that order
  instead of using up one of five equal certificates a week. An order that came to
  nothing is made anew.
- **Certificates.** A new P-256 key each time. The `classic` profile is named,
  as the others leave out the common name that CloudPanel needs; a name over 64
  characters alone is refused before ordering. What comes back is checked for
  key, names, chain and common name.
- **Renewal.** At a point in the window Let's Encrypt gives (RFC 9773), else when
  a third of the lifetime is left. No number of days is fixed, since lifetimes go
  from 90 to 64 and then 45 days. The order names the certificate it replaces,
  which exempts it from rate limits only within that window, and is made without
  that when Let's Encrypt refuses it.
- **Secrets.** Signed requests go only to the directory's own origin. Let's
  Encrypt's error text is shown with its links, without the tokens, thumbprint
  and signed parts of the run.

## Site DNS tab and delegated access

Each CloudPanel site mounts a **DNS** tab at `/addons/dns/?domain=<domain>` via
`lib/shadow-embed.ts`. Administrators always see it; Site Managers and Users
need `Read` or `Site Write` in `/addons/access`, defaulting to `Off`.

- **`Read` via `site-detail`.** Shows assigned role names, zone status, provider
  kind, nameservers, live records versus assigned roles, safe verification TXT
  records, SSL state, and sanitized diagnostics hiding connection labels,
  account names, tokens, sibling domains, wildcard blockers, and upstream error
  text. Records under other CloudPanel sites, stand-ins, DNS-only domains, or
  the panel hostname are excluded. An administrator's live reads are cached for
  60 seconds and dropped on writes; a non-admin's never are, since CloudPanel
  can change who owns a site unseen. During provider backoff `site-detail` falls
  back to stored plans and records 429s under `dns.lock`.
- **`Site Write`.** Adds `site-sync` for already-assigned roles under Automatic,
  `site-retry-ssl` on ready self-signed sites, and verification TXT create and
  delete via `site-txt-add` and `site-txt-delete`. No panel user's own call
  creates a missing zone; checks, new sites and administrators do. Neither TXT
  nor sync writes for another site: when the planned record changes (additions,
  updates, wildcard deletes, and Mailcow's DKIM included) would end an address
  or CNAME wildcard serving another site (including Redirects stand-ins), a
  DNS-only domain, a name of the panel, or any name another role writes in the
  zone, a delegated caller is refused without naming it and without loading
  Mailcow for other sites. A Mail-only site's own name is exempt only when no
  panel name or other role in the zone relies on it. For an administrator both
  write the replacement address records those same-zone roles want first
  (forcing explicit records while the wildcard is still live), propagate
  provider errors to abort the blocking write, and refuse when no role in the
  zone gives such a name an address. Provider write failures return a generic
  error to delegated callers and log details to the journal; validation errors
  return as-is.
- **Manual SSL retry.** Limited to once per site per five minutes, from the
  start of the last one, via `manualAttemptAt` in `ssl.json`. `dns.lock` is held only to check and record
  state while `clpctl` runs under a per-site lock so slow runs never block
  other DNS work or overlap. Checks keep a request with a recent manual
  attempt, so the limit outlives an old finished one.
- **Verification TXT guardrails in `addons/dns/verification-txt.ts`.** Allows
  only the exact site domain or one non-reserved underscore sub-label directly
  beneath it as `_<label>.<domain>`, up to 20 records and 512 printable ASCII
  chars. Rejects reserved labels `_dmarc`, `_domainkey`, `_acme-challenge`,
  `_mta-sts`, `_smtp`, `_tls`, `_bimi`, `_spf`, `_dkim`, and `_caa`, wildcards,
  mail-auth prefixes `v=spf1`, `v=dkim1`, `v=dmarc1`, `v=stsv1`, `v=tlsrptv1`,
  `v=bimi1`, and `v=mta-sts`, non-TXT types, and any TXT written by a DNS role
  anywhere in the zone. Follows Ask first and refuses sites whose roles failed
  to plan, and a TXT that would end the wildcard serving a site DNS gives no
  address; delegated callers are not told which site.
- **Admin-only boundaries.** Fleet DNS, profiles, role changes, connections,
  Mailcow, mode toggle, DNS-only domains, and panel hostname stay strictly
  admin-only. Site-scoped verbs, `provision` and `site-status` included, reject
  DNS-only domains, verify site ownership, and refuse the saved panel hostname
  and panel identity hostnames and aliases even if a site shares that name.
  `--preview-user` works only on `site-detail` and never with `--as-user`.
  Delegated writes log cause `delegated:<user>`.

## Running

Repair queues transient `clp-addon-dns-reconcile` via `queueAddonPass` with a
30-minute bound, re-checking enabled status after taking `dns.lock` and never
holding the global operation lock across provider calls. Writing actions take
`dns.lock`; page reads use the last saved check. Zones process in parallel with
ordered writes per zone. HTTP calls enforce a 15-second deadline, 8 MiB body
cap, and no redirects. When a write gets no reply, the zone's remaining writes
wait for the next check. Any 429 persists `Retry-After`, defaulting to five
minutes, blocking further calls to that provider across runs until expiry.
Paginated Cloudflare lists whose count drifts or repeats or misses entries
retry after 0.5s and 1.5s, then fail if still inconsistent.

## Change log

Every successful Cloudflare, PowerDNS, or Mailcow write logs timestamp, sites,
zone, prior value when known, and cause. Where a record DNS had left as it wanted
changes only because the server's address did, the cause says from what to what. Runs flush writes before replying and
again on exit so partial progress before an error survives. The log keeps the
newest 1,000 entries; Activity shows 10 upfront and the next 190 behind a
disclosure. Provider errors are not logged since they live on the site plan.

## State, secrets and removal

`/var/lib/clp-addons/cloudflare/` stores `connections.json`, `secrets.json`,
and `status.json`. `/var/lib/clp-addons/dns/` stores `policy.json` including
PowerDNS settings, `secrets.json` for PowerDNS and Mailcow keys, last check,
tracked records, pending review, SSL requests, sites left unmanaged, the address found, and change log. Every file is
root-owned `0600`, written atomically, and refused otherwise. Secrets live in
request headers only, never args, replies, or logs, and are redacted from error
text. PowerDNS and Mailcow keys remain bound to their saved URL.

Wanted records track by ID and full record fields. Handing off cleanly to a
wildcard clears the entry. Unassigning a site or returning to Ask first forgets
its tracked records; losing one role trims tracked records via `recordsOwnedBy`
even offline. Deleted sites surface orphans for Remove, after review and only
for unchanged records at names no active site writes or relies on, refusing
when any site in that zone failed to plan, or Keep. When every connection lists
its zones cleanly and none lists an orphan's zone, DNS forgets the records and
logs the zone deleted. Disabling stops writes and the periodic pass without
touching remote records or Mailcow.
