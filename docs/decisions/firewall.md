# Firewall

Firewall controls who reaches the server's sites and ports: per-site
Cloudflare-only access, Cloudflare visitor IPs for logs and PHP, Cloudflare
zone-wide edge defaults, per-rule protocols for CloudPanel's Firewall page,
Panel access, and Hetzner Cloud or netcup provider firewalls.

## Cloudflare-only sites

Firewall toggles CloudPanel's `allow_traffic_from_cloudflare_only` site
setting, switching the vhost access log between `main` and `cloudflare` and
adding or removing `include /etc/nginx/cloudflare/ips;` from CloudPanel's IP
list. Those rules check `$remote_addr`, which stock Nginx before `nginx-common`
1.30.6-2 allows forging via `X-Real-IP`;
[System Tweaks](system-tweaks.md#forged-visitor-ips) closes that by default,
and the card warns while `nginx.conf` still allows it. A Cloudflare Tunnel
connects from loopback, which the list does not hold, so a site reached through
one stops answering.

Bulk updates hold one exclusive addon lock, the `nginx-reload.lock` every
addon's Nginx change takes, and one immediate SQLite transaction, sharing
trusted regular-file checks, owned atomic replacement, and rollback error
collection in `lib/nginx-transaction.ts`. Changes stage all
vhosts, run `nginx -t`, reload Nginx once, and commit SQLite only after reload
succeeds. The stored vhost template changes with the site's row when System
Tweaks has written the access log line into it, so a later render keeps the
restriction. Failures restore vhosts under the SQLite write lock before rolling
back the database.

## Dashboard

The page uses `.section-shell` to split Sites, Cloudflare edge, Panel access,
and Protocols. Sites holds everything that decides who reaches the sites: the
per-site switches with the one for new sites in their head, visitor IPs, and the
Hetzner or netcup card, omitted when the provider is absent and unconfigured.
Port 8443 follows Panel access, so that card links to the other tab. Links to
`#panel-gate-card`, `#hetzner-card` and `#netcup-card` open the tab that holds
them. What an unavailable Panel access level needs is plain text with its
button; amber is for something wrong with the level in force. Unconnected
Cloudflare edge shows a focused first-run connect card. Its zone list puts
conflicts and zones to review first, then errors, pending and in sync, each by
name. On a phone a zone in sync is one line until it is opened, and once one is
picked Select all and Review selected stay at the bottom of the screen, above
Setup's guide bar. Bulk selection confirms changed-site counts and warns when
enabling on unproxied sites, while per-site switches apply immediately. A site
change repaints only the Cloudflare-only card, without asking Cloudflare or the
providers again. Controls stay disabled until a fresh server repaint returns;
failed repaints report completion as possibly stale.

## New-site policy

When enabled, the policy snapshots existing site IDs so only newly created
sites, including recreated hostnames with new IDs, receive Cloudflare-only
access via the shared `newSites` watcher in
[Platform integration](platform.md#new-sites) and 15-minute repair. New sites
change in one Nginx transaction, or one each when that is refused; a site that
cannot be changed is logged and stays out of known IDs for retry without
blocking the others. The policy is written after the sites are changed, so an
interrupted pass is repeated. Manually turning a site off
records a hostname exception that turning it back on clears.

## Cloudflare visitor IPs

Behind Cloudflare's proxy `$remote_addr` is Cloudflare's edge, and behind a
Cloudflare Tunnel it is loopback. Nginx real-IP directives cannot blindly trust
loopback for `CF-Connecting-IP` because CloudPanel proxies PHP from ports 80
and 443 to `127.0.0.1:8080`, where a direct client's forged header would be
trusted, and rewriting `$remote_addr` breaks Cloudflare-only `allow` checks.

**Cloudflare visitor IPs** defaults to on in
`/var/lib/clp-addons/firewall/visitor-ip.json`. Leaving `$remote_addr` intact,
`lib/visitor-ip.ts` builds
`/etc/nginx/sites-enabled/00-clp-addons-visitor-ip.conf` from
`/etc/nginx/cloudflare/ips` to set `$clp_visitor_ip` to a valid
`CF-Connecting-IP` only when `$realip_remote_addr` is:

- a Cloudflare range;
- loopback on port 80 or 443, where `cloudflared` connects;
- loopback on another port with an `X-Real-IP` matching one of those addresses,
  covering CloudPanel's front server and Varnish hops.

On internal hops, `$clp_visitor_ip` falls back to `X-Real-IP` set by the front
server, while `nginx.conf` stops trusting `127.0.0.1` via `#clp-addons:hop ` so
tunnel visitors' `X-Real-IP` on 80 and 443 is ignored. Because the map cannot
distinguish the front server from another local client on port 8080, tunnels
must target port 80 or 443. While CloudPanel's list has no addresses, as after a
bad download, the last map stays and the card says so.

`nginx.conf` points `main` and `cloudflare` log formats and `fastcgi_params`
points `REMOTE_ADDR` at `$clp_visitor_ip`. Error logs, `allow` and `deny`,
basic auth, and rate limits keep `$remote_addr`, so manual IP rules belong in
the front server block. Both files are declared in `FIREWALL_ADDON.conffiles`
for `apt-hook pre` release ahead of `nginx-common` upgrades. Turning on refuses
an unowned map file; turning off restores the lines and removes only our map.
`set-visitor-ip` is covered by `clp-addons lock firewall` because disabling it
reopens tunnel IP forgery. Maintenance Mode shares `lib/visitor-ip.ts`.
Verified in Docker by `tests/integration/integration-visitor-ip.ts`.

## Protocols

CloudPanel's Firewall page resets ufw on every edit with `ufw --force reset`
and adds every `firewall_rule` row as TCP only, plus UDP 443 for HTTP/3, wiping
manual UDP rules. Firewall stores per-rule protocol overrides in
`/var/lib/clp-addons/firewall/protocols.json` keyed by port range and canonical
ufw source such as `"51820 0.0.0.0/0": "udp"`, never by rule ID since restores
and migrations renumber rows. Choosing TCP deletes the entry.

Injected unnamed Protocol fields on CloudPanel's add and edit forms submit to
`set-protocol` before CloudPanel saves, refusing UDP-only on port 8443 and
duplicate port and source pairs. Unmatched new entries linger one hour to
bridge form submission and save; previously matched entries vanish immediately
when deleted or changed.

`clp-addons-firewall.path` watches `/etc/ufw/user.rules` and `user6.rules` and
runs `clp-addons sync-firewall`, which reconciles protocols and then updates
provider firewalls for [Hetzner](#this-servers-rules) and [netcup](#policies).
Once two seconds have passed since either file changed, by its own times, the pass runs under its lock up
to five iterations until ufw's `### tuple ###` rules converge, adding `allow
proto udp` before deleting CloudPanel's TCP rule unless another TCP rule needs
it. Changed rules are recorded so switching back to TCP, turning off the
Protocol switch, or disabling Firewall restores CloudPanel's rules without
touching UDP 443 or unrelated manual rules. Commands use argument arrays and
strict port and CIDR validation. Disabling marks protocols withdrawn under the
lock before restoring ufw so watcher wakes do not reapply them; partial
withdrawal warns rather than blocking disable.

## Cloudflare edge defaults

Zone-wide Cloudflare settings belong to Firewall, decoupled from `addons/dns`
with zero imports verified by `tests/test-cloudflare-store.test.ts`. Pure
planning lives in `lib/cloudflare/edge.ts` so `lib/cloudflare/tokens.ts` and
`lib/cloudflare/store.ts` compute permissions without importing either addon;
runtime control lives in `addons/firewall/edge.ts`.

### Settings and rules

They apply only to the zones that hold a domain of this server: a CloudPanel
site, CloudPanel's own domain, or a domain Redirects forwards (`serverDomains`).
A token's other zones are neither shown nor changed, as they may belong to other
servers. The longest zone that fits a domain holds it, as in DNS; one last seen
through a connection that cannot be read now still counts, so its domains never
fall to the zone above. A zone whose last domain is gone keeps its settings and
rules and leaves the list. Its rules move to `leftRules`, so they are cleaned up
if it gets a site again after they were turned off. An unreadable panel database
fails the check, and while CloudPanel lists no site, as while it is restored, no
zone counts as left.

`EdgeDefaults` manages five zone-wide controls:

- **SSL/TLS mode**: `off`, `flexible`, `full`, `strict`, or `null` to ignore,
  defaulting to `strict`.
- **Always Use HTTPS**: `true`, `false`, or `null`, defaulting to `true`.
- **Full SSL for Let's Encrypt checks**, `acmeFullSsl`, default `true`:
  `http_config_settings` rule setting `ssl: "full"` on
  `starts_with(http.request.uri.path, "/.well-known/acme-challenge/")`.
- **Full SSL for webmail hosts**, `webmailFullSsl`, default `false`:
  `http_config_settings` rule setting `ssl: "full"` on
  `starts_with(http.host, "webmail.")`.
- **WAF skip IPs**, `skipFirewallIps`, max 20 IPv4 or IPv6 addresses:
  `http_request_firewall_custom` rule skipping `http_request_sbfm` and
  `http_request_firewall_managed` for `ip.src in {...}`.

Managed rules use refs `clp_fw_acme`, `clp_fw_webmail`, and `clp_fw_skip`,
recognizing legacy `clp_dns_*` refs and equivalent enabled foreign rules only
when no competing rule overlaps the same target. Because every host serves the
ACME path, any enabled rule after an ACME rule setting another SSL mode
competes with it; new ACME rules append last. Rules apply before zone settings
so ACME Full SSL is active before switching to Full (strict). Each rule is
re-read immediately before update or delete, halting that zone if ref, action,
expression, enabled state, or parameters drifted from planning. Only active,
prior, or tracked endpoints are read so rule-only tokens avoid 403 errors.
`trackedManagedRules` in `cloudflare-edge-status.json` tracks managed rules by
zone ID independently of reachable zones and clears only after a live read
proves removal, preserving cleanup across transient outages. A run
tracks the rules it is about to write before it writes any, so one cut short
leaves none unknown. Rules turned off, paused or moved from DNS
are noted as `cleanupKeys` before the change takes effect, and tracked on every
zone the next run reaches until a read settles them. They stay noted while a
connection cannot be read, as its zones may hold them.

### Approve-once flow and destructive/conflict guards

Root-owned `0600` files `cloudflare-edge.json`, `cloudflare-edge-status.json`,
and `cloudflare-edge-pending.json` under `/var/lib/clp-addons/firewall/`
serialize under `/run/lock/clp-addons/firewall-edge.lock` acquired before
`cloudflare.lock`. Page loads make zero Cloudflare API calls.

1. **Before approval, `approved: false`.** Firewall previews changes without
   writing; per-zone review and confirmation stay refused and hidden.
2. **Approve once via `edge-save` with `approve: true` then `edge-confirm`.**
   Root builds a 15-minute review with random token and SHA-256 plan digest
   covering target zone, ruleset, and rule IDs plus live rule states.
   Approving needs every saved connection readable and, where they list zones,
   at least one zone read; a later change to approved defaults needs one
   connection. A review plans for about 900 of Cloudflare's 1,200 calls: reading its
   zones, reading them again on confirming, and as many again to write them.
   Rule changes can take more; what does not fit waits as below. That is 75 zones
   at four reads each, those waiting for a decision first. It says how many are
   left, and the checks after it read those: they apply safe changes and hold
   destructive ones and conflicts. Confirming re-reads the same zones, checks config
   hash and digest, applies non-blocked zones, sets `approved:
   true` with `approvedDigest`, and logs writes. When none of those zones can be
   reached any more it approves nothing. After a change to the defaults, also a
   saved draft, a zone not compared with them shows as Pending until a check does. A change that protects a zone
   less needs [step-up](security.md#step-up) when it is confirmed.
3. **Automatic upkeep.** While `approved` and `approvedDigest` match,
   `edge-check`, 15-minute repair, and `newSites` apply safe defaults to new
   zones and to zones changed in Cloudflare since, without per-site review;
   `newSites` reads only zones no check has seen. Cloudflare allows 1,200 calls in five minutes
   for all of a user's tokens, and a zone takes up to four, so a check reads at
   most 150 zones, new ones first and then those read longest ago, and five at
   a time, as Cloudflare also allows 200 calls a second from one address. Up to 150,
   each is read every 15 minutes, and up to 300 every 30; the rest keep their
   last status, and the page says how many were read earlier. Zones Cloudflare
   did not answer for and the others take turns, so ones that keep failing never
   hold up the rest, also when the limit ends a check early, and a refused permission
   counts as granted only once every zone answered after the refusal. A
   zone not seen before waits while any connection cannot be read, as that one
   may hold a zone of the same name.
   Zone reads stop when Cloudflare asks to wait, or when its `Ratelimit` headers
   say less than a quarter of the limit is left, which stays for DNS and other
   servers. That limit belongs to a connection, so its zones take no place of those of
   others in a review or check; a wait Cloudflare asks for holds for every connection. Without those headers, the fixed counts above are the only bound.
   No new zone read starts after 90 seconds, so reads that hang end well before
   the page's four minutes. Listing the zones comes first and is not bounded by it. An operator's review of a single zone may use what is left of
   the limit; an automatic check may not. The zones picked in the table are reviewed
   and confirmed as one, up to the same number a review of all reads.
   Zones not reached keep their last status, and the page shows Cloudflare's
   wait. Saving or confirming before it ends says until when to wait and writes
   nothing; the review stays open to confirm later, with its full 15 minutes after
   the wait, also when it expired up to 15 minutes before, and closes once it has ended.
   A wait that starts between writes is not a zone's error: the next check
   applies the safe ones left, and destructive ones have to be confirmed again.
   A review of picked zones of which nothing was written yet stays open too.
4. **Destructive and conflict guards.** Automatic passes never overwrite a zone
   with an SSL downgrade along `off < flexible < full < strict` or unknown
   mode, Always Use HTTPS turned off, managed rule or WAF skip IP removal, a
   modified or disabled managed rule, a conflicting foreign rule, or zone name
   ambiguity and unavailable `zoneChoices`. For foreign rules, a single
   exact-expression match allows per-zone confirmation via `edge-review-zones`,
   while multiple, compound, or competing foreign rules block until resolved in
   Cloudflare. Saved `zoneChoices` resolve before single-candidate fallback so
   outages never switch accounts. Guarded zones raise Setup Action needed and
   apply only after per-zone confirmation, and stay listed with the error while
   a timeout, 429 or 5xx keeps Cloudflare from being read. Editing approved defaults requires a
   fleet review; pausing disables enforcement immediately without writes.

### Token permissions and upgrade migration

`Zone Settings: Edit`, `Config Rules: Edit`, and `Zone WAF: Edit` in
`lib/cloudflare/tokens.ts` are required on Firewall once the defaults are
approved, where active or while `trackedManagedRules` awaits cleanup as
`pendingRuleCleanup`, and optional before that and on DNS.
`readFirewallEdgeNeeds` in `lib/cloudflare/store.ts` exposes those needs to DNS,
Redirects, and Manager. `firewallPermissionScopes` there requires Cloudflare
Access's and the tunnel's permissions only on the connection each was set up
with. See [DNS](dns.md#cloudflare-connections) for the shared Connect Cloudflare
dialog, whose token has every permission.

`migrateCloudflareEdgeFromDns` in `addons/firewall/migration.ts`, invoked from
`cli/addons.ts` under `dns.lock` then `firewall-edge.lock` then
`cloudflare.lock` with full rollback on failure, moves legacy `zone` blocks from
`dns/policy.json` into `firewall/cloudflare-edge.json` without importing
`addons/dns`. The options arrive approved where DNS was keeping them: on and
Automatic with Cloudflare connected, and one set of options across the profiles
in use. Domains whose zones DNS did not write at its last check, by the plans in
its `status.json`, are kept in `askFirst`: a zone that holds only those shows as
Needs review until it is confirmed once, also when a new site joins it
(`askZones`). Approving or changing the defaults ends that too, for the zones
that review covered. Otherwise the options arrive unapproved with a
`migrationNote`, which raises an Action needed item until an administrator
approves them, and zones keep what they have. The note also names disagreements
across profiles, including unmanaged beside set values or distinct WAF skip
lists after IPv6 compression, and rules not on in all of them; combined skip
lists over 20 IPs, `MAX_SKIP_IPS`, refuse migration cleanly. Where DNS was
applying them (enabled and Automatic with Cloudflare connected), migration
enables Firewall with `autoEnableNewSites: false` and `visitor-ip.json` off if
absent, so the defaults stay in force or the note is seen, and live Nginx stays
unchanged. Each Firewall migration removes its source last, after enabling
Firewall and carrying root's lock, so one killed partway runs again in full. If
migration fails during `cli/repair.ts`, repair skips DNS's hook and DNS
preserves legacy `zone` blocks until migration completes.

## Panel access

### The threat

CloudPanel runs on end-of-life PHP 8.1 beside a root File Manager pool, and
`clp-nginx` in `cloudpanel.conf` listens on port 8443 with `server_name _` for
any client and Host. Because PHP parses request bodies before login runs,
pre-auth bugs are remotely reachable. IP allow-listing Cloudflare alone is
insufficient because any Cloudflare account shares those ranges.

### Levels

Panel access is Open, Only through its domain, or Cloudflare Access, admin-only
through the `panel-gate-switch` verb. `panel-gate.json`, the verb and the
`clp-addons firewall panel-gate` command keep the earlier internal name: `on`
means either locked level, `level: "domain"` marks Only through its domain,
and `on` without a level is Cloudflare Access, as earlier state has it. Any
level moves to any other after a review. Each level's Nginx write strips the
other's lines, so the two never coexist.

The card shows the level in force. At Open it adds one more, marked
Recommended: Cloudflare Access when nothing it needs is missing, else Only
through its domain, with what choosing it takes. The rest wait in a closed Other
choices, so ways a server does not use do not read as steps left to do. Until
the page's request is read, nothing is recommended.

Both locked levels prepend a marked block in `cloudpanel.conf` returning 444
if `$realip_remote_addr` is not `127.0.0.1`, `::ffff:127.0.0.1` or `::1`, using
`$realip_remote_addr` because `clp-nginx` rewrites `$remote_addr` from
`X-Forwarded-For` on loopback, and returning 444 unless `$host` is the locked
name, `127.0.0.1`, `localhost`, or `[::1]`. Placed first so later
`if (-f $request_filename) { break; }` cannot skip it. Stripped from
`cli/inject.ts`'s baseline. Local loopback to `127.0.0.1:8443` stays open for
SSH tunnel recovery.

`strength` in `addons/firewall/panel-access.ts` orders Open; Only through its
domain directly or at a name other than CloudPanel's custom domain; the custom
domain through Cloudflare's proxy; the custom domain through a tunnel; then
Cloudflare Access. The verb's step-up rule is `lower`, which the gateway leaves
to the action: it runs the verb and hands on its refusal in
`CLP_ADDONS_STEP_UP`, and a move to a lower strength, or a locked level's move
to another name, throws `stepUpHeld` unless the session passed step-up, as
switching a protection off does. Only root's `clp-addons firewall panel-gate
off` lowers it without step-up.

### Only through its domain

It needs no Cloudflare token and no proxying, so a grey-cloud or
non-Cloudflare panel domain works too.

- **Detection** rests on addresses Nginx sets, which no client header changes.
  `cli/inject.ts` sets `X-Clp-Addons-Peer` to `clp-nginx`'s
  `$realip_remote_addr`, the TCP peer of 8443. While Firewall is enabled, at
  every level, each `proxy_pass` location in CloudPanel's custom-domain vhost
  sets `X-Clp-Addons-Hop` to a key and its own `$realip_remote_addr`, tagged
  `# clp-addons:panel-hop`. The key is 32 random bytes made once in root-only
  `panel-hop.json` beside `panel-gate.json`. The line sits in the location
  because a location's own `proxy_set_header` lines replace the server's; a
  location with none of its own refuses, as one line would drop the headers it
  inherits, and repair takes an earlier hop line out of it. `seenFromRequest` reads both,
  the host from `proxyHostFromRequest` in `lib/request-origin.ts` (a
  standard-port HTTPS name, never an IP, `localhost` or 8443) and whether
  `CF-Ray` is present. The page posts them; root checks their shape with
  `readSeen`, then `readPlan` decides:
  - no host refuses, as only a request through the domain shows it reaches
    this panel;
  - no peer refuses until repair has put the header in; a peer other than
    `127.0.0.1` or `::1`, an IPv4-mapped one read as IPv4, came straight to
    8443, which the lock closes, and refuses;
  - while the custom-domain vhost exists it must hold the hop lines with the
    key, or it refuses; a hop without the key, compared in constant time,
    counts as none;
  - at another name, a hop refuses, as the custom-domain vhost answered a name
    it does not serve; otherwise `CF-Ray` reads as a tunnel, none as direct;
  - at the custom domain, no hop or a loopback hop is a tunnel when `CF-Ray`
    is present, pointed at 443 or straight at 8443, and refuses without it, as
    another forwarder on this server looks the same; a hop in Cloudflare's
    ranges is the proxy, any other hop direct.

  The ranges come from `readCloudflareRangesFrom` in `cloud-firewall.ts`:
  `/etc/nginx/cloudflare/ips` opened without following links, owned by root or
  the panel user, writable by no one else, bounded in size, every line an
  `allow` of a network address no wider than /8 or /16, with both families.
  The Nginx layout does not matter: with a separate `clp-nginx` or one shared
  `/etc/nginx`, 8443's peer is loopback exactly when a forwarder on this server
  made the connection.
- **Proof.** The domain is the request's own host, which shows it reaches this
  panel. No self-probe runs, as it would misread split DNS, `/etc/hosts`, or
  Cloudflare rules that block it. `proxy_set_header` replaces what a client
  sends, and a hop from anything but the custom-domain vhost lacks the key, so
  nothing sent through a tunnel straight to 8443 passes as that vhost. The
  panel's vhost and, when it changes, the custom-domain vhost and Cloudflare's
  list must fit first, or it refuses with each reason. The review's digest
  covers the plan, so a confirmation applies the way in that was reviewed.
- **Port 8443** locks to the domain as above. The domain is CloudPanel's custom
  domain or a name another tunnel or proxy on this server forwards.
- **The custom-domain vhost** takes a rule only at the custom domain through
  Cloudflare. A tagged `# clp-addons:panel-access:start` block after
  `server_name` returns 444 before CloudPanel's rewrite on both ports. For a
  tunnel it refuses any `$realip_remote_addr` but loopback. For the proxy it
  refuses `$clp_addons_panel_peer = direct`, from the http-level
  `00-clp-addons-panel-access.conf` beside `custom-domain.conf`:
  `geo $realip_remote_addr` over `127.0.0.1`, `::1` and the ranges above, the
  list Cloudflare only uses, so no second copy is fetched. The geo file and
  vhost change in one `nginx -t` and reload through `lib/nginx-transaction.ts`;
  a geo file without the `# clp-addons:panel-access` marker is never written,
  and refuses the proxy. Directly, only the hop lines change. A name chosen
  while it was not the custom domain gets the tunnel rule once CloudPanel's
  custom domain becomes that name, since how visitors reach it there was never
  read; the row offers to apply the way in it now reads, with step-up when that
  is looser than the rule in force. System Tweaks' login log goes after these
  lines, so neither addon moves the other's.
- **Order.** 8443 locks first, so no other name gets in while the custom-domain
  vhost changes; if that fails, 8443 goes back as the previous level had it.
  From Cloudflare Access, the state is written, then the certificate goes, then
  Cloudflare's objects are deleted or left for repair.
- **Drift.** The stored domain and way in show as the row's status line, such
  as "Through a Cloudflare Tunnel at panel.example.com". When the page comes in
  another way, the row says so and offers to apply what it now shows, as a new
  reviewed change. Repair and the anchor watcher, which watches
  `custom-domain.conf` itself as CloudPanel rewrites it in place, put back the
  stored level and way in, never a detected one. They regenerate the geo when
  CloudPanel rewrites its Cloudflare list, keep the geo they wrote while that
  list cannot be used, and take every line but the hop lines out of a
  custom-domain vhost whose own `server_name` is another name, as 8443 refuses
  it and nothing there may keep asking for the certificate.

Limits:

- **Directly, the domain is only as private as its name.** Anyone who knows or
  finds it, through certificate transparency logs or DNS, reaches the sign-in
  on 443. It closes 8443 to scanners of the IP, nothing more.
- **Through the proxy, any Cloudflare account can connect** from Cloudflare's
  ranges with that Host; only Cloudflare Access's per-hostname client
  certificate closes that.
- **A name another tunnel or proxy forwards** is as private as that forwarder.
  Whether it is a tunnel or direct is read from `CF-Ray` alone, which a client
  can send; it only labels the row, as both lock the same way.
- **Detection reads the admin's own way in.** Split DNS or `/etc/hosts` can
  make it differ from visitors'; the review names the way it read.
- **The key is only as private as the custom-domain vhost**, which local
  accounts can read, and the panel's PHP gets it as a request header. Both can
  already reach 8443 on loopback.
- **Right after CloudPanel rewrites the custom-domain vhost**, until the anchor
  watcher puts the hop lines back and reloads, a request that passed the
  unmarked vhost while the file already holds them reads as a tunnel. The
  review names it, and the SSH tunnel recovers a wrong lock.

### Cloudflare Access

Cloudflare Access keeps CloudPanel's custom-domain path without requiring a
Tunnel daemon. CloudPanel's `/etc/nginx/sites-enabled/custom-domain.conf`
listens on 80 and 443 and proxies to `https://127.0.0.1:8443/`.

- **Per-hostname Authenticated Origin Pulls.** Root generates a 10-year
  self-signed leaf RSA client certificate with `CN=clp-addons panel gate` and
  `clientAuth`, never a CA, with `O_EXCL` mode `0600` in root-only
  `/etc/clp-addons/panel-gate/`, uploads it to
  `/zones/{zone}/origin_tls_client_auth/hostnames/certificates`, and binds it
  to the custom domain alone. Zone-level shared origin pulls are never used, and
  a hostname that already presents a certificate the addon did not make is
  refused.
- **Custom domain TLS check.** Adds `ssl_client_certificate` and
  `ssl_verify_client on;` tagged `# clp-addons:panel-gate` after `server_name`.
  SNI and Host mismatches return 421; missing SNI hits `default.conf`'s
  `ssl_reject_handshake`.
- **Port 8443** locks to the custom domain as above.
- **Cloudflare Access.** Reuses or creates the account's One-time PIN provider,
  a reusable allow policy containing all active panel users' emails where
  `status = 1`, and a self-hosted Access application named
  `CloudPanel <hostname> (clp-addons panel gate)`, adopting by name if local
  state in `panel-gate.json` is lost.
- **Let's Encrypt bypass.** Creates a second self-hosted Access application for
  `<hostname>/.well-known/acme-challenge` with an everyone Bypass policy so
  HTTP-01 renewals still reach port 443 with the hostname origin-pull cert.
  Recovering an already-expired origin cert under Full (strict) needs
  `clp_fw_acme` or `clp_dns_acme`, temporary Full mode, or SSH
  `clp-addons firewall panel-gate off`.

Origin JWT verification is omitted intentionally: the hostname client
certificate already proves traffic passed the operator's zone and Access edge,
and an inline verifier process failing would lock out the panel.

Root validates both on preview and confirmation, matching a review digest and
changing nothing on cancel: CloudPanel custom domain set, expected vhost
structures, at least one active panel user with an email, shared Cloudflare
token reaching an active zone with a proxied record or unobstructed proxied
wildcard for the hostname, no Cloudflare Tunnel there unless this request came
through it straight to 8443, SSL mode not Off or Flexible with a warning when
unreadable, and token permissions SSL and Certificates: Edit plus both Access
permissions checked locally via `lib/cloudflare/access.ts` without requiring
the DNS addon. A tunnel to port 443 is refused because `cloudflared` presents no
origin-pull certificate, so the custom-domain vhost would turn it away. It is
read from the hostname's own record and from the request, as a record can lead to
a tunnel through another name.

### Order and rollback

Cloudflare Access turns on strictly in order: create cert, upload, enable
hostname origin pull, poll up to 150 seconds for `active`, configure Access,
update `custom-domain.conf` with `nginx -t` and reload, then update
`cloudpanel.conf` with `nginx -t -c` and reload `clp-nginx`. Undo handlers
register before each call and IDs persist immediately so lost replies still
roll back by PEM or name. Failures unwind in reverse, detaching hostname certs
by setting `null` before deleting and keeping One-time PIN since other apps may
share it, and put back the Nginx edits of the level it started from. When the
custom-domain vhost cannot take those back, it keeps Access's certificate
check, never no rule, and the unwinding stops and keeps the certificate, here
and at Cloudflare, with all of Access. Repair puts the level back, then
deletes what nothing asks for. Unfinished Cloudflare
cleanups stay recorded for repair, which strips partial Nginx edits first. Leaving it reverses the order; turning it on again refuses
until prior leftover Cloudflare objects are cleaned. All Nginx edits lock
`operation.lock` before `firewall-panel-gate.lock`, and the Hetzner or netcup
lock comes last. A level change, a confirmed Hetzner or netcup sites switch,
`panel-gate off` and `panel-gate-cleanup` hold the first two across both
Panel access and the provider, so 8443 is always planned from the level as it
stays.

### Getting back in and keeping it

SSH tunneling to `127.0.0.1:8443` always reaches the panel, and root
`clp-addons firewall panel-gate off` strips every Nginx edit offline without
calling Cloudflare, leaving remote cleanup to repair. Choosing Open opens 8443
first; if the custom-domain vhost then cannot change, 8443 locks again and the
level stays, or, when it cannot lock again either, the state records Open with
the vhost's lines left for repair. `panel-gate off` and disabling Firewall
open 8443 first and refuse, changing nothing else, when it stays locked; then
they take out the custom-domain vhost's lines and record Open. Every way to
Open writes the state before the certificate goes, and keeps the certificate and
its origin pulls while the custom-domain vhost still asks for it. Disabling
Firewall also takes the hop lines out, then runs
`action firewall panel-gate-cleanup` as a child while Cloudflare has objects
of Cloudflare Access or, at Open even when stripping failed, a provider has
`gateClosed`. Removing the Hetzner token or the netcup sign-in drops
`gateClosed`, so its notice says 8443 stays closed there, or that it is unknown
when `hetzner.json` or `netcup.json` cannot be read. netcup reads it before
finding the server, which replaces an unreadable `netcup.json`.

Port 8443 at Hetzner and netcup follows Panel access; see
[Port 8443 at the provider](#port-8443-at-the-provider).

Anchor repair and 15-minute repair restore the level's Nginx edits after
CloudPanel rewrites `custom-domain.conf` or upgrades `cloudpanel.conf`, and
never change the level. At Open they also open an 8443 that a change cut off
half way left locked. Once the Cloudflare connection Access was made with is
gone, another that reaches the same zone and account takes over its checks and
clean-up, which finds an application whose id was never saved by its name. If CloudPanel's custom domain changes, the new
hostname is not locked and is refused by port 8443's Host check; Setup flags
it as Action needed until the operator sets Panel access to Open, through the
SSH tunnel if need be, and chooses the level again from the new hostname. Under Cloudflare Access,
the pass repair queues checks Cloudflare drift and syncs active user emails into the
Access policy; `panelGateActionNeeded()` reads only local state and saved drift
for Setup. What the token lacks is saved apart, as `lacking` with the link that
edits it, and stands for every read that failed for want of a permission it
names; of a token that cannot read its own permissions, the reads that failed
name the rest. While it is set, opening the page asks Cloudflare for that token's
permissions again and, once they changed or while such a read is listed, runs the
whole check again, whose result is saved only if Cloudflare answered all of it.
One just added so clears its notice at once, and what it hid
shows at once. Verified in Docker by
`tests/integration/integration-panel-gate.ts`.

### Port 8443 in ufw

At either locked level `planFirewall` deletes the ufw rules CloudPanel made for 8443,
and `8433:8443`, the range its installer opens until its first rebuild.
Nginx refuses those connections already, so this only stops ufw, and the page
that lists its rules, from saying the port is open. It runs in every protocol
mode, the Protocol switch off included. CloudPanel's `firewall_rule` rows stay,
so Open restores ufw from them. A rule the operator added in ufw alone stays, as
nothing could bring it back, and the level still guards it in Nginx.

A level change applies ufw before the providers, under the same locks, and a ufw
that refuses is reported and retried like one. `clp-addons-firewall.path` closes
the port again after each of CloudPanel's rebuilds.

`GET /api/protocols` lists the closed rules' ids in `closed`, and the injected
script greys those rows: Type HTTPS, Source "This server only", the tag "Closed by
Panel access", and Manage, which leads to the card, in place of Delete, since
deleting a row would change what Open restores.

### Cloudflare Tunnel

`panel-tunnel.ts` sets up a tunnel for CloudPanel's custom domain on a server
without one. It is a way in, not a level: Only through its domain then detects it
as it does any tunnel. The card offers nothing when the page came through a tunnel
or the domain's record already points at one. The offer sits in Other choices and
is optional; it says so when the page or the domain's record shows it already
comes through Cloudflare's proxy. A tunnel that exists stays in view.

- **Straight to 8443.** The remote-managed route goes to `https://localhost:8443`
  with `noTLSVerify`, as that certificate is self-signed and the connection stays on
  this server. Let's Encrypt renewals need no rule of their own: CloudPanel writes
  the challenge into the panel's `public/.well-known`, which 8443 serves.
- **Always Use HTTPS.** The tunnel goes past this server's port 80 redirect, so the
  review warns when the zone does not redirect plain HTTP itself. It also warns of
  a name Cloudflare's free certificate does not cover.
- **Order.** Install `cloudflared` from Cloudflare's apt repository when absent;
  create the tunnel; set its route; write the token and
  `clp-addons-tunnel.service`; wait until Cloudflare reports it connected; swap the
  DNS records in one batch, last. State is saved before the tunnel is created,
  with a random name that finds one whose creation was never answered. A failure
  unwinds in reverse. If the DNS cannot be put back, the unwinding stops and keeps
  the tunnel, as the domain may still point at it. The time budget starts before
  the locks, and a change without enough of it left is refused before it starts.
- **The unit** runs as a dynamic user without capabilities, with system calls
  limited to `@system-service`. The token is root-only in
  `/etc/clp-addons/panel-tunnel/token` and reaches it through `LoadCredential`,
  never the command line. A config of its own keeps an operator's out.
  `TUNNEL_GRACE_PERIOD` is 5 seconds, as its default of 30 outlasts the guard on
  stopping it. `ProcSubset=pid` would hide `/proc/sys`, and `IPAddressDeny` would
  need a list of private ranges and cut off a private resolver.
- **`cloudflared`** is used as installed and stays after removal. Set-up takes
  2026.10.2 or later, which Cloudflare asks for since a certificate authority was
  compromised. A tunnel that runs with an older one is kept, and the card and Setup
  say so.
- **UDP, then TCP.** `cloudflared` starts with QUIC (UDP 7844) and goes to HTTP/2
  (TCP 7844) where that is dropped. By its defaults that takes nine failed dials,
  over two minutes, and the unit's 60-second start limit comes first. With
  `max-edge-addr-retries` at 1 it takes two, 10 to 26 seconds, on every start and
  without anything to remember. That is a hidden flag: a later `cloudflared` without
  it would not start with it on the command line, but only warns of it in the
  config, which `SetCredential` holds. `TUNNEL_RETRIES=2` also counts a handshake
  that times out, and keeps the wait between attempts under a minute after an
  outage. The start limit stays, as a process that fell back never tries QUIC
  again: each new start tries both. QUIC comes first because `cloudflared` does not
  notice an HTTP/2 connection that dies behind something answering TCP for it.
- **At a locked level** for the same domain it can be set up too: 8443 already
  admits this server at that domain, and under Only through its domain the card
  then offers to apply the new way in. While Panel access is locked to another
  domain, set-up is refused until Panel access is Open.
- **Removing** restores the saved records first, unless someone has pointed the
  name elsewhere, stops `clp-addons-tunnel.service`, clears stale connector
  sessions (`DELETE .../cfd_tunnel/<id>/connections`) before deleting the tunnel
  so Cloudflare does not reject the delete with 1022 while old QUIC sessions
  expire, and is refused at a locked level. It holds Panel access's locks, so no
  level locks to a tunnel that is going.
- **Repair** keeps the unit current, running and connected without calling
  Cloudflare's API, an unfinished one's too while the unit is there. It holds the
  operation lock, as set-up and removal do. The tunnel may be the only way in, so
  it restarts a running one only when a new start should connect:
  - connected, and both TCP 7844 opens and `https://api.cftunnel.com` answers: for
    a changed unit, or a `cloudflared` upgraded under it (`/proc/<pid>/exe` is a
    deleted file), since the package restarts nothing. From 2026.12.1 `cloudflared`
    can fetch its certificates and server names from that host first, and repeats a
    failed fetch without ever trying the edge. Cloudflare turns this on per account
    through a DNS record, so repair always asks for the host rather than guess.
    While either is out of reach the card and Setup say what the update waits for.
  - not connected at two looks 10 seconds apart, though TCP 7844 opens: UDP has
    stopped, and a process that ever connected over QUIC stays with it. The unit then
    says `TUNNEL_TRANSPORT_PROTOCOL=http2`, as UDP that failed once may do so again.
    That has no way back to UDP, so a unit that is not connecting loses the line.
    The startup host is not asked for: there is no connection left to lose.

  A changed unit replaces the one before for good once it has connected. Until then
  `trial` in the state holds the one before, and whether the unit in place was
  started, so a repair cut off at any step is finished by the next:
  - where the one before was running and the new one fails, the one before is started
    again. If it runs, `refused` keeps the new one from replacing it while it is
    connected. That may have been a short outage, so once the old one is lost or down
    the new one is tried again.
  - while neither connects there is nothing to lose, and each repair starts the other
    one, until one connects. While TCP 7844 does not open it stays with the one before.

  While TCP 7844 does not open the internet connection is taken to be down, and a
  unit that was connected is not restarted. So one that went over to TCP stays down
  if only TCP closes later, though UDP may open again: that is rare, and TCP opening
  or a reboot ends it. Otherwise a unit still connecting is left to systemd, which
  starts it again each minute. Whatever cannot be read leaves the tunnel alone.
  `/ready` says whether it is connected, on the port `ss` shows for its
  process: `cloudflared` picks a free one, where a fixed one could be held by any
  local user and keep it from starting.
- **Setup** shows a tunnel that is down, unfinished, or for a domain CloudPanel no
  longer has.
- **Disabling Firewall and `self-uninstall`** leave it running, with a warning, as
  it may be the only way in. No repair follows, but each start still tries UDP and
  TCP.

## Hetzner Cloud Firewall

On Hetzner Cloud, attaching any firewall makes Hetzner drop all unmatched
inbound traffic, while multiple attached firewalls take their union. Robot
dedicated servers are unsupported.

Server ID comes from `http://169.254.169.254/hetzner/v1/metadata/instance-id`
with a 1.5-second deadline; non-numeric replies hide the card when no token is
saved, caching silence for 10 minutes off Hetzner. Once connected, the ID
persists in `hetzner.json`.

### Firewalls per project

Project-shared firewalls are located exclusively by labels
`managed-by=clp-addons`, `clp-addons-role=web|panel`, and
`clp-addons-access=open` for open ones, never by name; an unlabeled name clash
refuses the switch:

- `clp-addons-cloudflare-web` and `clp-addons-open-web`: inbound TCP 80 and
  443, chosen by the sites switch.
- `clp-addons-open-panel`: inbound TCP 8443 from anyone, chosen by Panel
  access.

Cloudflare ranges come from `/etc/nginx/cloudflare/ips`, accepted only as a
root- or panel-owned non-world- and non-group-writable regular file containing
canonical IPv4 ranges at `/8` or narrower and IPv6 ranges at `/16` or narrower
with both families present. Invalid or missing files fail without writing. To
prevent multi-server rewrite ping-pong between daily refreshes, writers store
file mtime in `clp-addons-ranges-at`; older local files leave newer rules alone
unless the label is more than one day in the future.

### This server's rules

Because attaching any firewall drops SSH, FTP, WireGuard, and other CloudPanel
ports, each server receives `clp-addons-rules-<server id>`, labelled with
`managed-by=clp-addons`, `clp-addons-role=rules`, and
`clp-addons-server=<server id>`. `serverRules` in `cloud-firewall.ts` derives
its rules from CloudPanel's `firewall_rule` table and Firewall's protocols,
cutting out TCP 80, 443, and 8443, and keeping wildcard UDP 443 for HTTP/3 open
only when the sites Cloudflare-only switch is off.

It attaches while any addon role firewall is active and no operator firewall is
attached, staying within Hetzner's five-firewall per-server limit, and detaches
and deletes with the last role firewall. If an operator attaches another
firewall after the addon server-rules firewall is already attached, the addon
firewall stays attached while an addon role remains active (Hetzner unions
attached firewalls' rules, so its allowed ports stay open). The ufw watcher
queries Hetzner only when `rulesHash` in `hetzner.json` changes; repair checks
every 15 minutes.

Beside operator firewalls, which may close CloudPanel's other ports on purpose,
only SSH is offered: when nothing attached admits one of sshd's ports, the
provider's card shows an SSH switch, and `sshPlan` attaches the same firewall
holding that port alone, for the sources CloudPanel's page allows. It opens only
ports an active `ssh.socket` or else sshd's configuration names, since one a user
forwards with `ssh -R` looks like sshd's in `ss`. A `clp-addons-ports` label, or the policy's description at
netcup, keeps which ports, so repair never works them out again. Once no operator
firewall is left, repair gives it the rest of CloudPanel's rules and drops the
mark. The mark is written before the rules, so a change that stops between them
is what repair finishes. Turning it on is refused where CloudPanel's page does not open SSH either,
or a netcup policy drops it first. Turning it off takes no typed name: the same
switch, which the panel still reaches, opens SSH again.

### Attaching and keeping current

Role firewalls attach by server ID, never label selectors. First attachment
creates with `apply_to`; duplicate-name races look up by label; unused detached
firewalls are deleted. Each change plans all addon firewalls together so a
role without its Cloudflare firewall gets its open firewall whenever no
operator firewall covers its ports and they would otherwise close. `clp-addons-rules-<id>` attaches first,
open firewalls attach before removals unless Hetzner's five-firewall limit
forces detaching first, and HTTP/3 updates after attaches. A step Hetzner
refuses rolls back the earlier ones; a Panel access follow stops 20 seconds before its
deadline to leave time for that. After a timeout, network error, 5xx or an
action still running, Hetzner may yet finish the step, so only what came off is
put back and what went on stays, `clp-addons-rules-<id>` included. A failed
undo does not stop the rest. An open firewall stranded beside its Cloudflare
role triggers a card warning and repair removal.

Repair's queued pass checks owned firewalls every 15 minutes; anchor repair
queues it only when the parsed IP-list hash differs from `hetzner.json`. Disabling Firewall leaves
Hetzner firewalls intact so ports are not unexpectedly closed or opened, except
that 8443 follows Panel access going to Open.

### Safeguards

Root computes a digested review on preview and re-verifies on confirmation:

- **Closing ports.** Compares reachability before and after across `sshd`
  ports from `ss`, `ssh.socket`, `sshd -T`, or fallback 22, a second sshd's
  included but no port a session forwards beside them, listening `proftpd` and
  `PassivePorts` where ufw allows them, and CloudPanel firewall rules by
  address family. Closing any port requires typing the server name, verified by
  root. TCP 8443 closing behind Panel access does not count. Unreadable
  CloudPanel rules refuse turning the switch on.
- **Sites and no-effect warnings.** Lists site and custom-domain hostnames
  resolving outside Cloudflare. Those without a DNS record are listed apart, as
  nothing changes for them, but for the `www1.` name CloudPanel adds to a site by
  itself. It names any other attached firewall leaving ports open past
  Cloudflare.
- **DNS lookups.** `resolve.ts` asks the nameservers in `/etc/resolv.conf` for A
  and AAAA records over UDP, then over TCP when the answer is truncated (`TC=1`)
  or none comes, since some networks pass only one of the two. It leaves
  `/etc/hosts` out, where a site is often pointed at loopback. Only NXDOMAIN or
  an answer without records means a name does not resolve. When either type
  cannot be settled, the review warns that the hostname could not be checked,
  because a Cloudflare address of one type says nothing about the other. The
  review looks up six hostnames at a time, which a small local resolver can
  take, and starts none after 45 seconds, leaving the switch time to finish; the
  rest count as not checked.

### The token and Setup state

Read & Write project tokens arrive on stdin, validate as 32 to 128
alphanumerics, verify with `GET /servers/<id>`, and are refused when Hetzner
answers `forbidden` to a `POST /firewalls` without the required name, which
creates nothing: no read tells a read-only token. Any other answer to it lets the
token through, so a hiccup does not block connecting. Hetzner offers other apps
no OAuth or device sign-in, so the dialog takes a paste, which connects by
itself. Tokens store in root-owned `0600`
`hetzner-token.json`, send only via `Authorization`, and redact from errors.
Removal is refused while a Cloudflare role firewall is attached unless Hetzner
is unreachable or rejects the token, ensuring leaked tokens stay removable.
When the metadata service does not answer and `hetzner.json` cannot be read,
the server is unknown, so removal goes ahead and says which firewalls stay
attached is unknown.

`hetzner.json` caches switch state and `seenAt` under the Hetzner lock for
offline `hetznerSetupState`, with `stillOpen` while another attached firewall lets
others reach the sites, which keeps the step to do. Setup marks `hetzner-firewall` and
`netcup-firewall` `hostSpecific`, lists them as not applying until
`usesCloudflare` finds a saved Cloudflare connection or a Cloudflare-only site,
and raises Action needed when `seenAt` is over
one hour old, representing four missed 15-minute repairs.

## Provider firewalls

Repair and the anchor watcher hold the operation lock, which addon toggles,
template changes, and Panel access wait for, so neither asks a provider
anything. They keep the vhosts, ufw, and the tunnel themselves, then queue
`provider-sync` with `queueAddonPass` when Cloudflare Access, the edge
defaults, Hetzner, or netcup is in use. `syncProviders` runs those four in that
order outside the operation lock, each with its own. It reads Cloudflare before
taking Panel access's lock and drops the answer if the level changed meanwhile;
only deleting Access's leftovers holds that lock while Cloudflare answers. That
waits while the vhost still asks for the certificate, starts only once
Cloudflare has answered a call made before the lock, which is also when the
connection to use is chosen, and stops at the first call without a reply. Hetzner and netcup are read without Panel access's lock;
only when port 8443 is out of line does the pass release the provider's lock,
take Panel access's and then the provider's, and read both again, so the level
cannot change until 8443 follows it. Disabling Firewall stops the pass before
it opens anything, while holding both provider locks: a pass cut off between a
request to close 8443 and its end could close it after it was opened again, and
one cut off while signing in at netcup could lose the new sign-in. A watcher that finds the pass running leaves the list to the
next repair.

netcup drops the replies to a tunnel's UDP, and a firewall that changes can end a
connection anywhere. So after each change at a provider, or one that failed,
`queueTunnelCheck` queues `tunnel-check`: 20 seconds later, when QUIC has noticed,
it does what repair does for the [tunnel](#cloudflare-tunnel). Letting replies from
Cloudflare's tunnel addresses in would be a rule in policies that servers of other
releases share and rewrite, and would not help with the operator's own.

Hetzner and netcup share `addons/firewall/cloud-firewall.ts` for IP-list
parsing, role and server-rule generation, attachment planning, review
safeguards, card views, and Setup state. Each provider maps firewalls to a
`Guard` evaluated first-match-wins over port subranges, source-port ranges
where client connections span 1024 to 65535 and port 0 matches nothing, and
address intervals, erring safe on unreadable rules.

The page never waits for either. With a saved credential, `list` returns only
the switch as last seen, and the browser reads the card through the `hetzner`
or `netcup` action, reusing the answer for a minute until a change to a
provider, Panel access, or the protocols.

### Port 8443 at the provider

Port 8443 has no switch; `planFor` derives it from Panel access. At either
locked level, no addon firewall or policy admits TCP 8443:
`clp-addons-cloudflare-panel` is never planned and `clp-addons-open-panel`
comes off. At Open, `clp-addons-open-panel` goes where no operator
firewall covers 8443 and it was reachable, or already there, or only Panel
access kept it off. `gateClosed` in `hetzner.json` or `netcup.json` records that last
case. At Hetzner it also records an open firewall for 8443 the change has yet to
attach, so a Cloudflare firewall that lands late does not leave 8443 closed at
Open: repair attaches it. It is written before the provider change and put back only when the
provider refuses it, so a change the provider may still finish keeps it. It
counts only while an addon firewall or policy is attached, and is cleared once
8443 has followed Panel access to Open, or once none of the addon's are
attached; a held, failed, or inactive-firewall follow keeps it. A change the
provider took without saying it was carried out records `pendingAt`, and for
15 minutes after it a read that does not show it yet never clears `gateClosed`.
At Hetzner, whose changes land one firewall at a time, a later change that
succeeds keeps `pendingAt` for that window, and `gateClosed` too while 8443's
open firewall is still listed and the change keeps it, as its removal may yet
land; netcup's write
sets the whole policy list, so a later success there clears both.
Nothing is attached only to close 8443, and `serverRules` always cuts it from
`clp-addons-rules-<id>`.

`server-access.ts` changes Panel access first and then each connected
provider, both ways, so a provider never closes 8443 at Open or opens it at a
locked level; closing needs no review because the panel already drops every
non-loopback connection to 8443. A provider failure leaves the Panel access
change in place: its notice says so, the card lists the difference, and
repair's queued pass, which runs Panel access before the providers, retries. It follows
Panel access even when Cloudflare's list cannot be read, leaving only the Cloudflare
role's rules. Following refuses, shown on the card and in repair, when it would
close any other watched port or HTTP/3, take `clp-addons-rules-<id>` off while
CloudPanel's rules are unreadable and the server would still filter, exceed
Hetzner's five firewalls, or at netcup leave an operator policy dropping the
ICMP, ICMPv6 or pinned NTP replies the addon's policies let in. Both
providers' API calls stop at the action's deadline, and a provider left with
under a minute of the gateway's 240 seconds waits for repair.
`clp-addons firewall panel-gate off` follows too. `panel-gate-cleanup`, run by
disabling Firewall once Panel access is Open, refuses at a locked level, follows
before deleting Cloudflare's objects, and fails with what it could not open,
since no repair runs after.

## netcup firewall

netcup assigns shared account policies per network interface via the SCP REST
API at `https://www.servercontrolpanel.de/scp-core/api/v1`. Any policy with an
inbound rule switches the interface to default-drop, and connection tracking
covers TCP only.

### Signing in

Root uses OAuth device authorization against Keycloak realm `scp` using public
client `scp` and scopes `openid offline_access`, keeping device codes in
`netcup-device.json` and checking links stay on `www.servercontrolpanel.de`.
Grant completion atomically writes `netcup-token.json`, storing only the
refresh token, and `netcup.json` under the token lock, revoking the new token
and restoring prior state on any failure or server mismatch. Signing in again
to the same account, server and MAC keeps the rest of `netcup.json`, such as
`gateClosed`. Every API pass
exchanges the refresh token under the token lock and saves any rotated refresh
token before using the access token. Disconnecting revokes the refresh token
and deletes both files under the token lock, refusing while netcup's firewall
is active with an attached Cloudflare policy or during non-auth read failures.
SCP user IDs resolve from userinfo `id` or `/tasks` and server `/logs` verified
via `GET /users/<id>`. Tokens and codes redact from all messages.

### This server

Because netcup has no metadata service, the card shows when
`/sys/class/dmi/id/sys_vendor` names netcup or a sign-in exists. Server lookup
matches interface MACs first across all candidates, falling back to non-routed
public IPv4 and global IPv6 addresses with prefix containment accepted only for
`/64` or longer. Lookup probes `GET /servers?ip=` before scanning paginated
`/servers` and skips disabled servers and non-401 4xx interface replies.
Unmatched lookups cache for 15 minutes and page reads cap at 25 seconds.
Missing servers or unset SCP firewalls record non-fatal `seenAt` so Setup stays
quiet; an inactive SCP firewall refuses the switch, and 8443 does not follow
Panel access until it is on.

### Policies

The role policies mirror Hetzner's names and TCP rules plus inbound ICMP
and ICMPv6 from anyone for path MTU discovery and IPv6 neighbour discovery.
Because netcup tracks TCP only, each policy also accepts inbound UDP from
source port 123 solely from pinned `time.cloudflare.com` addresses
`162.159.200.1`, `162.159.200.123`, `2606:4700:f1::1`, and
`2606:4700:f1::123`, plus `ptbtime1.ptb.de` addresses `192.53.103.108` and
`2001:638:610:be01::108`, never wildcard UDP, while netcup allows its own DNS
resolvers natively.

While any addon policy was last seen attached and `systemd-timesyncd` is active
or failed from a prior restart, Firewall writes
`/etc/systemd/timesyncd.conf.d/zz-clp-addons-netcup.conf` pinning `NTP=` to
those six addresses and clearing `FallbackNTP=`, rolling back if restart fails
and removing it only once netcup confirms no addon policy remains attached.
Chrony and ntpd are left untouched with a review note.

Without labels, owned policies match by name plus description prefix
`Managed by clp-addons`, storing list mtime as `, Cloudflare list of <time>`. netcup
refuses a description with HTML's special characters, an apostrophe included, so
none the addon writes there has one.
A policy claiming a newer list is kept only if every rule matches the role's
ports, falls inside this server's Cloudflare ranges, includes both families and
ICMP and ICMPv6, and allows UDP exclusively from all six pinned NTP addresses;
otherwise it is rewritten.

Each server also receives `clp-addons-rules-<netcup server id>` mirroring
[this server's rules](#this-servers-rules) when `rulesWanted` holds and no
operator policy carries inbound rules, ignoring netcup's copied defaults.
Changes update stale policies, then replace the interface's whole policy list
atomically in one call, after reading it again and refusing when it no longer
matches what the change was planned on: netcup has no compare-and-set, so a
policy put on in SCP meanwhile would come off. They wait up to one minute per task and three minutes per
switch under a one-minute lock inside the 240-second gateway limit. HTTP 202
without a usable task ID or timed-out tasks report unknown completion rather
than failure; policies are never deleted because SCP's behavior for in-use
deletes is undocumented. Repair records the list's hash once the policies are
current, even when attaching then fails, and its error says what it did.
netcup enforces 500 effective rules per interface counting each source and port
separately.

## Taking over from earlier releases

Install and repair migrate legacy `cloudflare-ips` to `firewall` via
`RENAMED_ADDONS` in `cli/addons.ts` and move System Tweaks' `firewall.json` to
`firewall/protocols.json` via `addons/firewall/migration.ts` under the old
locks, enabling Firewall with `autoEnableNewSites` off when System Tweaks was
actively applying protocols and preserving withdrawn state as switch-off.
Corrupt or empty files are removed; failed updates revert both moves.

2.2.0's release candidates had a switch for 8443 at Hetzner and netcup. Repair
takes their `clp-addons-cloudflare-panel` off this server, found by label on
Hetzner and by name and mark on netcup, and never rewrites it; Hetzner deletes
it once no server uses it, netcup keeps it as it keeps every policy. 8443 then
follows Panel access. Repair also drops `seen.panel` from `hetzner.json` and
`netcup.json`.
