# Security model and hardening

> [!NOTE]
> Please stop sending security reports to CloudPanel for issues that System
> Tweaks already mitigates. We are working directly with the CloudPanel team to
> get everything System Tweaks patches fixed upstream.

CloudPanel Addons limits which requests can reach root and adds protections to
CloudPanel. These controls address specific risks; they do not make the server
unhackable. Implementation details are in [Security decisions](docs/decisions/security.md).

## Is CloudPanel Addons safe to use?

CloudPanel Addons is an independent open-source project. A bare install enables
no addons and leaves site vhosts, MySQL and firewall rules untouched; its only
site-wide change is turning off PHP session upload progress across every
PHP-FPM version with a graceful reload. It separates web requests from root
(see [Security model](#security-model) and
[Trust and limits](#trust-and-limits)), verifies release downloads, and restores
CloudPanel's files on uninstall.

### Does installing change my sites, MySQL, Nginx, or firewall?

Running `install.sh` without `--addons` enables no addons. It does not edit
customer site vhosts or files, restart MySQL or MariaDB, change `ufw` or
`nftables` rules, edit SSH configuration, or install Postfix.

The base installation sets up only what the Addons interface needs:

- Installs `/usr/local/bin/clp-addons` and creates the unprivileged `clp-addons`
  system account and directories under `/etc/clp-addons`, `/var/lib/clp-addons`,
  `/run/clp-addons`, `/run/lock/clp-addons`, `/usr/local/libexec/clp-addons`,
  and `/var/backups/clp-addons`.
- Installs and starts the base systemd units: the unprivileged web manager
  (`clp-addons.service`), the socket-activated root gateway
  (`clp-addons-auth.socket` and `clp-addons-auth.service`), the 15-minute repair
  timer (`clp-addons-reconcile.timer`), the CloudPanel template and vhost
  watcher (`clp-addons-anchor.path`), and an `apt-daily-upgrade.service` drop-in
  that yields managed Nginx conffile edits during unattended upgrades. That
  drop-in does nothing until an addon edits a conffile.
- Saves pristine snapshots and SHA-256 hashes of CloudPanel's header Twig
  templates, adds the admin-only **Addons** link and update notice, and purges
  the Twig cache. It also adds one marked `location ^~ /addons/` proxy block to
  CloudPanel's master vhost (`cloudpanel.conf` on port 8443), tests the config
  with `nginx -t` before reloading that Nginx instance, and rolls back
  automatically if validation or reload fails.
- Writes `/etc/php/<version>/fpm/conf.d/99-clp-addons-upload-progress.ini` with
  `session.upload_progress.enabled = Off` to mitigate PHP advisories
  CVE-2026-109619 and CVE-2026-115560, tests each changed PHP-FPM config with
  `php-fpm<version> -t`,
  and gracefully reloads active PHP-FPM units and `clp-php-fpm.service`. Because
  those pools serve all PHP sites, every PHP site receives this setting on base
  install. If a config test or reload fails, it restores the previous files and
  reloads.
- On a fresh server with no previous install, locks `system-tweaks` in
  `/etc/clp-addons/locks.json` before enabling any addon. Because System Tweaks
  is still disabled on a bare install, this lock changes nothing on its own. If
  you enable System Tweaks later, the lock stops the web panel from switching
  its hardening protections off or disabling the addon. Root can undo it at any
  time with `clp-addons unlock system-tweaks`.

### Does System Tweaks or another addon restart MySQL or break existing setups?

No addon runs until you enable it. Enabling [System Tweaks](docs/system-tweaks.md)
turns on its default hardening protections: Nginx config injection blocking,
Varnish backend checks, root-owned site Nginx log directories, PHP-FPM pool
isolation, forged visitor IP fixes, phpMyAdmin lockdown, File
Manager confinement, `clpctl` hardening, a per-server panel
certificate on port 8443, the panel login jail when `fail2ban` is already
installed, `clp-agent` telemetry blocking, and the SSH login summary.

Its default protections change some behaviour: sites behind a non-Cloudflare
public proxy lose visitor IPs, site users can no longer run `clpctl db:import`,
and repeated failed logins on the panel's custom domain block an address from
HTTPS on every site for an hour. When `fail2ban` is installed but stopped, the
panel login jail enables and starts it. Read [System Tweaks](docs/system-tweaks.md)
before enabling it.

These stay off until you switch them on, even after System Tweaks is enabled
and even when a fresh install starts with System Tweaks locked:

- **MySQL on this server only.** Off by default. It restarts MySQL, and
  `mariadb.socket` when socket-activated, only if you turn it on or choose
  **Lock settings** in the Hardening card. Before restarting, it checks startup
  arguments and effective `bind-address`. After restarting, it waits up to 60
  seconds for MySQL to answer on `127.0.0.1` and restores the previous config
  and restarts MySQL if it fails to come back or still listens publicly.
- **Panel PHP.** Keeps CloudPanel's own PHP version unless you choose a newer
  installed version. Before restarting `clp-php-fpm.service`, it runs
  `php-fpm -t`, then probes CloudPanel's login page and File Manager over their
  FastCGI sockets. If either check fails, it restores the previous PHP version
  automatically.
- **SSH login jail, automatic updates, and backup compression.** **Block SSH
  login guessing**, **Install updates automatically**, and **Compress remote
  backups with Zstandard** all stay off by default. Choosing **Lock settings**
  in the Hardening card also turns **Block SSH login guessing** on. System
  Tweaks never edits `sshd` config, never installs `fail2ban` or
  `unattended-upgrades` on its own, and keeps the automatic reboot setting your
  apt files already have. Automatic reboots stay off unless apt already enables
  them or you switch on **Reboot when required**.

### How can I verify downloads and inspect the code?

The project is open source under the [Apache-2.0](LICENSE) license. Public
GitHub Actions workflows run typechecking, the full test suite, ShellCheck on
`install.sh`, and native builds on both `x86_64` and `arm64` Linux runners, with
third-party actions pinned by commit SHA.

Every tagged release publishes `SHA256SUMS` and GitHub build provenance
attestations covering the binaries, `install.sh`, and `cloudpanel.json`.
`install.sh` checks the binary's SHA-256 checksum before installing it. If you
prefer not to pipe `curl` to `bash`, download `install.sh` first, inspect it,
optionally verify the copy attached to the release with
`gh attestation verify install.sh --repo 7heMech/cloudpanel-addons --signer-workflow 7heMech/cloudpanel-addons/.github/workflows/release.yml`,
and run `bash install.sh` as root. On updates, `clp-addons update` verifies
both the SHA-256 checksum and the Sigstore build provenance attestation bound
to this repository's `release.yml` workflow and release tag before replacing
the binary (unless `--skip-attestation` is passed). It also hard-links the
previous binary aside so a failed update or restart rolls back automatically.
[Release verification](docs/decisions/releases.md)

### What does it send, and to whom?

Once a day each server asks `clp.7he.dev`, a Cloudflare Worker this project
runs, whether to update, sending its version, release channel and architecture.
Only blocking that host stops it; the check then falls back to GitHub. The
Worker counts servers with a hash of the address under a random key that changes
every UTC day and is deleted after two days; it keeps no address and no stable
hash. Sharing addon usage is off until root turns it on, and then adds a random
ID, the enabled addons, the CloudPanel version and how often each addon action
ran. Cloudflare adds the country and network operator. No domains, site names,
user names or addresses are sent, nothing is shared with third parties, and
turning sharing off stops further reports. Installs and updates download from
GitHub, and from the same Worker only when GitHub cannot answer, with the same
checksum and provenance checks.
[Update checks and usage sharing](docs/decisions/releases.md#daily-update-check)

A server behind a router that has DNS on and a provider connected also asks
Cloudflare's `1.1.1.1` for its public IPv4, every 30 seconds with Automatic on and
every 15 minutes without, unless you set the address yourself. The request carries
nothing about the server.
[Server addresses](docs/decisions/dns.md#server-addresses)

With DNS set to Automatic, the server asks Let's Encrypt for the certificates of
the zones DNS writes: `example.com` and `*.example.com`, or `*.b.example.com` for a
deeper site. Everyone can look up the names in a certificate: these show the
zone's own name and the label right above a deeper site, and no site's own name
below the zone. It gives no mail address. Before that it
looks for the proof at the zone's nameservers, and, only where the network blocks
that, at Cloudflare's `cloudflare-dns.com`, which then sees the zone's name.
[Shared certificates](docs/decisions/dns.md#shared-certificates)

### Can I uninstall, and what happens when CloudPanel updates?

Every CloudPanel template and master vhost edit saves a pristine baseline copy
and SHA-256 hash under `/var/lib/clp-addons`. Every Nginx change runs `nginx -t`
against the owning Nginx config and rolls back automatically if validation or
reload fails.

To remove CloudPanel Addons:

1. Disable every enabled addon as root with `clp-addons disable <addon>`.
   Disabling runs each addon's own withdrawal steps. The Addons page cannot
   disable a locked System Tweaks until you run `clp-addons unlock
   system-tweaks` as root.
2. Run `clp-addons self-uninstall --yes` as root.

`self-uninstall` restores CloudPanel's Twig templates and master vhost, purges
the Twig cache, stops and removes all `clp-addons` systemd units and drop-ins,
removes `99-clp-addons-upload-progress.ini` and reloads PHP-FPM, and deletes
`/usr/local/bin/clp-addons` and `/usr/local/libexec/clp-addons`. All sites keep
running. Instatic sites run from `/opt/clp-addons/instatic`, which stays on disk
with their units, as do the `clp-addons` account, `/etc/clp-addons` (including
`locks.json`), `/var/backups/clp-addons` and `/var/lib/clp-addons`. An Instatic
site still in Docker is not started again after a crash or a reboot.

When CloudPanel updates, addons never hold the package back. Files whose anchor
lines still match cleanly are re-applied automatically. Any file that changed in
an unexpected way is left as CloudPanel shipped it and marked **Paused until
checked**. Replacements such as the `clpctl` wrapper and
Zstandard backup compression stay paused if CloudPanel ships unrecognized code.
See [When CloudPanel updates](docs/cloudpanel-updates.md).

### Who maintains it and how is it tested?

CloudPanel Addons is an independent, unofficial open-source project and is not
affiliated with or endorsed by CloudPanel. Changes from `dev` and release pull
requests deploy to a staging CloudPanel server before stable versions are
tagged.

The maintainer reports CloudPanel security vulnerabilities found during
development to the CloudPanel team. System Tweaks mitigates the issues listed
under [Mitigations](#mitigations) while upstream patches are pending or on
older hosts, but addons complement rather than replace keeping CloudPanel, PHP
and operating system packages updated.

## Security model

The web manager (`clp-addons.service`) runs as the dedicated `clp-addons`
system account (`/usr/sbin/nologin`, locked password, `SupplementaryGroups=clp`,
no `docker` group, no `sudo` rule of its own) under systemd sandboxing
(`NoNewPrivileges=yes`, `ProtectSystem=full`, `ProtectHome=read-only`,
`PrivateTmp=yes`, `ProtectKernelTunables=yes`). `NoNewPrivileges=yes` prevents
`sudo` and privilege escalation inside the service. A
separate root gateway (`clp-addons-auth.service`) listens on
`/run/clp-addons/auth.sock` (`0660`, `root:clp-addons`). It checks the caller's
Unix identity and installed executable, accepts only declared addon operations,
and starts them with an argument array. Root actions validate their inputs
before changing the host. Root locks (`clp-addons lock <addon>`) keep even a
panel administrator from turning protections off from the browser; `unlock` is
only available from a root shell.
[Design](docs/decisions/security.md#privileged-actions)

Addon pages use the existing CloudPanel session. A separate authentication
gateway checks it on every addon page request: it rejects expired or malformed
sessions and rechecks the account's current status and role in the panel
database. The manager requires an administrator by default. Named
exceptions let other accounts work with their permitted sites or their own
security keys. Browser changes require the panel's origin and a CSRF token.
Git webhooks and passkey sign-in have separate credential checks.
[Authentication](docs/decisions/security.md#cloudpanel-authentication)

Git commands and WordPress tooling run as the site's Unix user. Terminal is
administrator-only and also opens a shell as that site user. Credential files
and job records containing secrets have restricted permissions. WordPress
tooling and Terminal use restricted child environments.
[Git](docs/decisions/git.md), [WordPress Tools](docs/decisions/wp-tools.md),
[Terminal](docs/decisions/terminal.md), [secrets](docs/decisions/security.md#files-and-secrets)

Release verification details are in
[How can I verify downloads and inspect the code?](#how-can-i-verify-downloads-and-inspect-the-code)
and [Release verification](docs/decisions/releases.md).

## Trust and limits

Root and CloudPanel administrators can change the host. The installed addon
binary, the web manager, CloudPanel's authentication and its database are
trusted. For most operations, the root gateway relies on the manager to
identify the caller and enforce their role. A compromised manager could request
those allowed root operations. Terminal, own-account security-key operations and
an account's own default plugins in WordPress Tools add a session check in the
root gateway itself.

Hardening protections add guards and confinement around panel services, but
they do not provide per-site operating-system isolation. The Vhost editor
remains administrator-only while Nginx config protection is on.
[Trust boundaries](docs/decisions/security.md#trust-and-limits)

## Mitigations

Each hardening protection is listed here with the setting that controls it.
[System Tweaks](docs/system-tweaks.md) shows whether each setting is active on
the server, and the [design](docs/decisions/system-tweaks.md) records
implementation details.

### On by default

**Nginx config injection.** Validates site Nginx, Varnish, log, and database
settings to prevent unauthorized config or cross-site changes, restricts the
Vhost editor and PageSpeed settings to administrators, moves site Nginx logs to
a root-owned directory, and runs tenant log rotation as the site user.
[Guide](docs/system-tweaks.md#nginx-config-injection)

**PHP pools.** Limits each site's PHP-FPM pool to Nginx and that site's own user
to prevent cross-site PHP execution. Tools that connect to another site's pool
from their own account stop working.
[Guide](docs/system-tweaks.md#isolate-php-pools)

**Forged visitor IPs.** Restricts forwarded visitor IP trust to local proxies,
private networks, and Cloudflare for the panel so clients cannot spoof their IP.
Switch this off only if another public proxy sits in front of the server.
[Guide](docs/system-tweaks.md#forged-visitor-ips)

**Visitor IPs through Cloudflare.** Managed by
[Firewall](docs/firewall.md#cloudflare-visitor-ips) and on by default when
Firewall is enabled. Sites behind Cloudflare's proxy or a Cloudflare Tunnel read
the visitor's IP from Cloudflare and ignore untrusted headers from other
clients. Run `clp-addons lock firewall` as root to keep the browser from
switching it off.
[Guide](docs/firewall.md#cloudflare-visitor-ips)

**PHP upload progress.** Every addon installation sets
`session.upload_progress.enabled=Off` for PHP-FPM, including the panel, to
mitigate PHP advisories
[CVE-2026-109619](https://github.com/php/php-src/security/advisories/GHSA-6wmf-4rv5-p3rp)
and [CVE-2026-115560](https://github.com/php/php-src/security/advisories/GHSA-658j-r8rw-q6mx).
Patched PHP packages are still required.
[Guide](docs/system-tweaks.md#php-upload-progress-mitigation)

**phpMyAdmin.** Hardens phpMyAdmin access rules and hides unused phpMyAdmin
files. Signing in to phpMyAdmin from a site's Databases page works as before.
[Guide](docs/system-tweaks.md#phpmyadmin)

**File Manager.** Confines File Manager access and file operations to each
site's own directory and user permissions. Ordinary file management works as
before; files the site user cannot access need ownership fixed first.
[Guide](docs/system-tweaks.md#file-manager)

**Failed logins.** Blocks repeated failed panel logins on port 8443 for an hour
after 5 failures within an hour using fail2ban. Repeated failures on CloudPanel's
custom domain are blocked on port 443, covering every site on the server for
that hour. An opt-in jail covers SSH. Loopback, the server's own addresses,
private networks, and Cloudflare are never blocked by the panel jail. Switching
it off restores fail2ban to its previous state.
[Guide](docs/system-tweaks.md#failed-logins)

**Panel certificate.** Replaces CloudPanel's default port 8443 certificate with
one generated on this server and restores it after a CloudPanel update. Leaves
any certificate you installed yourself alone.
[Guide](docs/system-tweaks.md#panel-certificate)

**clpctl restrictions.** Restricts `clpctl` calls from site users to prevent
privilege escalation and cross-site access while leaving root and panel
operations unchanged. Site users can still export databases, reset home
permissions, and purge Varnish, but must import databases with their own
database credentials. It leaves a `clpctl` wrapper it does not recognize
untouched.
[Guide](docs/system-tweaks.md#clpctl-restrictions)

**CloudPanel telemetry.** Blocks `clp-agent` from outbound network access so it
stops sending site domains and panel user details while continuing to record
dashboard graphs.
[Guide](docs/system-tweaks.md#cloudpanel-telemetry)

The System Tweaks protections default to on when System Tweaks is enabled. PHP
upload progress is disabled independently of that addon; System Tweaks provides
its opt-out. Existing saved site settings are flagged for review, not repaired.
Other PHP configuration can override the upload-progress setting. Check each
host rather than assuming a mitigation covers every configuration.

### Opt in

**Panel PHP.** PHP 8.1 has
[ended upstream support](https://www.php.net/eol.php). Panel PHP moves
CloudPanel, phpMyAdmin, and File Manager to a newer installed PHP version, with
health checks and automatic rollback. Check panel compatibility when choosing a
version.
[Guide](docs/system-tweaks.md#panel-php)

**Automatic updates.** Covers the distro's security packages and CloudPanel's
own PHP builds on a schedule. Includes Nginx by default; database and CloudPanel
updates are separate choices.
[Guide](docs/system-tweaks.md#automatic-updates)

**MySQL on this server only.** Restricts MySQL and MariaDB to local connections
on `127.0.0.1` and rolls back automatically if the database does not come back
cleanly. The Hardening card also shows where MySQL listens, loaded firewall
status, active remote clients, and whether `root` still uses a default password.
[Guide](docs/system-tweaks.md#mysql-access)
