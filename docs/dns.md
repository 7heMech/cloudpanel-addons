# DNS

DNS keeps each domain's HTTP and Mail DNS roles in sync across Cloudflare or
PowerDNS Authoritative API v1, with optional Mailcow integration. Enable **DNS**
under Addons, or run `clp-addons enable dns`. For domain redirects, use the
**Redirects** addon.

## Set up

Until a DNS provider is connected, the DNS page opens with a first-run setup
card. Once connected, the page splits into **Sites**, **Profiles**,
**Mailcow**, **Settings**, and **Activity**.

1. **Connect a DNS provider.** Open DNS and choose **Connect Cloudflare** or
   **Connect PowerDNS**.
   - **Cloudflare.** **Create token in Cloudflare** opens Cloudflare's token
     form with every permission the addons can use, so one token is enough for
     DNS, Redirects and Firewall. Remove the ones you do not want it to have:
     an addon names what it lacks once it needs it. Check the permissions listed
     above the link, pick the accounts and zones, limit the token to the server
     addresses shown under Client IP Address Filtering using the clipboard
     icon, create the token, and paste it back. Behind a home router no address is
     shown: leave the token unlimited, as it would stop working when the address
     changes. DNS, Redirects and Firewall share saved Cloudflare connections.
   - **PowerDNS.** Enter the Authoritative Server HTTP API v1 base URL and API
     key, plus an optional label, server ID (`localhost` by default), and
     default TTL (used whenever a profile row is set to Auto). Plain `http://`
     is allowed only for localhost, RFC 1918 private addresses, Tailscale
     (`100.64.0.0/10`), and IPv6 ULA (`fc00::/7`); public endpoints require
     `https://`. Enable **Create missing zones** and enter your authoritative
     nameservers if you want DNS to create missing `Native` zones automatically.
   Add more connections of either provider under **Settings**.

   DNS then takes over each site whose records already match a profile, and
   changes no record. **Undo** leaves those sites unmanaged. Sites that come
   close wait under **To decide**, grouped by what sets them apart: use the
   profile, keep their records as a new profile, or leave them unmanaged. Click
   a site in a group to decide only for it. Sites you make later, and those of
   an install that used DNS before this version, are only offered there.
2. **Mailcow, if you use it.** Open the **Mailcow** tab and choose **Connect
   Mailcow**. Enter Mailcow's hostname, such as `mail.example.com`, a
   read-write API key limited to this server's IP in Mailcow, how new domains
   get a DKIM key, and optionally a shared mailbox. If SMTP Relay already sends
   through Mailcow, **Fill from SMTP Relay** takes its hostname and mailbox;
   with one SMTP Relay profile and Mailcow not yet set up, they are filled in
   already. Connecting Mailcow adds the **Mailcow** Mail profile automatically.
   **Remove** deletes the API key from this server without touching live DNS or
   Mailcow domains; if any domains still assign Mailcow as their Mail role, the
   Mailcow tab, affected sites, and Setup show a warning until you reconnect
   Mailcow or change their Mail role.
3. **Profiles.** Open **Profiles** to manage **HTTP** and **Mail**
   profiles separately. Each CloudPanel site combines an HTTP role (**Site**
   via an HTTP profile such as **Web**, or **DNS-only** with no web records)
   with an independent Mail role (**None**, **Mailcow**, **Google Workspace**,
   **DMARC**, or any custom Mail profile). Each row is a record every assigned
   domain gets; **TTL and apex only** shows the less common columns. Under
   **DMARC** a Mail profile sets what happens to mail that fails the check and,
   optionally, where reports go. It is added only where a domain has none: a
   domain keeps its own policy, report address, or CNAME to a hosted service,
   also when you change the profile. Turn on **Also replace DMARC that domains
   already have** to have DNS set it on every domain of the profile and put back
   later edits. Before Automatic writes it, the review lists first each domain
   whose DMARC gets weaker or leaves its host; one found later shows **Waits for
   review** until you click the site and choose **Review changes**. **Edit as a record** shows the
   rest, such as `sp=`, **TTL** and **Apex only**. When no
   Cloudflare connection is configured, the Proxy column stays hidden; when both
   Cloudflare and PowerDNS are connected, proxy settings apply only to
   Cloudflare zones. Zone-wide Cloudflare SSL/TLS, Always Use HTTPS, Full SSL
   rules, and WAF skip IPs live under **Firewall → Cloudflare edge**. By default
   **Web** writes `*.{domain}` on apex domains, so subdomain sites in the same
   zone inherit the wildcard and need no `A` or `AAAA` records of their own
   unless another record at or below the subdomain blocks the wildcard. To keep
   a subdomain free of mail records, set its HTTP role to **Web** and its Mail
   role to **None**, and send its transactional mail as the apex domain in SMTP
   Relay. A CNAME row in an HTTP profile leaves a name's MX and TXT records alone, and
   a Mail profile leaves the CNAME a site is reached at, such as a tunnel's.
   Where a name cannot hold both, on PowerDNS or for a subdomain's CNAME that is
   not proxied, the site shows a problem and nothing is deleted.
