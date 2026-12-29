# System Tweaks

Hardening, automatic updates, panel PHP, account emails, remote backups and the
SSH login message.
PHP worker limits and the server memory budget are in [Resource Limits](resource-limits.md).

Running `install.sh` without `--addons` does not enable System Tweaks
automatically. Enable it from the **Addons** page or with `clp-addons enable
system-tweaks`.

Enabling System Tweaks turns on its default hardening protections (listed in
[SECURITY.md](../SECURITY.md#mitigations)). Some defaults change existing
behaviour: sites behind a non-Cloudflare public proxy lose visitor IPs, site
users can no longer run `clpctl db:import`, and repeated failed logins on the
panel's custom domain block an address from HTTPS on every site for an hour
(also starting `fail2ban` if it is installed but stopped).

**MySQL on this server only**, **Block SSH login guessing**, **Install updates
automatically**, and **Compress remote backups with Zstandard** stay off until
you switch them on. **Panel PHP** keeps CloudPanel's current version unless you
choose a newer installed PHP.

## Locking the protections

Locking keeps hardening protections on so a compromised panel administrator
account cannot switch them off from the browser.

A locked System Tweaks lets the panel switch the Hardening and Failed logins
protections and the account emails on, but never off, and move the panel's PHP
only to a newer version, even from an administrator's account. A new install locks
`system-tweaks` before enabling any addon. That initial lock does not enable
System Tweaks or switch on opt-in settings such as **MySQL on this server
only** or **Block SSH login guessing**.

- From the panel: choose **Lock settings** in the Hardening card's header. It
  turns every Hardening and Failed logins switch on, including MySQL on this
  server only (MySQL restarts; apps on other machines lose access) and SSH
  login guessing, then locks. fail2ban must be installed first (**Install
  fail2ban** under Failed logins). If one cannot be switched on, nothing is
  locked. Account emails, once set up, are switched on too, except the
  ones about sign-ins and new versions.
- From a root shell or the panel's root terminal: `clp-addons lock
  system-tweaks` locks the switches as they are; off ones can still be switched
  on from the page.

While locked, System Tweaks can be enabled from the Addons page but not
disabled. `clp-addons unlock system-tweaks`, as root, hands everything back;
`clp-addons lock` lists what is locked. `clp-addons update` suggests the lock
when System Tweaks is enabled and unlocked, and never adds it.

Unlocked, switching a protection off, moving the panel's PHP to an older
version or disabling System Tweaks asks for your 2FA code or a passkey; the
check holds for that session for five minutes. 2FA or an administrator set up
in the last 24 hours does not count until `clp-addons step-up trust <user>`,
as root, says it does. An administrator without 2FA is refused and told the
root command that makes the change instead. If step-up says its record is
missing or damaged, run `clp-addons step-up reset`, then `trust` each
administrator you vouch for.

If `/etc/clp-addons/locks.json` is damaged or not root's alone, everything
lockable stays locked and `lock` and `unlock` refuse. Note which addons it
locked, `rm /etc/clp-addons/locks.json`, then lock those addons again. If
`/etc/clp-addons` itself is not root's alone, make it so (`chown root:root`,
`chmod go-w`) and run the command again.

## Automatic updates

1. Open **Addons → System Tweaks**. If `unattended-upgrades` is missing, choose
   **Install it** beside **Install updates automatically**. It can take up to ten
   minutes when apt is busy.
2. Switch on **Install updates automatically**. It runs every hour by default,
   from `apt-daily.timer` and `apt-daily-upgrade.timer`, and installs the
   distro's security updates and every PHP version CloudPanel ships. Its options
   appear under it: choose **Every hour**, **Every 6 hours**, or **Once a day**
   under **Schedule**; Nginx is included by default; MySQL and CloudPanel itself
   only if you switch them on.
3. Open **Repositories** to see every apt source and whether it is covered. An
   uncovered source still needs `apt upgrade`.

Switching automatic updates, Nginx, MySQL or CloudPanel off asks for your 2FA
code or a passkey, as [step-up](#locking-the-protections) does; the schedule and
reboot options do not.

The page makes one change at a time: while one runs, its row shows **Working**
and the other settings are disabled until it finishes.

**Last run** shows the last result from
`/var/log/unattended-upgrades/unattended-upgrades.log`. Open it for the packages
it installed, or for the complete error, including the package URL if recorded. HTTP 404 means
the repository did not provide the requested package; it is not a successful
update. When an update such as a kernel needs a restart, the page says since when. With
automatic reboot on, it says when the server restarts by itself; with it off,
the page warns after a week.

Switch on **Reboot when required** to allow automatic restarts, then choose
**Right after the update run** or **At a set time**. A time is saved when you
leave the field or stop typing. The time uses the server timezone shown next to it, not your browser's.
Switching updates on the first time keeps the reboot policy your apt files
already had. If a later apt file sets another time, the page says so under the
setting. Changes affect future update runs and do not reschedule or cancel an
already queued shutdown.

If updates were already on before System Tweaks, the page says they are set up
outside System Tweaks and names your file. If that setup
leaves out CloudPanel's PHP, switch on **Install updates automatically** to add
it. Switching off removes only
`/etc/apt/apt.conf.d/52clp-addons-unattended-upgrades` and System Tweaks'
systemd timer overrides (`apt-daily.timer.d/52clp-addons.conf` and
`apt-daily-upgrade.timer.d/52clp-addons.conf`), so your own setup and the
distro's timer schedule are left as they were. Disabling System Tweaks removes
them too.

On Ubuntu 22.04, 24.04 and 26.04 this uses Ubuntu's security pocket and preserves
any existing Ubuntu Pro/ESM update rules. It does not activate Ubuntu Pro. Ubuntu
may already have automatic updates on; check **Repositories** because that alone
does not cover CloudPanel's PHP builds.

To try a run without installing anything:

```bash
unattended-upgrade --dry-run -d
```

## Remote backup compression

**Compress remote backups with Zstandard** is off by default. CloudPanel
creates uncompressed `backup.tar` files for Remote Backups. Switching
this on makes the next remote backup create and upload `backup.tar.zst`.
It applies to scheduled backups and **Create Backup** in CloudPanel.

Compression level defaults to **3**, with **1 worker thread**. Levels 1 to 12
and 1 to 8 workers are available. Higher levels trade CPU time and memory for
potentially smaller archives; more workers use more CPU and memory. The space
saved depends on the contents, and already compressed media and database dumps
may shrink little. Scheduling, storage destinations, exclusions and retention
remain CloudPanel's. Database dumps keep their `.sql.gz` format, and existing
backups are untouched.

The server needs the `zstd` package. If the page reports it missing, install it
as root with `apt-get install zstd`. CloudPanel backup code that was edited, or
changed by an update, is reported on the page and is not replaced. Repair
re-applies the setting after a supported CloudPanel package restores its own
code. If the package or compressor becomes unsupported while the recognized
tweak is still installed, repair restores the stock command and reports the
problem. Switching off, or disabling System Tweaks, restores the original backup
command; a backup already running finishes in the format it started with.

Restore `.tar.zst` archives over SSH. CloudPanel's File Manager does not offer
extraction for this format. Save the archive as `~/tmp/backup.tar.zst` and, as
the site user, extract it into an empty directory before copying the files you
need:

```bash
mkdir ~/tmp/backup-restore
cd ~/tmp/backup-restore
zstd -t ../backup.tar.zst
tar --zstd -xf ../backup.tar.zst
```

The restore machine also needs `zstd`. Old `.tar` backups still restore with
`tar -xf backup.tar`. Disabling compression does not convert or delete backups
already stored remotely.

## PHP upload-progress mitigation

Every installation turns off `session.upload_progress.enabled` on each PHP-FPM,
CloudPanel's own included, with `99-clp-addons-upload-progress.ini`. Open the
number of PHP versions beside the switch to see each FPM's effective value and
which file set it. When a PHP setting or a pool turns it on again, that link says
so instead. Switching the mitigation
off removes only that file. It comes back if System Tweaks is disabled.

## Panel PHP

**Panel PHP** is opt-in and keeps CloudPanel's own PHP version by default.
Under **Addons → System Tweaks → Hardening**, choose a newer installed version
to move CloudPanel's pages, phpMyAdmin and File Manager off PHP 8.1. The page
warns while the panel is left on PHP 8.1. Site PHP versions keep their own
settings.

The change restarts the panel's PHP service and checks its login page and File
Manager. If either check fails, the previous configuration is restored.
Choose **CloudPanel's own** to undo the override. Disabling System Tweaks also
removes the override; enabling it again reapplies the saved choice through repair.

## Forged visitor IPs

**Block forged visitor IPs** is on by default. It protects PHP, logs, basic
auth, and **Allow traffic from Cloudflare only** against forged visitor IP
headers by trusting forwarded IPs only from local proxies, private networks, and
Cloudflare for the panel. It never holds updates back: automatic updates still
install Nginx, and CloudPanel when enabled.

A panel behind Cloudflare keeps its visitors' addresses. Switch this off only if
a load balancer or proxy other than Cloudflare, on a public address, sits in
front of this server or its panel. For site visitor IPs behind Cloudflare or a
Cloudflare Tunnel, see
[Firewall's Cloudflare visitor IPs](firewall.md#cloudflare-visitor-ips).

## phpMyAdmin

**Lock down phpMyAdmin** is on by default. It hardens phpMyAdmin access rules
and hides unused phpMyAdmin files. Opening phpMyAdmin from a site's
**Databases** page works as before, and its help links keep working.

Turning this off removes the rules from the panel vhost. While it is on, repair
reapplies them within seconds when a CloudPanel update rewrites that file. The
panel vhost can belong to root or `clp`; System Tweaks keeps its owner and
permissions and refuses files writable outside root and the panel's group.

## Panel certificate

**Use a unique panel certificate** is on by default. It replaces CloudPanel's
default port 8443 certificate with one generated on this server for its hostname
and IP addresses. The server signs it itself, so your browser warns the first
time. Open **Valid until** beside the switch, compare the SHA-256 fingerprint
there with the one in the warning, then accept it. After that there is nothing to do until the
certificate is replaced, in the last 30 days before it expires.

Any certificate you installed yourself stays untouched. A CloudPanel custom
domain, set under **Admin → Settings**, keeps its own Let's Encrypt certificate
on port 443. Port 8443 still answers on the server's IP and uses the generated
certificate.

If a CloudPanel update restores the default certificate, repair puts the
generated one back within 15 minutes. Run `clp-addons repair` to apply it
immediately. Switching this off stops future replacements and keeps the
certificate currently installed.

To see what the panel serves:

```bash
openssl s_client -connect 127.0.0.1:8443 </dev/null 2>/dev/null | openssl x509 -noout -subject -enddate -fingerprint -sha256
```

## Unknown hostnames

CloudPanel's `/etc/nginx/sites-enabled/default.conf` makes Nginx refuse any
hostname it has no site for. Without it, an unknown domain pointed at this
server reaches an existing site. Setup shows **Action needed** when it no longer
holds. To put CloudPanel's file back:

```bash
cat > /etc/nginx/sites-enabled/default.conf <<'EOF'
server {
  listen 80 default_server;
  listen [::]:80 default_server;
  listen 443 quic reuseport default_server;
  listen 443 default_server ssl;
  listen [::]:443 quic reuseport default_server;
  listen [::]:443 default_server ssl;
  ssl_reject_handshake on;
  server_name _;
  return 444;
}
EOF
nginx -t && systemctl reload nginx
```

If a site's vhost has `default_server` on 80 or 443, remove it there.

## Nginx config injection

**Block Nginx config injection** is on by default. It validates site Nginx,
Varnish, log, and database settings to prevent unauthorized config or
cross-site changes. Only administrators can save the **Vhost** editor and
PageSpeed settings; other users can still view a site's vhost.

Refusals are logged to `/home/clp/logs/php/error.log` as `clp-addons vhost
guard: refused ...` with the reason. If an administrator is refused the Vhost
editor and the reason is not a pending two-factor code, the guard could not read
their session: switch this setting off until `clp-addons` is updated. Turning it
off removes all validation checks under this switch.

With this setting on, Varnish backends load from root-owned files under
`/etc/nginx/clp-addons-varnish/<domain>.conf`, refreshed on each Nginx reload.
Invalid Varnish settings are skipped until fixed. A Varnish server must be an IP
address or `localhost`: a site that names another host is served without Varnish
until you enter its IP address, and the page lists it.

Each site's Nginx logs move to `/var/log/clp-addons-nginx/<user>/`, with a link
at `~/logs/nginx`, so CloudPanel's **Logs** tab, SSH access, and logrotate keep
working. If the old directory held files besides logs, it stays at
`~/logs/nginx.before-clp-addons-<time>`. Deleting a site deletes its directory
there too. Keep the managed Varnish include and log paths when editing a vhost:
the **Vhost** editor refuses the raw template placeholders and log paths under
`/home`. The addon only rewrites root-owned vhosts. If the page lists a site
whose vhost still writes logs under `/home`, make its file in
`/etc/nginx/sites-enabled/` owned by root with mode 644 (`chown root:root`,
`chmod 644`), then run `clp-addons repair`.

System Tweaks also updates site logrotate files so tenant-owned log folders
rotate as the site user while Nginx logs rotate as root in their own directory.
Hand-edited files in `/etc/logrotate.d/` are left alone and listed on the page.
Turning this setting off restores the original placeholders, `~/logs/nginx`
directories, and logrotate files. Anything it cannot copy back in full, such as
a log over 64 MiB, stays in `/var/log/clp-addons-nginx-kept/<user>-<time>/`,
which only root can open; delete that folder when you no longer need it.

The page also lists previously saved site or Varnish settings that the guard
would now refuse. Review each listed site and its vhost in
`/etc/nginx/sites-enabled/`. `clp-addons repair` prints the same list.

## Isolate PHP pools

**Isolate PHP pools** is on by default. It limits each site's PHP-FPM pool to
Nginx, the panel, and that site's own user to prevent cross-site PHP execution.
Memcached, Redis, and other local services are unaffected.

The rules live in a dedicated nftables table, `inet clp_addons_php_pools`, which
CloudPanel's **Firewall** page and ufw leave alone. Each PHP-FPM version
refreshes the table on start and reload when CloudPanel adds, moves, or removes
a site. Tools that connect to another site's PHP-FPM pool from their own
account, such as a monitoring agent, stop working: run them as root or turn this
setting off.

## File Manager

**Restrict File Manager to site files** is on by default. It confines File
Manager access and file operations to each site's own directory and user
permissions. Browsing, editing, uploading, extracting, compressing, and
downloading ordinary files work as before. Symbolic links stay in place and
keep working for the site, but File Manager will not open them.

File reads and changes run as the site's own user: editing, saving, downloading,
uploading, renaming, deleting, creating, copying, moving, extracting,
compressing, and changing permissions. Files and folders the site user cannot
read or write can no longer be opened or changed in File Manager until you fix
their ownership with **Change Permissions**. Each action logs `runuser` session
open and close entries in the system journal.

Refusals are logged to `/home/clp/logs/php/error.log` as `clp-addons file
manager guard: refused ...` with the reason. If File Manager refuses every
request with a panel session error, CloudPanel has changed its session format:
switch this setting off until `clp-addons` is updated. Turning it off removes
the guard.

## Failed logins

**Block panel login guessing** is on by default. After 5 failed panel logins
from one address within an hour, fail2ban blocks that address from port 8443 for
an hour. Wrong passwords, wrong two-factor codes and wrong basic-auth passwords
all count. The block covers only the panel, so you can still reach the server
over SSH.

Logins through CloudPanel's custom domain count too, from seconds after you
save it. They pass through the sites' nginx on port 443, so an address blocked
for them loses HTTPS to every site on this server for the hour, not only the
panel.

**Block SSH login guessing** is off by default. Switched on, it blocks an address
from SSH for an hour after 5 failed logins within an hour. An SSH client that
offers several wrong keys counts as failing, so make sure yours offers the right
key first.

SSH records failures even without fail2ban installed. When you switch the jail
on, it reads the last hour of those logs, so addresses can appear under **Blocked**
immediately. These are actual bans on this server.

Both need fail2ban. If it is missing, choose **Install fail2ban**, which installs
`fail2ban`, `python3-systemd` and `nftables`. Switching both jails off, or
disabling System Tweaks, puts fail2ban back as it was: stopped if it was not
running before, and still running with your own jails if it was.

Never blocked: loopback and this server's own addresses; the panel jails also
never block private networks or Cloudflare; the SSH jail can. Behind
Cloudflare the server sees only Cloudflare's addresses, so the panel jail blocks
nothing; use Cloudflare's rate limiting there. Add your
own addresses to `ignoreip` under `[DEFAULT]` in `/etc/fail2ban/jail.local`,
keeping `127.0.0.1/8 ::1`, then run `fail2ban-client reload`.

**Blocked** lists the addresses, each with **Unblock**. Over SSH:

```bash
fail2ban-client status clp-addons-panel   # or clp-addons-domain, sshd
fail2ban-client unban 203.0.113.7
```

The setting never changes sshd. The page warns when sshd accepts passwords,
including through keyboard-interactive login, or root can log in. To stop that,
first check that your key logs in, then run the command the page shows. It adds
the lines that apply to `/etc/ssh/sshd_config.d/10-keys-only.conf` and reloads
sshd:

```
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
```

sshd keeps the first value it reads, so a line in an earlier file, or higher up
in that one, still wins. Before you close the session, reload the page: the
warning is gone once the new values win. If it stays, find the other line
with `grep -rniE 'PasswordAuth|KbdInteractive|PermitRootLogin' /etc/ssh/sshd_config*`.

## Account emails

Emails people when their CloudPanel password, email address, 2FA or passkeys
change, and administrators when one is added, removed or changed. It works for
changes made in CloudPanel and with `clpctl`, within about a minute. A change
undone again before then sends none.

It also emails administrators when a new version of the addons is out: once per
finished release, and once more if it is marked urgent later.

1. Create a profile in [SMTP Relay](smtp-relay.md) if you have a mail service.
   Without one the emails leave straight from this server, and many land in spam.
2. Open **System Tweaks → Account emails**, choose what to send through, and
   enter a **From** address your mail service lets you use.
3. Choose **Send me a test and turn on**. The page names the address it goes to,
   your own in CloudPanel. Once another server accepts it, the emails are on.

**Sign-in from a new browser** is off by default. CloudPanel
records a sign-in before the 2FA code, so this email can also mean someone only
had the password. Signing in with a passkey sends none.

When an email address changes, the old one is told too and keeps getting that
account's emails for seven days. With Security Keys enabled, everyone sees on
CloudPanel's **Account → Security** page where theirs go. Switching an email off or changing the sender
asks for your 2FA code or a passkey, and every administrator gets a last email.
Nothing changes when that email cannot be sent. Disabling SMTP Relay asks too
while the emails go through it.

**Sent** lists the last 20 emails, with what a mail server refused. A refused one
also appears under **Action needed** in Setup for up to seven days, or until a
later one to that address arrives. To see the timer, run `systemctl status clp-addons-account-mail.timer`.

## clpctl restrictions

**Restrict clpctl for site users** is on by default. It restricts `clpctl` calls
from site users to prevent privilege escalation and cross-site access while
leaving root and panel operations unchanged.

For site users:

- `db:import` is refused. Import your own database with your own credentials
  through phpMyAdmin or `mysql -u<your database user> <your database> < dump.sql`.
- `system:permissions:reset` works only on the site's entire home directory, not
  on a single subfolder.
- `db:export` and `varnish-cache:purge` work as before with ordinary values.

Panel operations and root commands such as `clpctl db:import`, `site:add`, and
`db:add` are unaffected, including Stager and operator commands.

It installs only over a CloudPanel wrapper it was built against, whatever the
CloudPanel version, saving the original first. If CloudPanel ships a wrapper it
does not recognize, the page shows **Paused** and leaves that wrapper in place so
`clpctl` keeps working; update `clp-addons` to support the new one. When a
CloudPanel update restores a wrapper it knows, `clp-addons repair` reapplies it.
Turning
this off restores CloudPanel's original wrapper. If the saved original is lost
while the hardened wrapper is installed, the page reports it and `clpctl` stops
until you restore CloudPanel's original wrapper and run `clp-addons repair`.

## CloudPanel telemetry

**Block CloudPanel telemetry** is on by default. Once a day CloudPanel's
`clp-agent` sends CloudPanel the server's ID and hardware, every site's domain
and every panel user's name and email. The setting cuts the agent off from the
network, so nothing leaves the server; it keeps drawing the dashboard's graphs.
CloudPanel's update and announcement checks still work.

To check it, `systemctl show clp-agent -p IPAddressDeny` prints
`IPAddressDeny=::/0 0.0.0.0/0`. Switching it off removes the drop-in and
restarts the agent.

## SSH login message

**Server info at SSH login** is on by default. In place of CloudPanel's welcome
banner, SSH logins show uptime, load, memory, disk use, IP addresses, pending
updates, whether a reboot is required and the panel's address. Site users who
log in over SSH see it too.

CloudPanel's banner looks up the server's address online at every login. The
setting turns `/etc/update-motd.d/10-cloudpanel` off and adds
`/etc/update-motd.d/10-clp-addons-server-info`. A CloudPanel update puts the
banner back; System Tweaks turns it off again within seconds. Switching it off,
or disabling System Tweaks, removes the script and turns the banner back on.

To see it without logging in, run `run-parts /etc/update-motd.d`.

## Abandoned temp files

Every 15 minutes System Tweaks removes the PHP and ImageMagick temp files that
timed-out requests left in `/tmp`: ImageMagick's after two idle hours, PHP
uploads and WordPress downloads after a day. It removes only files a PHP site's
own user owns and no process has open. There is nothing to set. Resource Limits
does the same while System Tweaks is off.

## MySQL access

**MySQL on this server only** is off by default; **Lock settings** turns it on.
Under **Hardening**, it says whether the firewall already keeps other machines
out (nothing needs doing) or lets them reach MySQL (**Open**), and names any
client connected from another address. The link beside the switch has the
addresses and ports MySQL listens on. The page also warns when the `root` account still logs in with a
default or empty password.

Switch on **MySQL on this server only** to restrict MySQL or MariaDB to local
connections. It writes `zz-clp-addons-loopback.cnf` into
`/etc/mysql/mysql.conf.d` (or `mariadb.conf.d`) and restarts the database. Sites
lose their database connection briefly. The configuration is checked first;
conflicting startup options or unsupported configurations are reported before
restarting. If the database does not come back within a minute, the previous
configuration is restored and started again. A running server that answers but
still listens publicly is rolled back immediately.

On servers using **mariadb.socket**, systemd owns the listeners and ignores
MariaDB's `bind-address` for those sockets. The setting also adds its own socket
override, keeps the existing Unix sockets, and restricts TCP to localhost.
IPv6 listeners retain access through `::1`. It stops and starts the database
and socket together so the old public listener is closed. Original unit files,
other overrides and socket activation stay in place; switching off removes
only the addon's configuration and restores the server's own listening setup.

Sites, the panel and phpMyAdmin keep working. Anything on another machine that
connects to this MySQL stops working, including a desktop SQL client. Use an SSH
tunnel instead:

```bash
ssh -L 3306:127.0.0.1:3306 root@your-server
```

It stays off by default because the page cannot tell whether something remote
uses the database. Check the **Connected now from** line and your
Firewall page for a rule on port 3306 before switching it on. Switching it off
removes the addon's configuration and restarts MySQL (and its socket when used).
Repair and addon activation/deactivation reconcile configuration without
restarting the database. The page reports when the live listener still needs
the saved change applied. For socket activation, a service-only restart does
not replace systemd's listener; apply it during a suitable interruption with:

```bash
systemctl stop mysql mariadb.socket
systemctl start mariadb.socket mysql
```

If the page says root logs in with a default password, change it on every root
account the list below shows. "From this server" is usually `'root'@'127.0.0.1'`
or `'root'@'localhost'`; "from other hosts" is an account such as `'root'@'%'`.
CloudPanel logs in as `'root'@'127.0.0.1'` with the password it stores, so that
account's new password must also go into CloudPanel, or its Databases page stops
working. Change it in MySQL first.

1. List root's accounts, then set a new password on each one:

   ```bash
   mysql -h 127.0.0.1 -u root -p -e "SELECT user, host FROM mysql.user WHERE user = 'root'"
   # The account CloudPanel uses:
   mysql -h 127.0.0.1 -u root -p -e "ALTER USER 'root'@'127.0.0.1' IDENTIFIED BY 'new-password'"
   # Every other host the list shows, such as '%' or 'localhost':
   mysql -h 127.0.0.1 -u root -p -e "ALTER USER 'root'@'%' IDENTIFIED BY 'another-password'"
   ```

   If you do not use `'root'@'%'` from another machine, drop it instead:
   `DROP USER 'root'@'%'`.

2. In CloudPanel, open **Admin → Settings → Database Servers**, edit the `127.0.0.1` server,
   enter the `'root'@'127.0.0.1'` password and save. CloudPanel checks it before
   saving. The other accounts' passwords do not go into CloudPanel.
3. Open a site's **Databases** page to confirm the panel still connects.
