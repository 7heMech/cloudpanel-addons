# System Tweaks

System Tweaks holds server-level hardening and upkeep, while UI changes live in
[Panel Tweaks](panel-tweaks.md), PHP worker and memory limits live in
[Resource Limits](resource-limits.md), and CloudPanel firewall protocols live
in [Firewall](firewall.md#protocols).

## The page

Six `.section-shell` sections organize the addon: Updates, Hardening, Failed
logins, Account emails, Remote backups, and SSH login. Because every mutation replies with the
full page state, the client serializes changes one at a time and disables
controls until the repaint completes.

A row is one line, `settingLineHtml`: its name and its switch, with what stops
working for sites or people behind the "?", also that SSH guessing protection
can block the person at the page, which ends after an hour. What makes a setting
wrong for some servers stays under the name: visitors' IPs behind another proxy
need the switch off. A row has a status under it only when the server disagrees
with the switch, something needs doing, or a fact decides whether anything does,
and the status is one plain sentence that says what to do or that nothing is
needed. Details such as the certificate's fingerprint, where MySQL listens or
which PHP versions are covered open in a popup from the state beside the switch,
and the server's own error text is in a closed Reason under the status.

A switch with no status under it is in effect as it stands, so every status
reads the server and not only the setting. A protection that is not fully in
place is **Not applied** when its switch is on, and **Still on** or **Not
removed** when it is off, however little of it is left: an edited file, a
drop-in without its rules, a jail still running. It names `clp-addons repair`
only where repair changes that state, and switching on and off again only where
that removes it. A guard script the panel still refuses with, but which this
release did not write, gets a plain sentence: an update that changes a guard
starts the repair that replaces it, and the server is protected meanwhile. The
drift table in `tests/test-system-tweaks.test.ts` puts each tweak through on and
off against applied, not applied, partly applied and unreadable, and a new
switch must be added to it.

Disabling withdraws protections under the settings lock and removes
`system-tweaks.conf` only after releasing it. Before releasing the lock,
withdrawal writes a `withdrawn` mark beside `settings.json` so waiting page
actions refuse instead of running on an unmaintained addon. Enabling clears the
mark, and any mark older than `system-tweaks.conf` is ignored so an interrupted
enable stays usable. Repair ignores the mark so a failed disable still restores
protections.

### Lock settings

**Lock settings** runs the single `lock-settings` verb under the settings lock.
It enables every Hardening and Failed logins switch, including opt-in MySQL
loopback and the SSH jail, and the account emails but those about sign-ins and
new versions once they are set up, then sets [root's lock](security.md#root-locks) on
System Tweaks. It aborts before mutating if the lock file is untrusted or if
fail2ban is missing or masked. MySQL runs last and only after every other
switch succeeds so its restart is never wasted on a refused lock. Partial
failures lock nothing and leave enabled switches on. Panel PHP is never changed
by Lock settings because the panel is untested on PHP 8.2+ and may roll back.

Enabling System Tweaks while already root-locked raises every lockable setting
to its default before applying, leaving opt-in MySQL loopback and the SSH jail
as stored. Re-enabling an already-enabled addon leaves locked switches
untouched.

## Automatic updates

System Tweaks writes `/etc/apt/apt.conf.d/52clp-addons-unattended-upgrades`,
sorting after `20auto-upgrades` and `50unattended-upgrades` while letting later
operator files override it:

- `APT::Periodic::Update-Package-Lists` and `Unattended-Upgrade`: `"always"`
  for `hourly`, the default, and `6h`, or `"1"` for `daily`.
- Distro security pocket: Debian uses
  `codename=${distro_codename}-security,label=Debian-Security`; Ubuntu uses
  `archive=${distro_codename}-security`, preserving Ubuntu's existing
  `Allowed-Origins` without enrolling Ubuntu Pro.
- CloudPanel `component=php-*` for the host architecture, matched by both
  origin, `packages-v1.cloudpanel.io` on x64 and `packages-arm-v1.cloudpanel.io`
  on arm64, and CDN host, `d17k9fuiwb52nc.cloudfront.net` on x64 and
  `d2xpdm4jldf31f.cloudfront.net` on arm64, because Debian 13 Release files
  omit `Origin`.
- `nginx` on by default; `percona-*`, `mysql-*`, `mariadb-*`, and `main` off by
  default because database upgrades restart MySQL and CloudPanel updates via
  `clp-update`.
- `Automatic-Reboot` and `Automatic-Reboot-Time`, either `now` or 24-hour
  `HH:MM`, seeded from existing effective values on first switch-on.

For `hourly` and `6h`, System Tweaks writes systemd drop-ins at
`/etc/systemd/system/apt-daily.timer.d/52clp-addons.conf` with
`OnCalendar=hourly` or `0/6:00` and `RandomizedDelaySec=15m`, and at
`/etc/systemd/system/apt-daily-upgrade.timer.d/52clp-addons.conf` with `*:20`
or `0/6:20` and `RandomizedDelaySec=15m`. Each clears distro `OnCalendar=`
first so upgrades follow package-list refreshes. Selecting `daily` or turning
updates off removes both drop-ins and runs `systemctl daemon-reload`.

Writes validate with `apt-config dump` and require `systemctl daemon-reload` to
succeed. Masked timers are refused. Timers enabled by the addon are recorded so
turning updates off or disabling the addon disables only those. Failures roll
back all drop-ins and timer changes. Installing `unattended-upgrades` runs a
fixed package name with a one-retry `apt-get update` fallback inside a
10-minute action deadline from `addons/system-tweaks/limits.ts`, with the
gateway timeout set 30 seconds longer. Verified against Ubuntu 22.04, 24.04,
and 26.04 in Docker by `tests/integration/integration-system-tweaks-ubuntu.ts`.

### Reading the effective state

Status reads live effective state rather than intent: `apt-config dump`,
`dpkg-query`, and `systemctl is-enabled`; the last
`APT::Periodic::Unattended-Upgrade` assignment in `/etc/apt/apt.conf*` to
identify outside configs or overrides; `apt-cache policy` indexes matched
against `Origins-Pattern` and `Allowed-Origins` using `fnmatchcase` and
`${distro_id}` and `${distro_codename}` grouped by suite and CDN host; the last
block in `/var/log/unattended-upgrades/unattended-upgrades.log` or `.1.gz`; and
`/var/run/reboot-required` plus `.pkgs`.

## Remote backup compression

`backup-compression.ts` patches CloudPanel's
`RemoteBackupCreateCommand` to append `.zst` and pass
`--use-compress-program='/usr/bin/zstd -LEVEL -TTHREADS --long=27'` to
CloudPanel's untouched `TarCreateCommand` builder. Compression level 1 to 12,
defaulting to 3, and 1 to 8 threads, defaulting to 1, are validated at HTTP and
root boundaries with no arbitrary flags. The setting defaults off, replaces the
PHP class atomically without reloading PHP-FPM, and keeps CloudPanel's sources,
excludes, six-hour timeout, Rclone, and retention intact. Because CloudPanel's
File Manager does not extract `.tar.zst`, the UI notes that restoration uses
SSH.

Applying requires `RemoteBackupCreateCommand`, the `TarCreator` call it replaces
and the classes that run `tar` to do what was checked, whatever the CloudPanel version. Their bytes
cannot tell: CloudPanel obfuscates each distro's package separately, so the same
code differs in each, and again in every rebuild. `panel-code.ts` decodes the
strings, follows the `goto`s, numbers the labels and hashes the result, so one
fingerprint per file covers every distro and any release that leaves the code
alone. It throws on PHP it cannot read, which counts as changed. Managed sources
are recognized only when stripping the exact generated block, or an earlier block
without `--long`, leaves the checked code, letting disable restore exact original
bytes without a backup copy. Enabling verifies `zstd` and lints via
`php8.1 -n -l` before replacing, preserving ownership and mode. If one of
those other classes changes while patched, repair restores the original command
and keeps the operator's preference; a changed command itself is left in place. On a known package rewrite,
`repair --anchors-only` reapplies it within seconds. Verified by
`tests/integration/integration-backup-compression.ts`. See
[System Tweaks](../system-tweaks.md#remote-backup-compression).

## The panel's own PHP

`clp-php-fpm` runs the panel, phpMyAdmin, and the root File Manager on EOL PHP
8.1. Panel PHP writes drop-in `clp-php-fpm.service.d/clp-addons-php.conf`,
swapping only the PHP binary in `ExecStart` while keeping CloudPanel's
arguments, config, and `php.ini`. The chosen FPM scans
`/etc/php/X.Y/fpm/conf.d`, picking up the
[upload-progress guard](security.md#php-session-upload-progress).

Switches config-test the new binary, restart `clp-php-fpm`, and probe both
pools directly over their FastCGI sockets within 20 seconds, requiring 200 from
the login page and below 400 from File Manager, and roll back on failure.
Failed versions record their package release so 15-minute repair retries only
after an apt upgrade or new selection. Repair removes the drop-in once
CloudPanel's own unit reaches at least the chosen version, reloads
`clp-php-fpm` via `USR2` after apt replaces the running binary, and falls back
to CloudPanel's PHP if the chosen version is uninstalled. Any third-party
drop-in setting `ExecStart` takes precedence and refuses changes. Disabling
removes the drop-in synchronously under the Panel PHP lock after config-testing
the fallback PHP and verifying the unit restarts, marking the stored choice
withdrawn and rolling back on failure. Untrusted drop-in files are replaced or
deleted.

Under [root's lock](security.md#root-locks), `set-panel-php` allows only
installed versions newer than the currently running panel PHP; repair fallbacks
still run to keep the panel alive. State lives in
`/var/lib/clp-addons/system-tweaks/panel-php.json` with a 90-second gateway
timeout.

## PHP upload-progress mitigation

The guard is platform-wide; see
[Security](security.md#php-session-upload-progress). Install, update, and
repair apply it on every installed PHP-FPM whenever any addon is installed,
even on PHP 8.2.36+, 8.3.37+, 8.4.28+, 8.5.13+, and 8.6.0+ where upstream
flipped the built-in default to `Off` for CVE-2026-115560, so EOL builds stay
protected and `php.ini` overrides cannot re-enable it. Opting out sets
`uploadProgressGuard: false` in trusted `settings.json` while System Tweaks is
enabled; disabling System Tweaks restores the guard until `self-uninstall`.

Status evaluates each FPM's `php.ini` and byte-ordered `conf.d/*.ini` skipping
`[PATH=]` and `[HOST=]`, checks pool `php_value` and `php_admin_value`
overrides, and resolves built-in defaults via one batched `dpkg-query` across
`php*-fpm` packages, failing safe to `On` if unreadable. Panel FPM follows
`systemctl show clp-php-fpm -p ExecStart`. Per-directory `.user.ini` and Nginx
`PHP_VALUE` overrides are not inspected.

## Forged visitor IPs

Stock CloudPanel configures `set_real_ip_from 0.0.0.0/0` in both sites'
`/etc/nginx/nginx.conf`, using `X-Real-IP` until `nginx-common` 1.30.6-2
dropped it, and CloudPanel 6's `/home/clp/services/nginx/nginx.conf`, using
`X-Forwarded-For`. Wherever that line remains, any IPv4 client can spoof
`$remote_addr` for logs, PHP, basic auth, and Cloudflare-only rules.

**Block forged visitor IPs**, stored as `blockForgedRealIp` and on by default,
prefixes `#clp-addons:untrusted ` on `0.0.0.0/0` and `::/0` lines in both
files, keeping `127.0.0.1` and private ranges. On the panel's `nginx.conf`,
which uses `X-Forwarded-For` with `real_ip_recursive on`, it adds a marked
block trusting Cloudflare ranges from `/etc/nginx/cloudflare/ips`. Sites never
get Cloudflare trust on `X-Real-IP` because Cloudflare forwards client
`X-Real-IP` headers unchanged;
[Firewall's Cloudflare visitor IPs](firewall.md#cloudflare-visitor-ips)
supplies visitor IPs to site logs and PHP and removes loopback trust for
tunnels.

Each Nginx instance validates and reloads via the shared transaction, rolling
back the sites' edit if the panel edit fails. The panel config must be a
regular, non-symlink, non-world-writable file owned by `root` or `clp` with
group write only for root's or `clp`'s primary group; sites' `nginx.conf`
requires root ownership with no group write. Owner, group, and mode are
preserved. Sites' `nginx.conf` is released before `nginx-common` upgrades by
[Package conffiles](platform.md#package-conffiles). Verified in Docker by
`tests/integration/integration-real-ip.ts`.

## phpMyAdmin

CloudPanel 6's `/home/clp/services/nginx/sites-enabled/cloudpanel.conf` turns
`$basicAuth` off on raw `$request_uri ~ ^/phpmyadmin`, allowing path traversal
such as `/phpmyadmin/../file-manager/` to skip panel basic auth, and serves
phpMyAdmin internals including `examples/signon.php`, `setup/`, `sql/`, and
composer metadata.

**Lock down phpMyAdmin**, stored as `protectPhpMyAdmin` and on by default in
`addons/system-tweaks/phpmyadmin.ts`, injects a marked block immediately before
`auth_basic $basicAuth;` when the vhost has exactly one `auth_basic $basicAuth;`
and one `auth_basic_user_file`. It sets `$basicAuth` back on whenever the
credentials file exists and normalized `$uri` is not `/phpmyadmin` or under
`/phpmyadmin/`. It also returns 404 before CloudPanel's `\.php$` location for
`examples/`, `setup/`, `sql/`, `vendor/`, `libraries/`, `templates/`,
`locale/`, `tmp/`, dotfiles, package and release files, and
`config.sample.inc.php`, while keeping `doc/` and `/pma/...` sign-in working.

Ownership checks and transaction rollback match the panel's `nginx.conf` on the
separate-Nginx layout, and require a root-owned non-group-writable vhost on the
legacy shared layout. `cli/inject.ts` strips this block when hashing the panel
vhost baseline so neither reconciler sees the other's block as a CloudPanel
rewrite; see [After a CloudPanel upgrade](platform.md#after-a-cloudpanel-upgrade).
Anchor repair and 15-minute repair reapply it after CloudPanel upgrades.

## The panel's certificate

CloudPanel ships one identical expired certificate and public private key on
every install at `/home/clp/services/nginx/ssl-certificates/cert.crt` and
`private.key` under CVE-2023-0391 with SHA-256 `6D:13:60:EC:…:62:4F:2B`, which
stays on port 8443 even with a custom domain configured.

**Use a unique panel certificate**, stored as `replacePanelCert` and on
by default, replaces only CloudPanel's two fixed paths when the server block
names them and the certificate matches the shared fingerprint. Restricting
writes to those fixed paths prevents `clp` from redirecting root writes through
the vhost. It generates an ECDSA P-256 self-signed certificate valid for 800
days, staying under Apple's 825-day limit, with hostname CN and DNS SAN plus
non-loopback and non-link-local IP SANs for `serverAuth`. The pair is validated
and reloaded via a `clp-nginx` transaction, then cached root-only in
`/var/lib/clp-addons/system-tweaks/panel-cert.crt` and `.key` so upgrades
reinstall the same fingerprint and repair rotates within 30 days of expiry.
Custom operator certificates are untouched. Switching off or disabling leaves
the generated certificate in place rather than restoring the leaked key.

## Nginx config injection

CloudPanel renders unvalidated site fields into vhosts loaded by root Nginx and
exposes raw Vhost and PageSpeed editors to non-admins. **Block nginx config
injection**, stored as `blockVhostInjection` and on by default, installs
`vhost-guard.php` as `[clp]`'s `php_admin_value[auto_prepend_file]` via
`/home/clp/services/php-fpm/fpm/pool.d/zz-clp-addons-vhost-guard.conf`.

The guard enforces three categories of checks:

- **Vhost and PageSpeed inputs.** It allowlists Symfony `$_POST` fields for
  Root Directory, blocked bots excluding unquoted regex operators, IPs and
  CIDRs, ports from 1 to 65535, the Varnish server, reverse-proxy URLs, and PHP
  `PHP_VALUE` overrides. The Varnish server is an IP address or `localhost`,
  never another name: Nginx looks names up while loading, and one that does not
  resolve fails the configuration of every site. So do two forms of IPv6
  address that PHP accepts, which every address field refuses, and
  `255.255.255.255` as a blocked or allowed address. It restricts `vhost-template` and PageSpeed forms to active
  `ROLE_ADMIN` users verified via `panel-session.php`, which parses PHP's
  session format strictly with `allowed_classes => false`, rejects
  `mfaAuthenticated === false`, checks role and status in SQLite, and fails
  closed with a 403 naming the failed step if anything cannot be read. It also
  refuses any Vhost editor save reintroducing `{{varnish_proxy_pass}}`,
  `{{nginx_access_log}}`, `{{nginx_error_log}}`, or `/home` log paths, even for
  administrators.
- **Cross-site database user IDOR.** On normalized
  `/site/<domain>/database/user/edit/<user>`, it fails closed before querying
  SQLite, returning 302 to `/login` for unauthenticated or pre-login sessions
  without `_security_main` and 403 for unreadable or pending-2FA sessions. It
  then verifies `<user>` belongs to `<domain>`, returning identical 403s for
  missing and cross-tenant users to avoid an existence oracle.
- **Site log viewer traversal.** On `/site/<domain>/log-file-content` and
  `/site/<domain>/load-logfiles`, it rejects HTTP methods other than `GET`,
  `HEAD`, or `POST`, restricts `service` to `nginx` or `php`, and restricts
  `logFile` to a single safe filename without slashes, leading dots,
  whitespace, control bytes, or `..`.

Installation holds Panel PHP's lock, config-tests `clp-php-fpm`, reloads, and
probes FastCGI within 20 seconds for both login 200 and unauthenticated
`vhost-template` 403, rolling back on failure. Repair restores ownership after
CloudPanel's `chown -R clp:clp /home/clp` and reloads if the live pool stops
refusing. Switching off removes the pool file and reloads before deleting the
script. Existing stored database and Varnish values are audited via
`vhost-values.ts`, parity-tested against PHP using
`tests/fixtures/vhost-guard-values.json`, and reported without auto-modifying.

**Varnish backend, site logs, and logrotate.** In `varnish-backend.ts`, because
site users own `~/.varnish-cache/settings.json` and `~/logs/nginx/`, root Nginx
cannot safely read or append there. A Varnish server the guard would refuse is
replaced by `127.0.0.1:8080`, so the site is served without Varnish. Enabling replaces `{{varnish_proxy_pass}}`
with `include /etc/nginx/clp-addons-varnish/<domain>.conf;`, moves access and
error logs to `/var/log/clp-addons-nginx/<site user>/` with mode `0750` owned
by `root:<site user>` under `0711 root:root` symlinked back from
`~/logs/nginx`, rewrites `/etc/logrotate.d/<site user>` to rotate `~/logs/php`
and `~/logs/varnish-cache` as `su <site user> <site user>` and
`/var/log/clp-addons-nginx/<site user>/*.log` as root with
`create 0640 root <site user>`, and installs an `nginx.service` drop-in running
`clp-addons sync-varnish` before start and reload. A Cloudflare-only site keeps
CloudPanel's `include /etc/nginx/cloudflare/ips;` under its access log line, in
the vhost and in the stored template, and each pass puts it in or takes it out
to match the site's setting. It leaves them alone while `nginx-reload.lock` is
held, which every addon's Nginx transaction does from before it stages a vhost
until it has committed or rolled back, so a reload by logrotate, certbot or
CloudPanel meanwhile cannot undo a staged change. A lock file or directory that
root does not own or others can write counts as free. Those lines name one
site's paths, so Stager turns them back into placeholders before making a copy.
Repair fixes copies released versions made without that: an include or
`{{varnish_proxy_pass}}` placeholder that is a location's only backend on a site
CloudPanel says has no Varnish becomes `proxy_pass http://127.0.0.1:8080;`, and
log lines move to the site's own folder. All file access in user
homes uses `O_NOFOLLOW` directory descriptors and fd-based `chown` and `chmod`,
copying single-link log files only. Nginx's own logs are copied once, into a
site's new log directory, by the run that makes it: the current ones first and
then the newest, at most 32 files and 64 MiB together. Runs wait for each other,
for up to 30 seconds. Whatever is not copied whole, and any
directory found at `~/logs/nginx` later, is moved aside in the site's home. Switching off copies at most the last 64 MiB per
log. Deleted sites' log directories purge once no database row or `sites-enabled` vhost references them
so reused usernames never inherit old logs. Switching off restores
placeholders, home logs, preserving overflow or uncopied files in
`/var/log/clp-addons-nginx-kept/`, and CloudPanel's logrotate file, rolling
back completely on failure. Verified in Docker by
`tests/integration/integration-vhost-guard.ts`.

## PHP pool isolation

CloudPanel PHP-FPM pools listen on `127.0.0.1:<port>` from 11000 through 20000
and above with `listen.allowed_clients = 127.0.0.1`, allowing any local account
to execute PHP as another site's user over FastCGI.

`pool-isolation.ts` atomically loads `table inet clp_addons_php_pools` from
`/var/lib/clp-addons/system-tweaks/php-pools.nft` using `nft -f`. It matches
only exact configured TCP pool ports on output to `lo` so unrelated loopback
ports such as memcached 11211 stay open, accepting uid 0, the panel user,
nginx's user, and each port's own pool user via a `port . uid` set, and
rejecting all others with TCP reset. ufw only flushes `ip filter`, leaving this
table intact.

Drop-ins on each `php<version>-fpm.service` run `clp-addons sync-php-pools` in
`ExecStartPre=` and wrap `ExecReload=` with `sync-php-pools --before-reload`,
the unit's own reload lines, and `sync-php-pools`. `ExecStartPost=` is avoided
because PHP-FPM `Type=notify` units time out waiting for `PIDFile=`. The
pre-reload pass unions pool files with existing table ports so new ports are
closed before bind; post-reload keeps retired ports bound to their previous UID
while `/proc/net/tcp` or `tcp6` still shows a listener until PHP-FPM releases
them, dropping them on the next sync. Both syncs ignore failures so PHP-FPM
still reloads, and read the setting without the System Tweaks lock to avoid
deadlocking against page reloads. Failed `daemon-reload` rolls back drop-ins.

## File Manager

CloudPanel's `[clp-file-manager]` PHP-FPM pool runs as root with a flawed
string-prefix `checkPath`, symlink-following file ops, and root `bsdtar`
extraction. **Restrict File Manager to site files**, stored as
`confineFileManager` and on by default, installs single-file
`file-manager-guard.php` with `panel-session.php` inlined via
`pool.d/zz-clp-addons-file-manager-guard.conf`. It shares `pool-guard.ts`
health probes, locking, and rollback behavior, and tightens the pool socket
from `root:clp 0660` to `clp 0600` so other `clp` group members such as
`clp-addons` cannot reach the root pool.

The guard returns 403 and logs to the panel PHP error log for: invalid
`index.php` paths, unsafe `REQUEST_URI` characters, or invalid `HTTP_HOST` to
block reflected XSS in `$baseUrl`; invalid `cloudpanel` cookies or unreadable
sessions; unknown backend actions; invalid site usernames; any named or derived
path containing `..` or traversing a symlink, or copy, move, and `.gz` targets
inside existing folders containing any symlink; acting on the home directory
itself; non-octal permissions; and archives whose `bsdtar -tv` listing fails or
contains device nodes, FIFOs, sockets, or setuid or setgid entries.

### Every write as the site user

To close TOCTOU symlink races after pre-checks, the guard executes every
content read, write, download, rename, delete, mkdir, upload, chmod, copy,
move, extract, and compress itself as the site user via `runuser -u <user> --`
with argument arrays, never running CloudPanel's root code. PHP-function
actions including `file_get_contents`, `readfile`, `file_put_contents`, upload
move, and `ZipArchive` run in a matching PHP CLI child as the site user,
refusing upfront if CLI, `zip`, or `fileinfo` is missing. Replies mirror
CloudPanel's sessions, error strings, realpath-cache clearing, and
`App\File\Manager::getFileData` via reflection. Only the permissions action's
ownership reset stays root, running
`find -P <home> ... -execdir chown -h <user>:<user> {} +` and skipping if
`fs.protected_hardlinks` is off. Its `chmod` then takes folders one at a time
from the top and files in batches, and a file whose mode cannot be changed, such
as one deleted meanwhile, does not fail the request. Directory listings stay
with CloudPanel.
Verified in Docker by `tests/integration/integration-file-manager-guard.ts`.

## clpctl injection

CloudPanel's sudoers grants `ALL ALL=(ALL) NOPASSWD: /usr/bin/clpctlWrapper`,
which calls `clpctl` as root-equivalent `clp`. `clpctl` strips triple
backslashes and interpolates arguments into `bash -c "…"` strings, giving any
local site user root command execution through its four allowed commands, while
`db:import` executes arbitrary SQL as database admin `root@127.0.0.1`.

**Block clpctl injection**, stored as `blockClpctlInjection` and on by default,
replaces `/usr/bin/clpctlWrapper` with `clpctl-wrapper.sh`. Callers with
`SUDO_USER` of `root`, `clp`, or empty pass straight through to the saved
original. All other callers are restricted to `db:export`,
`system:permissions:reset`, and `varnish-cache:purge`. `db:import` is refused
for these callers because site users can import with their own database
credentials. Every argument passes strict allowlists banning quotes,
backslashes, backticks, `$`, `;`, and newlines, refusing values on valueless
flags and unknown options. `system:permissions:reset --path` is restricted to
`/home/<caller>` itself with no subfolders to prevent component symlink swaps;
`db:export --file` stays shell-safe inside `/home/<caller>`, running with CWD
in the caller's home.

Pinning in `clpctl-guard.ts` gates installation on the wrapper's bytes,
`KNOWN_ORIGINAL_SHA256` and `SHIPPED_WRAPPER_SHA256`, saving the original to
`clpctlWrapper.orig` first. An unknown original pauses it without bricking
`clpctl`. CloudPanel's version is not checked: ours lets through less than the
wrapper it hands on to, so pausing on a version bump would only reopen the way
to root. Disabling restores `clpctlWrapper.orig` and keeps
it if an unrecognized wrapper stands in place. The sudoers rule is left
untouched, and `varnish-cache:purge` SSRF remains an upstream issue. Covered by
`tests/test-clpctl-guard.test.ts`.

## CloudPanel telemetry

CloudPanel's root `clp-agent` posts server hardware, version, all site domains
and apps, and all panel users' names and emails daily to
`https://ing.cloudpanel.io/` with no opt-out. **Block CloudPanel telemetry**,
stored as `blockTelemetry` and on by default, installs
`/etc/systemd/system/clp-agent.service.d/zz-clp-addons-telemetry.conf` with
`IPAddressDeny=any` and `IPAddressAllow=localhost` and restarts `clp-agent`,
keeping dashboard graphs working while dropping all outbound traffic. Status
marks it blocked only when `systemctl show` confirms the drop-in and a
transient probe unit fails to send a UDP datagram that an unfiltered send
gets out, catching containers lacking cgroup BPF. The datagram goes to
`192.0.2.1`, or to `2001:db8::1` when an unfiltered send to `192.0.2.1` fails,
as on an IPv6-only server, which refuses IPv4 sends before the filter sees them.
Deactivation removes it last and warns on failure.

## SSH login message

CloudPanel's `10-cloudpanel` MOTD script calls external CloudFront or cloud
metadata endpoints on every SSH, scp, and sftp session as root. **Server info
at SSH login**, stored as `serverInfoMotd` and on by default, clears execute
bits on `10-cloudpanel`, keeping the file for package upgrades and recording
`motd-banner-off` so switching off restores mode `0775` only if we cleared it,
and installs local-only `10-clp-addons-server-info`. Upgradable package counts
cache atomically in `/run/clp-addons-motd-updates` under a 3-second timeout and
refresh only when `/var/lib/dpkg/status` or `/var/lib/apt/lists` is newer.
`/etc/.clp_custom_domain`, owned by `clp`, is read only as a regular file with
a 1-second timeout and hostname character filtering to prevent FIFO stalls or
terminal escape injection. Anchor repair restores the script within seconds
after CloudPanel's `setupMotd` overwrites `/etc/update-motd.d`.

## Abandoned temp files

Timed-out PHP requests leave large scratch files in `/tmp`. As the first step
of 15-minute repair, and also run by Resource Limits when System Tweaks is off,
`lib/tmp-cleanup.ts` scans top-level `/tmp` without following symlinks and
unlinks regular files owned by CloudPanel PHP site users that no process has
open or memory-mapped: `magick-*` idle over two hours, and `php??????` uploads
or WordPress `*-??????.tmp` files idle over one day. Any inspection failure on
a still-living process aborts cleanup safely without blocking other repair
steps.

## Login jails

Two fail2ban jails default to 5 failures in 1 hour banning for 1 hour on their
own ports: **Block panel login guessing** via `loginJails.panel`, on by default
for port 8443 and custom-domain port 443, and **Block SSH login guessing** via
`loginJails.ssh`, off by default for sshd ports.

### Panel and custom-domain logging

Because CloudPanel's panel Nginx has `access_log off;`, `login-jails.ts`
replaces that http-level line in `/home/clp/services/nginx/nginx.conf`,
commented as `#clp-addons:login-log access_log off;`, with a marked block
mapping failed password logins where `POST /login` returns 302 to `/login`,
failed MFA where `/login/mfa` returns 200 matching optional `/index.php` and
percent-encoded spellings case-insensitively like Symfony 6's router, and
failed basic auth returning 401 with a username to syslog tag
`clp_addons_panel`, logging `$realip_remote_addr` only. The panel jail uses
`backend = systemd[journalflags=1]` matching
`SYSLOG_IDENTIFIER=clp_addons_panel _UID=<clp uid>`, so local users cannot
forge ban lines via `logger`. Its `ignoreip` includes private ranges and
`/etc/nginx/cloudflare/ips`.

For CloudPanel's custom domain at
`/etc/nginx/sites-enabled/custom-domain.conf`, the same maps and an
`access_log` tagged `clp_addons_domain` log `$realip_remote_addr` directly on
sites' Nginx with `_UID=0`, banning on port 443 while keeping `ignoreip` so
Cloudflare proxies are never banned. Only single-server vhosts are edited,
reapplied by the `certificates` watcher and 15-minute repair after
custom-domain saves.

### fail2ban files and service

Managed files `/etc/fail2ban/jail.d/00-clp-addons.conf`,
`/etc/fail2ban/jail.d/clp-addons.local`, which sets `[sshd] enabled = false`
when the SSH jail is off so Debian's default jail does not fail without
`/var/log/auth.log`, and `/etc/fail2ban/filter.d/clp-addons-panel.conf` test
with `fail2ban-client -t` and roll back on failure. Bans use
`nftables-multiport` in `inet f2b-table` at priority -1 so CloudPanel's
`ufw --force reset` never flushes bans. The SSH jail uses `backend = systemd`
and never edits `sshd_config`. Jails require `fail2ban`, `python3-systemd`, and
`nftables`, respecting `apt-mark hold`; `fail2banBefore` preserves preexisting
fail2ban and SSH jail state on toggle-off or disable. `unban` accepts only
these three jails and an IP. Legacy shared-Nginx layouts skip the panel jail.

## Account emails

CloudPanel mails nobody. Five switches do: passwords and email addresses, 2FA
and passkeys, administrators, sign-ins from a new browser, and new versions of
the addons. Sign-ins are off by default; the others start once a test from the
chosen sender was accepted.

### Noticing a change

`clp-addons-account-mail.timer` runs `clp-addons account-mail` a minute after
the last run. It compares CloudPanel's `user` table and Security Keys' passkeys
with the last look, so it sees a change made in CloudPanel, with `clpctl` or by
an addon alike, and a slow or failed email never holds up a sign-in or a change.
CloudPanel's own `event` table would not do: it has no row for a password, email
address or 2FA someone changes on their own account, nor for `clpctl`. It only
adds who made a change in the Admin Area, and the sign-ins.

`panel-accounts.ts` holds everything known of those tables, `account-changes.ts`
decides who is told what without touching the server, and `account-message.ts`
writes the email. An unreadable or empty table changes nothing and is reported
after ten minutes, and passkeys that cannot be read count as unchanged. The first
look only remembers.

Not seen: what is done and undone between two looks, such as an account added and
deleted, and who made a change outside the Admin Area. CloudPanel writes its sign-in event before it asks
for the 2FA code and none for a passkey, so a sign-in email can mean only the
password was right, and a passkey sign-in sends none. Behind a proxy or tunnel
every event can carry the server's own address, so only the browser and system,
without versions, tell sign-ins apart. An address is named when it is public.

### Who is told

The owner is told of their own account, at the address it has. Administrators are
told when one is added, removed, or changed, except of themselves. "Who is an
administrator" is read from the last look, so removing one does not silence them
and one just added is not told. A changed address keeps getting its account's
email for seven days, and changing it again does not push the first one out. For
an administrator that includes the emails about other administrators, since those
tell the owner of a taken account what is done with it.

Nobody chooses for themselves whether they get them: whoever has their account
could then switch them off first. Their address shows in Security Keys' card on
Account → Security. The emails' words are fixed for the same reason, and because
HTML that every mail program shows well is hard to write.

Switching one off needs [step-up](security.md#step-up) and root's lock refuses
it. First the changes not told yet go out, then a last email to every
administrator. Another sender needs step-up too and is announced through the old
one, even with every email off. If Postfix does not take all of those within 20
seconds, nothing changes. Disabling System Tweaks sends them as well but goes on
without. Another server or account for the SMTP Relay profile in use, and
disabling SMTP Relay while a profile is in use, need step-up, since either could
swallow the emails.
Under root's lock the sender cannot change, but the first one can be set up. An
administrator can still break delivery inside the mail service itself.

### New versions

The same look reads the saved answer of the [daily update
check](releases.md#daily-update-check), so nothing more asks the network. A
held-back release is told early only when the header shows it early too: when
that check got an answer that knows no holds, such as GitHub's.
`release-mail.ts` tells each administrator once of a release newer than all that
were told or installed, and once of an urgent one whatever its number, as a fix
can follow a release that was held back again. Pre-releases are left out, also
on a server that follows them. What was out before the emails or this switch
were on is not told, as the header shows it, unless it is marked urgent later.
The card has the version here and the new one, so the title names neither, and below it
stands how to update in CloudPanel and as root. The email cannot say what is new, since
only the new version knows that, nor link to it, as an email with a link would be the
one to imitate. While
CloudPanel's accounts cannot be read it waits, as an administrator may have been
disabled since. Settings saved without this switch read as on, or as off when
the other four are off.

The switch keeps the rules of the others: off needs step-up and a last email,
because without it an intruder could keep a security fix from being noticed.

### Sending

`sendmail` queues each email in Postfix, which retries for five days. With an
[SMTP Relay](smtp.md#the-servers-own-address) profile it goes through that
account, otherwise straight from this server. A sender is saved only after
another server accepted a test to the administrator who asked.

`account-mail.json` in the state directory, root's alone, keeps digests of
password hashes and 2FA secrets, never the values, and the last 20 emails with
Postfix's verdict from the mail log. An email is saved before Postfix gets it, so
a crash can repeat one but not lose it. The newest email to an address in use that
was refused, or has waited an hour, is Action needed in Setup.

Names, addresses and browsers in an email are other people's text: each becomes
one line without control or direction characters, is escaped in HTML and encoded
in headers, and a recipient must be one plain address. No email has a link, a
password or a code.

### The email

The logo stands at the top with the panel's name beside it, below it on a phone
when the name is long. Then comes what happened, whose account and by whom, the facts
in a grey card with what changed in bold, what to do if it should not have
happened, and when, in small. There is no button or link. Administrators are named up to three and counted beyond, and a change whose
switch is off is left out, not called unchanged. A plain text part says the same.

`account-message.ts` keeps to what mail programs share: tables, inline styles for
a light ground, and one style block for dark mode and wider screens. An unseen
mark in names and addresses keeps programs from turning them into links.

The logo is a PNG inside the message, since programs block pictures from
elsewhere and show no SVG. CloudPanel's has a white plate, unseen on white, as
Gmail can darken an email but not its pictures. A logo of the owner's from Theme
& Branding takes its place if it is a PNG of at most 100 KB for both grounds;
otherwise the panel's name stands there, never CloudPanel's logo. The example
email at first setup follows this, except that it does not know the size.

## Database exposure

CloudPanel's MySQL and MariaDB listen on `*` ports `3306` and `33060` and grant
every database user `'name'@'%'`, relying solely on ufw.

### Status and firewall inspection

`databaseStatus` reads `ss -Hltnp` for `mysqld` and `mariadbd`, reporting
**Unknown** if `ss` fails, evaluates live kernel rules via `input-rules.ts`
using `iptables-save -t filter` and `ip6tables-save` across `INPUT` jumps for
non-`lo` inbound TCP and turning accepts to **Unknown** if `nft list chains`
shows non-iptables input hooks, lists non-loopback connected peers, and probes
empty and `root` password logins via `mysql` or `mariadb --no-defaults` on
`127.0.0.1` and public addresses, caching results for 15 minutes in
`database-check.json` to avoid triggering login lockouts. System Tweaks never
changes root's password because CloudPanel stores it encrypted in `db.sq3`.

### Binding to loopback

**MySQL on this server only**, stored as `databaseLoopback` and off by default
because it restarts MySQL and may drop external clients, writes
`zz-clp-addons-loopback.cnf` with `bind-address = 127.0.0.1` and
`loose-mysqlx-bind-address = 127.0.0.1` in the first existing directory among
`/etc/mysql/mariadb.conf.d`, `/etc/mysql/mysql.conf.d`, and `/etc/mysql/conf.d`.
Before restarting, it refuses explicit bind or defaults CLI flags on the
running daemon, reporting option names only so arguments holding credentials
never leak, refuses if `ss` fails, and verifies effective settings with the
daemon's own `--verbose --help`.

For systemd socket-activated MariaDB using `Accept=no` `mariadb.socket` with
recognized `ListenStream` entries, refusing other socket units,
`database-socket.ts` writes
`/etc/systemd/system/mariadb.socket.d/zz-clp-addons-loopback.conf` resetting
`ListenStream=` to existing Unix sockets plus `127.0.0.1`, keeping `::1` for
IPv6-origin listeners. It stops service and socket together, reloads systemd,
and starts them together so systemd releases public descriptors. Only
canonical, checksum-verified root-owned managed files may be replaced or
removed.

Restarts wait up to 60 seconds for active state, loopback-only listeners, and a
`127.0.0.1` protocol handshake, failing immediately if active on public IPs,
and roll back files and restart on failure. Already-loopback servers write the
config without restarting; stopped services stay stopped. Repair restores or
removes managed files without restarting units, warning if units are busy.
Verified in Docker with systemd and MariaDB 10.11 by
`tests/integration/integration-database-socket.ts`.

## Unknown hostnames

Setup raises Action needed when sites' Nginx stops refusing unknown hostnames
on wildcard port 80 or 443 listeners. `default-server.ts` parses `nginx -T`,
ignoring failures since broken configs report elsewhere, to verify the
effective `default_server` or first server block for each wildcard IPv4 and
IPv6 port 80 and 443 listener carries `return 444` and, on 443,
`ssl_reject_handshake on`.

## How the code is laid out

Each tweak module exports one `Tweak` from `tweak.ts` describing defaults,
state, verbs, repair, withdrawal, restoration, and its UI row. `registry.ts`
defines explicit per-phase orders, `TWEAKS`, `STATE`, `HARDENING`, `REPAIR`,
`WITHDRAW`, `RESTORE`, and `LOCK_SETTINGS`, pinned by
`tests/test-system-tweaks-registry.test.ts`. `action.ts` executes phases under
one settings lock, merging each tweak's keys into the live file and checking
root's lock under that lock. `verbs.ts` stays a zero-import literal whose
`lock` flags drive root's lock.

Phase failure semantics:

- **Withdrawal in `WITHDRAW`.** Panel PHP runs first outside the settings lock
  so a fallback failure aborts cleanly. Under the lock, `clpctl` guard and
  backup compression run before other protections so missing originals or
  edited backup code abort before disabling anything else. Any locked failure
  re-installs `putBack` protections such as the hardened `clpctl` wrapper and
  kicks off repair immediately. Telemetry, the SSH login message and account
  emails run last and only warn.
- **Restore in `RESTORE`.** Runs under the lock, stopping on failure except for
  MySQL, backup compression, telemetry, and the SSH login message, which warn
  and defer to repair. Panel PHP runs in `always`, and the panel certificate
  and account emails run in `after` with warning-only failure.

## Retiring a mitigation

Run each read-only check on a new CloudPanel release with the setting off, or
against the saved original, to verify whether upstream fixed the root cause.
All rows were confirmed unfixed on CloudPanel 2.5.4-3 and clpctl 6.0.8.

| Mitigation and setting | What CloudPanel still does | Read-only check, unfixed if... | Remove when gone |
| --- | --- | --- | --- |
| Nginx config injection, `blockVhostInjection` | Renders unvalidated Vhost and PageSpeed settings into root-loaded vhosts and exposes Vhost editor to non-admins; see [disclosure](https://seclists.org/fulldisclosure/2026/Oct/14) and [CVE-2024-44765](https://nvd.nist.gov/vuln/detail/CVE-2024-44765) | Saved Vhost or PageSpeed values appear verbatim in `sites-enabled/<domain>.conf`, or Vhost editor is reachable by non-admins | the setting, `vhost-guard.*`, role gate, `SECURITY.md` entry, and tests |
| Site Varnish file, part of `blockVhostInjection` | Renders backend from tenant-writable `~/.varnish-cache/settings.json` via `{{varnish_proxy_pass}}` | `sqlite3 /home/clp/htdocs/app/data/db.sq3 "select vhost_template from site"` or rendered vhosts still carry `{{varnish_proxy_pass}}` | the Varnish include in `varnish-backend.ts`, `SECURITY.md` entry, and tests |
| Site nginx logs, part of `blockVhostInjection` | Points `access_log` and `error_log` at user-owned `/home/<user>/logs/nginx/` followed by root Nginx | Rendered site vhost names `access_log /home/<user>/logs/nginx/...` | the log move in `varnish-backend.ts` including `sitesWithHomeLogs` and `sitesWithOwnLogrotate`, `SECURITY.md` entry, and tests |
| Logrotate, part of `blockVhostInjection` | Rotates `/home/<user>/logs/*/*.log` as `su root root` | `grep -H '^\s*su ' /etc/logrotate.d/<site-user>` shows `su root root` | the logrotate rewrite in `varnish-backend.ts` and its tests |
| PHP pool isolation, `isolatePhpPools` | Pools listen on `127.0.0.1:<port>` TCP accessible to any local user | `grep -hE '^listen =\|^listen.allowed_clients' /etc/php/*/fpm/pool.d/*.conf` shows `127.0.0.1:<port>` TCP instead of per-pool Unix sockets | the setting, `pool-isolation.ts`, drop-ins, `SECURITY.md` entry, and tests |
| phpMyAdmin lockdown, `protectPhpMyAdmin` | Turns off `$basicAuth` on raw `$request_uri ~ ^/phpmyadmin` and serves phpMyAdmin internals | `grep -n 'request_uri.*phpmyadmin' /home/clp/services/nginx/sites-enabled/cloudpanel.conf` matches, or `curl -k https://127.0.0.1:8443/phpmyadmin/setup/` is not 404 (both must be fixed before retiring) | the setting, `phpmyadmin.ts`, `SECURITY.md` entry, and tests |
| File Manager, `confineFileManager` | Root FPM pool with prefix `checkPath`, symlink-following ops, and root `bsdtar` | `grep '^user' /home/clp/services/php-fpm/fpm/pool.d/file-manager.conf` is `user = root` and File Manager follows `..` or links | the setting, `file-manager-guard.*`, `SECURITY.md` entry, and tests (keep `panel-session.php` while Vhost guard / `pool-guard.ts` still uses it) |
| Panel certificate, `replacePanelCert` | Serves shared expired certificate and public private key on port 8443, [CVE-2023-0391](https://nvd.nist.gov/vuln/detail/CVE-2023-0391) | `echo \| openssl s_client -connect 127.0.0.1:8443 \| openssl x509 -noout -fingerprint -sha256` matches `6D:13:60:EC:…:62:4F:2B` | the setting, `panel-cert.ts`, `SECURITY.md` entry, and tests |
| Password guessing for panel, `loginJails.panel` | Records only successful logins; panel Nginx sets `access_log off;` with no rate limit | `grep -n 'access_log' /home/clp/services/nginx/nginx.conf` shows `access_log off;` and `/login` has no rate limit | the panel jail, Nginx logging block, `SECURITY.md` entry, and tests |
| Password guessing for custom domain, `loginJails.panel` | Custom domain proxies from sites' Nginx on 443 to `127.0.0.1:8443` | `grep -n 'proxy_pass.*127.0.0.1:8443' /etc/nginx/sites-enabled/custom-domain.conf` matches | the `clp-addons-domain` jail and log line with the panel jail |
| Password guessing for SSH, opt-in `loginJails.ssh` | sshd allows password and root logins with no working default fail2ban jail | `sshd -T \| grep -E 'passwordauthentication\|permitrootlogin'` shows `yes` or password and no working sshd jail | the SSH jail wiring |
| MySQL exposure, opt-in `databaseLoopback` | Listens on `*` and grants every DB user `'name'@'%'` | `ss -tlnp \| grep -E ':3306\|:33060'` shows `*:3306` or `*:33060` and new DB users have host `%` | the setting, `database.ts`, `database-socket.ts`, `SECURITY.md` entry, and tests |
| clpctl injection, `blockClpctlInjection` | World-executable `NOPASSWD` `clpctlWrapper`, backslash stripping, `bash -c` strings, admin `db:import` | `grep 'clpctlWrapper' /etc/sudoers.d/cloudpanel` shows `NOPASSWD` and `grep str_replace /home/clp/htdocs/app/files/bin/clpctl` shows triple-backslash stripping; original saved at `/var/lib/clp-addons/system-tweaks/clpctlWrapper.orig` | the setting, `clpctl-guard.ts`, `clpctl-wrapper.sh`, `SECURITY.md` entry, and tests |
| CloudPanel telemetry, `blockTelemetry` | `clp-agent` posts site domains and panel user PII daily to `ing.cloudpanel.io` | `strings /usr/sbin/clp-agent \| grep -E 'ing.cloudpanel.io\|FROM user'` prints both | the setting, `telemetry.ts`, `SECURITY.md` entry, and tests |
| Panel PHP on PHP 8.1, opt-in `panelPhp` | Runs panel, phpMyAdmin, and File Manager on EOL PHP 8.1; see [php.net EOL](https://www.php.net/eol.php) | `php8.1 -v` is 8.1.x and `clp-php-fpm` runs PHP 8.1 | the setting and `panel-php.ts` |
| Cloudflare visitor IPs, Firewall `visitor-ip.json` | Site logs and PHP see edge or tunnel IP; `cloudflare` format trusts unverified `CF-Connecting-IP`; `127.0.0.1` trusted for `X-Real-IP` | `grep -E "log_format main\|REMOTE_ADDR\|set_real_ip_from 127" /etc/nginx/nginx.conf /etc/nginx/fastcgi_params` shows `$remote_addr` and uncommented `127.0.0.1` | the Firewall setting, `addons/firewall/visitor-ip.ts`, `SECURITY.md` entry, and tests, keeping `lib/visitor-ip.ts` for Maintenance Mode |
| Forged visitor IPs, `blockForgedRealIp` | Panel Nginx sets `set_real_ip_from 0.0.0.0/0;` | `grep 'set_real_ip_from 0.0.0.0/0' /home/clp/services/nginx/nginx.conf` shows uncommented line | the setting, `real-ip.ts`, `SECURITY.md` entry, and tests |
| PHP upload progress, every install | Older and EOL PHP-FPM builds default `session.upload_progress.enabled` to On, [CVE-2026-109619](https://github.com/php/php-src/security/advisories/GHSA-6wmf-4rv5-p3rp) and [CVE-2026-115560](https://github.com/php/php-src/security/advisories/GHSA-658j-r8rw-q6mx); flipped in 8.2.36, 8.3.37, 8.4.28, 8.5.13, and 8.6.0 | any supported or shipped PHP-FPM build (checked per FPM binary/version, not just default CLI `php -i`) still defaults `session.upload_progress.enabled` to `On` | the `uploadProgressGuard` and `php-guard` wiring |

Removing any row also removes its `SECURITY.md` line, its row in
[the operator guide](../system-tweaks.md), its tests, and its entries in
`registry.ts` and `verbs.ts`.