4. **Assign roles** under **Sites**, in a site's row or for the rows you click
   (HTTP, Mail, or both). A site you set to **DNS-only** and **None** is left
   alone until you give it a role. DNS starts in **Ask first**. **Check
   now** shows what differs and changes nothing.
5. **Turn on Automatic.** Choose **Review and turn on Automatic**, read the
   plan, and confirm it. From then on every domain's records stay synced to its
   HTTP and Mail roles, conflicting records at managed names are deleted, and a
   domain whose zone is missing gets a new zone where zone creation is enabled.
   Other names are never touched. Once Automatic is on, you can switch back to
   **Ask first** under **Settings**.
6. **New sites.** Under **Profiles**, choose what they get beside **New sites**,
   once for HTTP and once for Mail. Until DNS is Automatic, new sites get no records.

A new zone goes into the only account or PowerDNS server configured to create
zones. With more than one, choose it under **Settings**, **New zones**.

Under **Settings**, each Cloudflare connection says which permissions DNS uses
its token is missing; **Permissions** lists required and optional permissions
with what uses each. **Zone: Edit** and **Account Settings: Read** are required
only once DNS has a zone to create there. To add a permission an older or
narrower token lacks, **Edit token** opens it at Cloudflare, on the connection's
row and wherever a page says what is missing; the page checks it again when you
come back. For an account-owned token it opens the account's list of tokens. A
token created without **API Tokens: Read**, or **Account API Tokens: Read** for
an account-owned token, cannot inspect its own permissions; until you add it,
the row says so and lists only what Cloudflare has refused it, if anything.
While a token lacks a permission DNS needs, **Setup** shows it under **Action
needed**.

## Everyday use

With Panel Tweaks' automatic SSL on, create a site as usual. DNS writes its
records within seconds, and the certificate is requested once they are in
place. If the zone is new, the page says which nameservers to set at the
registrar; the certificate is requested automatically once the zone is active.
Until then the site's **SSL/TLS** tab shows the nameservers too, to anyone who
can open the site, site managers and the site's own users included. Click a
nameserver or its clipboard icon in either message to copy that one. In the
window a site opens, use the clipboard icon beside it.

DNS gets that certificate itself: one for `example.com` and `*.example.com`,
shared by the zone's sites and renewed through DNS. A certificate for a single
name would put that name on public lists for good. It does not cover a `www` below
a subdomain, such as `www.shop.example.com`. A site with a Let's Encrypt
certificate from CloudPanel moves to the shared one when that is due for renewal.
One you uploaded is never replaced. CloudPanel's own certificates stay in use
where a site has no HTTP role, DNS is set to **Ask first**, or the token may not
write the zone, and for a site that also serves names the shared one lacks.

A shared certificate that could not be renewed shows under **Action needed** from
14 days before its end, with the reason. Should it end, or before you turn DNS
off for good, request a certificate under the site's **SSL/TLS**; that one does
name the site publicly.

Click a site to see its zone and every pending change. Drift is
corrected every 15 minutes, or at once with **Check now**. **Activity** lists
every record, zone and Mailcow change DNS made, newest first, and what made it.
When a site is deleted from CloudPanel while DNS manages it, its records stay in
Cloudflare until you choose **Remove records** or **Keep**; if its zone is deleted
in Cloudflare, they leave the list on their own. A Mailcow domain is never deleted.

## A server at home

Behind a router no part of the server has the public IPv4, so DNS finds it by
asking Cloudflare's `1.1.1.1`, and follows it when your provider changes it. With
Automatic on it asks every 30 seconds and uses a new address once it is found twice in
a row, so records follow within about a minute; otherwise it asks at each check.
**Settings → Server addresses** shows the address, and **Activity** what it changed from.

- **A DDNS client** is not needed, and can go on beside DNS: DNS leaves the new
  address it wrote. An address that is not this server's is put back within 15 minutes
  while Automatic is on.
- **To say it yourself**, choose **Edit** and enter the address. What you enter always
  wins, and does not follow a change.
- **Through a Cloudflare Tunnel**, a site shows **Waits for review**, and nothing
  changes until you click it and choose **Review changes**. To leave it on the
  tunnel, give it a `CNAME` to the tunnel of its own in Cloudflare and set its HTTP
  role to **DNS-only**. A wildcard `CNAME` is not enough for a site with a Mail role:
  its mail records end the wildcard for it, and for a site above it. CloudPanel's
  domain behind such a wildcard waits too, with **Review** under **Settings**.
