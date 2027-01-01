# Firewall

Cloudflare-only access, visitor IPs, and zone-wide edge defaults for your sites,
UDP rules on CloudPanel's own Firewall page, who reaches the panel's sign-in, and
Hetzner Cloud or netcup firewalls that admit only Cloudflare.

## Cloudflare-only sites

The table switches CloudPanel's **Allow traffic from Cloudflare only** for each
site, or for every selected site at once. A site that is not proxied through
Cloudflare stops answering once it is on. **New sites** in the head of the table
turns it on for each site created from then on; a site you turn off is never
turned back on. Turning sites or **New sites** off here asks for your 2FA code
or a passkey, as in [System Tweaks](system-tweaks.md#locking-the-protections).
CloudPanel's own site settings can still turn a site's Cloudflare only off
without it.

## Cloudflare visitor IPs

**Cloudflare visitor IPs** sits on the **Sites** tab and is on by
default. Sites behind Cloudflare's proxy or a Cloudflare Tunnel on this server
read the visitor's IP in access logs and PHP from Cloudflare, and ignore
untrusted headers from other clients. Point a Cloudflare Tunnel at port 80 or
443 on this server, not a site's port 8080, so visitor IP handling applies.

Error logs, **Allow traffic from Cloudflare only**, and CloudPanel's blocked IPs
and basic-auth allowlist still see the connecting address: Cloudflare's, the
tunnel's, or a direct visitor's own. In a site's `listen 8080` server block that
address is `127.0.0.1` for every visitor, so keep any rule you add to the vhost
by address, such as `allow`, `deny`, or a rate limit, in the first server block.

Run `clp-addons lock firewall` as root to keep the web panel from switching
Cloudflare visitor IPs off or disabling Firewall; `clp-addons unlock firewall`
undoes it.

Unlocked, switching Cloudflare visitor IPs, lowering Panel access, a Hetzner or
netcup switch, sites or **New sites** off, or disabling Firewall, asks for your
2FA code or a passkey, as in [System
Tweaks](system-tweaks.md#locking-the-protections).

## Cloudflare edge defaults

The **Cloudflare edge** tab manages zone-wide Cloudflare defaults for the zones
that hold your sites, CloudPanel's own domain or your redirect domains. Other
zones your token reaches are left alone:

- **SSL/TLS mode** (defaults to Full (strict))
- **Always Use HTTPS** (defaults to On)
- **Full SSL for Let's Encrypt checks** (allows HTTP-01 certificate issuance and
  renewal under Full (strict) and Cloudflare-only access)
- **Full SSL for webmail hosts** (uses Full SSL for proxied `webmail.*` records)
- **Skip the firewall for** (lists IPs such as a MainWP Dashboard that skip
  Super Bot Fight Mode and managed WAF rules; Cloudflare cannot skip the free
  Bot Fight Mode)

Connect Cloudflare first, unless DNS or Redirects already did: the addons share
connections, and one token serves them all (see [Set up](dns.md#set-up) in DNS).
Then configure the defaults you want, and choose **Review
and approve defaults**. Firewall previews every change across those zones and
writes nothing until you confirm. Once approved, the zones of new sites get
those defaults automatically without per-site review holds.

With many zones, Cloudflare's API limit keeps one review from reading them all
(about 75 with every option set). The review says how many are left; the checks
every 15 minutes read up to 150 each, apply safe changes and hold the others for
you.

Destructive changes and conflicts always stop for explicit confirmation instead
of applying automatically:

- lowering a zone's SSL/TLS mode (for example, Full (strict) to Full or Flexible);
- switching Always Use HTTPS from On to Off;
- removing a previously managed rule or removing IPs from the WAF skip list;
- overwriting a managed rule that was disabled or edited in Cloudflare, or a
  conflicting custom rule on the same path or host.

Zones held for confirmation appear under **Cloudflare zones** with a **Review**
button and raise an **Action needed** item in Setup. Choose **Pause automatic**
at any time to stop automatic enforcement without modifying existing zones.

## Protocols

Rules on CloudPanel's own **Admin → Security → Firewall** are TCP only.
**Protocols** lets them open UDP too: each rule gets a **Protocol** of TCP,
UDP, or TCP and UDP. Choose it on **Add Rule**
or a rule's edit page, after **Port Range**. The rules table shows it in its
**Protocol** column, and Firewall's page lists the UDP ports that are open. A
protocol belongs to the rule's port range and source. UDP alone is refused for
port 8443, which would close CloudPanel itself to TCP; choose TCP and UDP there.

The change reaches ufw a few seconds after the page saves, and stays through
later changes on the Firewall page. Check it with `ufw status`. Switching
Protocols off, or disabling Firewall, sets every rule back to TCP in ufw and
keeps the choices for when it is on again.

## Panel access

The **Panel access** tab chooses who reaches CloudPanel's
sign-in:

- **Open**, CloudPanel's default: anyone, at `https://<server IP>:8443`.
- **Only through its domain**: only at the domain you opened the page at, and
  only the way you came. Port 8443 stops answering from outside the server. It
  needs no Cloudflare token. Through a Cloudflare Tunnel, the domain then
  admits only this server, where `cloudflared` runs. Through Cloudflare's
  proxy, it admits only Cloudflare's addresses. Directly (a grey-cloud or
  non-Cloudflare domain), anyone may still connect at the domain, so the panel
  is only as private as its name.
- **Cloudflare Access**: only at CloudPanel's custom domain, through
  Cloudflare, after an Access sign-in that emails a one-time code to a panel
  user.

The card shows the one in use and, at Open, one marked **Recommended**:
Cloudflare Access when this server is ready for it, otherwise **Only through its
domain**, with whatever it still needs. The rest are under **Other choices**.

To choose **Only through its domain**, open this page at that domain, not at
the server's IP: the request shows that the domain reaches this panel, and how.
A tunnel may point at port 443 or straight at 8443. The row shows the way in it
was chosen with. If the page later comes in another way, such as through a
tunnel after the record was proxied, the row says so and offers **Apply**.

**Cloudflare Access** needs, and its row lists what is missing:

- a custom domain for CloudPanel (**Admin → Settings**), with its record or an
  unobstructed wildcard covering it proxied through Cloudflare (the orange
  cloud), and the zone in SSL mode Full or Full (strict);
- a Cloudflare connection saved on the **Cloudflare edge** tab, in **DNS** or in
  **Redirects**, whose token reaches that zone. One made with **Create token in
  Cloudflare** has every permission; a narrower one needs **SSL and Certificates:
  Edit**, **Access: Apps and Policies: Edit**, and **Access: Organizations,
  Identity Providers, and Groups: Edit**, besides **DNS: Read**, **Zone: Read**,
  **Zone Settings: Read** and **API Tokens: Read**. DNS does not need to be
  enabled;
- Cloudflare Zero Trust set up on the account (the free plan is enough).

Panel users added, removed or deactivated are kept in the Access policy within
15 minutes. Let's Encrypt still reaches `/.well-known/acme-challenge/` to
renew the domain's certificate. If you change CloudPanel's custom domain while
it is locked, the new one is refused: set Panel access to Open, through the SSH
tunnel below if need be, then choose the level again from the new domain. The
card shows anything changed since: the Nginx edits, and for Cloudflare Access
the Access application, origin pulls and the token's permissions.

Moving to a level that admits more, Open included, or to another domain, asks
for your 2FA code or a passkey. Set Panel access to Open before installing an older clp-addons
release, which misreads Only through its domain. Disabling Firewall sets Panel
access to Open; enabling Firewall again leaves it Open. Where a Hetzner or
netcup firewall is on the server, port 8443 follows Panel access there too:
closed at the provider at either locked level, open again at Open. The same
holds for ufw on this server: CloudPanel's own Firewall page keeps its rules for
8443, greyed and marked **Closed by Panel access**, and Open puts them back.

If you are shut out, reach the panel through an SSH tunnel:

```sh
ssh -L 8443:127.0.0.1:8443 root@<server IP>
```

then open `https://127.0.0.1:8443`. To set Panel access to Open without
Cloudflare, run as root (it says what Cloudflare still has, which the next
repair deletes):

```sh
clp-addons firewall panel-gate off
```

### Cloudflare Tunnel

A tunnel brings the panel's domain to this server without an open port. One you
already run is detected when you open the page at its domain. A domain proxied
through Cloudflare needs none: both locked levels work with it, and a tunnel is
mainly for a server that cannot take incoming connections. Cloudflare Access
works through a tunnel that ends at port 8443, as the one set up here does.

**Cloudflare Tunnel** under **Other choices** sets one up. It needs:

- a custom domain for CloudPanel, in a Cloudflare zone;
- a Cloudflare connection whose token holds **Cloudflare Tunnel: Edit** and
  **DNS: Edit** besides **API Tokens: Read**;
- outgoing port 7844 open, at least for TCP, and HTTPS to `api.cftunnel.com`;
- if `cloudflared` is already installed, version 2026.10.2 or later.

**Set up** shows what changes first: `cloudflared` from Cloudflare's package
repository, a tunnel in your account, and the domain's DNS record, which moves
last. It locks nothing by itself: open the panel at its domain afterwards and
choose **Only through its domain**. **Remove** puts the DNS record back and
deletes the tunnel; it needs Panel access at Open. Disabling Firewall leaves the
tunnel running, as it may be your only way in, but repair no longer looks after it.

The tunnel uses UDP, or TCP by itself where UDP is blocked. Every 15 minutes repair
renews it if it has lost its connection or if `cloudflared` was upgraded. A second
`cloudflared` carries the panel meanwhile, so the panel stays reachable; only a
request that takes longer than 5 seconds can be cut off. If the second one cannot
connect, the running one is left as it is, and
`journalctl -u clp-addons-reconcile` says why.

## Hetzner Cloud Firewall

On a Hetzner Cloud server, Firewall can block everything but Cloudflare at
Hetzner, before it reaches the server. Elsewhere the card is not shown.
Dedicated (Robot) servers are not covered.

Choose **Connect Hetzner** on the card:

1. **Open Hetzner Console**, open the project that holds this server (the
   dialog names it), then **Security → API tokens → Generate API token**, with
   any description and **Read & Write**. Hetzner has no sign-in for other apps
   like netcup's, no link that fills the form in, and none that opens one
   project's tokens without knowing its id.
2. Back in the dialog, paste the token. It connects by itself, and the dialog
   closes once Hetzner accepts it; a read-only token or one from another
   project is refused there. The page never shows it again; **Replace token**
   and **Remove token** are on the card.

Once any firewall is attached, Hetzner drops whatever no attached firewall
allows. On a server with no firewall of yours, turning the switch on also
attaches `clp-addons-rules-<server id>`, which keeps every rule on CloudPanel's
Firewall page open. Anything else closes, such as an SSH port no rule there
covers, which also ends site users' SFTP. The review lists exactly what
closes, and then you type the server's name to go ahead. Hetzner Console
still gives a root shell, and so does the Terminal addon while the panel
answers, for an administrator root allows one
(`clp-addons terminal root allow <user>`).

**Sites through Cloudflare only** attaches `clp-addons-cloudflare-web`: ports
80 and 443 answer only Cloudflare. Before it does, it lists the sites that do
not resolve to Cloudflare; they stop answering.

It is off by default. Off means anyone can reach 80 and 443: turning it off
attaches `clp-addons-open-web` where no firewall of yours allows them. A port
your own firewall closed on purpose stays closed. With the switch off and no
firewall of yours, the addon takes all of its firewalls off.

**SSH on port 22** shows when a firewall of yours is attached and none lets SSH
in. Turning it on opens the port to the addresses CloudPanel's Firewall page
allows, and nothing else.

Port 8443 has no switch: it follows [Panel access](#panel-access). While
Panel access is not Open, none of the addon's firewalls let anyone reach it. At
Open, `clp-addons-open-panel` opens it again where it was open before. If
Hetzner cannot be changed when Panel access changes, it still changes, and
repair tries again every 15 minutes. The card says what keeps 8443 from
following, such as another port the change would close or Hetzner's limit of
five firewalls per server. Clear it there, for example by detaching one of your
own firewalls, and the next repair finishes the change.

If another of your firewalls still lets anyone reach those ports, the card says
so: the addon's firewall has no effect until you change that one. The firewalls
follow Cloudflare's list, and a rule changed in Hetzner's console is put back
within 15 minutes. Several servers in one project share the addon's firewalls.
Disabling Firewall sets Panel access to Open, which opens 8443 as above (if
Hetzner cannot be changed then, it says so, and 8443 stays closed until you
open it there or enable Firewall again), and leaves the firewalls attached and
no longer kept current; turn the switch off first. Removing the token leaves
the open firewalls attached.

If the panel's domain stops working, reach the panel through an SSH tunnel:

```sh
ssh -L 8443:127.0.0.1:8443 root@<server IP>
```

then open `https://127.0.0.1:8443`. With SSH closed too, use the server's web
console in Hetzner's console, or remove the firewalls from the server under
**Firewalls** there.

Setup's guide **Put your sites behind Cloudflare** has a step for the switch,
here and on a netcup server. It also looks up your sites in DNS, and names those
that do not go through Cloudflare and those that go through it but still answer
visitors who go around it. Setup shows **Action needed** when
Firewall has not been able to read Hetzner with the saved token for an hour.

## netcup firewall

On a netcup server (vServer or root server), Firewall can do the same with
netcup's firewall policies. The card shows only on a netcup server; on one,
the Hetzner card is hidden.

Choose **Connect netcup**. The dialog links to netcup's sign-in: sign in with
the customer number of the account that holds this server and grant access.
The dialog closes by itself once you have. The card
finds this server in the account by its network card or public addresses (IPv4
or IPv6), and says so when no server there has it. **Connect again** and
**Disconnect** are on the card; Disconnect also asks netcup to revoke the
sign-in.

The firewall must be set up and on for the server in SCP (**Firewall →
Configure**). The switches and port 8443 work as on Hetzner, with policies named
`clp-addons-cloudflare-web`, `clp-addons-open-web` and `clp-addons-open-panel`;
they go after your own policies on the server. Once any policy has an inbound rule, netcup drops what
no policy allows, and the review lists what closes. The addon's policies
accept ICMP and ICMPv6 from anyone, for path MTU discovery and IPv6. Port 8443
does not follow Panel access when that would take the last of the addon's
policies off and yours do not let those in, nor the NTP replies below; the card
says so. With SSH closed, SCP's console still gives a root shell.

netcup tracks only TCP, so replies to UDP the server sends are dropped unless a
policy allows them. The addon's policies let in NTP replies only from
`time.cloudflare.com` and `ptbtime1.ptb.de`, not from anyone, since that is how
NTP reflection floods arrive. While any of the addon's policies is on the
server, open ones included, the addon points systemd-timesyncd at those two
servers (`/etc/systemd/timesyncd.conf.d/zz-clp-addons-netcup.conf`) and turns
off its fallback to the pool. It removes that file once it sees none of its
policies on the server; disconnecting or disabling Firewall keeps it while
they may still be there. If the server keeps time with chrony or ntpd
instead, point it at those two servers yourself. DNS to netcup's resolvers is
always allowed; another resolver needs DNS over TLS or a rule of your own, as
does any other UDP the server starts, except the Cloudflare Tunnel set up here,
which goes over to TCP after about a minute.

Policies are shared by the servers of one account and are never deleted.
Setup shows **Action needed** when Firewall has not been able to read netcup
for an hour; netcup ends a sign-in that goes unused, so connect again then.