- **Through a VPN** on the server the address seen outside is the VPN's, so DNS does
  not use it. Enter the address under **Edit**.
- **Forward ports 80 and 443** on the router to the server; DNS cannot check that. If
  your provider shares one address among customers (carrier-grade NAT), no port
  can be forwarded, and the `A` records do not lead to the server.
- **Allow incoming IPv6 too**, if the server has it: most routers block it even where
  IPv4 ports are forwarded. Allow TCP 80 and 443 to the address under **Server
  addresses**, or take the `AAAA` rows out of the **Web** profile and delete those records.

## Domains without a site

To manage a domain that has no CloudPanel site, such as a redirect's source
that still receives mail, choose **Add domain** in **Sites** and give it a
**Mail role** (and an HTTP profile if it needs one). Remove it from the
window it opens; its records stay until you remove them under **Records of deleted
sites**. If you later create a site at the domain, the site takes it over.

Redirects run in the **Redirects** addon, which never manages mail. A row whose
domain a redirect covers shows **Redirected**, a link to it; DNS still keeps its
records. Redirects' stand-in sites are ordinary sites here, except while their
redirect is served at Cloudflare, when DNS leaves them out.

## CloudPanel's domain

To reach CloudPanel at a name that is not easy to guess, such as
`k7m2p9x4.example.com`, connect Cloudflare or PowerDNS first. You can set it up
directly from CloudPanel's **Admin → Settings → Custom Domain** card or from
DNS's **Settings** tab:

1. Under **Admin → Settings → Custom Domain**, enter a hostname in a connected
   zone or choose **Random** to generate an eight-character label. Leave **Write its DNS
   record** checked and save.
2. Review the planned changes in the confirmation dialog and confirm. On
   Cloudflare, DNS first writes two rules that let Let's Encrypt's check of this
   one name through the proxy, then the record, proxied from the start. Then
   CloudPanel saves the custom domain and requests its Let's Encrypt
   certificate, up to ten seconds later when a rule was new. The page then moves
   to the new domain once it opens, where you sign in again. If the zone is still
   pending or was just created, DNS writes the record, stops CloudPanel's form,
   and shows the zone's nameservers with copy buttons; set those nameservers at
   your registrar, wait for the zone to delegate and become active, then save
   **Custom Domain** again and confirm the new DNS review.

A wildcard record in the zone that points at this server can cover the name
instead: a proxied one on Cloudflare, an unproxied one on PowerDNS, which has no
proxy.

You can also change or remove the hostname under DNS's **Settings →
CloudPanel's domain**, or adopt an existing CloudPanel custom domain there.

Let's Encrypt publishes issued certificate names in public Certificate
Transparency logs, so a random name avoids casual guessing rather than hiding
the panel on its own. Set Firewall's **Panel access** to Cloudflare Access to
block requests that have not passed a Cloudflare Access sign-in.

The two rules take **Config Rules: Edit** and **Single Redirect: Edit** on the
Cloudflare token, which one made from the link has. With both, port 80 can stay
closed. The review says when something is missing:

- Without **Config Rules: Edit**, at the zone's limit of rules, or while the zone
  is not active, the record stays unproxied and shows this server's address. Port
  80 has to be open for the certificate. Once it is there, or the rule can be
  made, DNS proxies the name when it is Automatic.
- Without **Single Redirect: Edit**, the record is proxied, and port 80 has to be
  open to Cloudflare for the certificate and its renewals.

DNS never turns off a proxy that is on, also when the certificate expires, and
never shows this server's address on its own where a proxy hid it. If that is all
it can do, such as after the token lost a permission, the change waits under
**Settings → CloudPanel's domain** until you choose **Review** and confirm it.
Once you agreed, DNS keeps the record up to date until the name is proxied.

The rules stay while DNS manages the name, as renewals need them; while DNS is
Automatic, a check puts a missing one back. After you remove or change the name,
its records and rules are listed with the records of deleted sites, where
**Remove records** deletes both. A rule stays listed while the token lacks the
permission to delete it.

## Leaving Terraform

DNS replaces Terraform or OpenTofu for the records its profiles write. Retire
the old tooling without letting it destroy anything:

1. Turn off its scheduled applies and drift checks.
2. Take the records out of its state without deleting them, with
   `tofu state rm` (or `terraform state rm`) or `removed` blocks with
   `lifecycle { destroy = false }`, and delete their declarations. Never run
   `destroy`, and check that the plan deletes nothing remotely.
3. Assign the sites while DNS asks first, and check. One-off records at other
   names stay untouched. (To take over Cloudflare redirect rules, use the
   **Redirects** addon.)
4. Turn on Automatic once the plans look right.
