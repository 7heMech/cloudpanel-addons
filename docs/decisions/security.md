# Security

## Trust and limits

The trusted components are root, CloudPanel's administrators, the installed
addon binary and manager, and CloudPanel's authentication, session storage and
database. The manager's restricted Unix account limits direct access to the
host. The root gateway restricts the operations it may request, but is not a
containment boundary for a compromised manager.

Most gateway actions rely on the manager's authentication and caller context.
The root action validates the supplied arguments and any named user's site
access, but the gateway does not independently require that user's session for
administrator-only actions. Terminal, the own-account verbs, the delegated site
verbs (`delegated-read` and `delegated-write`), and requests that need
[step-up](#step-up) do require a session, which the gateway checks itself. The executable check identifies an
allowed program; it cannot establish that the process has not been compromised.

The addons do not change the Unix identity of CloudPanel's site nginx workers
or File Manager pool. On the stock layout both run as root. The
[System Tweaks guard](system-tweaks.md#nginx-config-injection) checks known
configuration inputs and keeps raw Vhost and PageSpeed edits administrator-only.
It does not provide per-site operating-system isolation or validate every
directive an administrator writes. Previously saved settings are inspected and
reported, not automatically repaired.

## Privileged actions

The web manager has no sudo access, and none to Docker where a server has it. Privileged requests go to the
root gateway on `/run/clp-addons/auth.sock`, which is available only to root and
the `clp-addons` group. In production the gateway also checks that the peer is
the `clp-addons` account running the root-owned installed binary.

The gateway accepts only the addon and verb combinations each addon declares
web-reachable in its `addons/<name>/verbs.ts` (the manager's in
`manager/verbs.ts`), and starts `/usr/local/bin/clp-addons` with an argument
array. A root-only verb is declared with the reason the web may not reach it. Each action validates all
arguments again before deriving paths, locking, or changing the host. Unknown
addons, verbs, free-form paths, and malformed action replies are rejected.

The gateway's streaming mode is restricted to the verbs declared `stream`: it starts one worker, pipes its output without
interpreting addon data, and stops the worker when the manager socket closes.
The gateway itself re-authorizes the duplex stream and every delegated stream,
as below; for the other streams that stays with the manager that owns them.

One stream, `terminal:session`, declared `duplex`, also carries bytes from the manager to the
worker, and it is the one privileged action the gateway does not take on the
manager's word. The request carries the CloudPanel session id; the gateway
checks it as it checks any session, requires an active administrator, and passes
the user it found to the worker as `--panel-user` -- a manager that names one is
refused. The one-shot action path refuses that verb outright, and the worker
refuses to run without an environment marker only the stream sets, so the check
cannot be skipped by asking the other way. The gateway checks the session again
every 15 seconds and stops the worker when that check and another a second
later both fail. The session id never appears on a command line, and neither
does a root terminal's one-use ticket: the request carries it, and the gateway
passes it to the worker in `CLP_ADDONS_TICKET`, which only root can read.
Everything after the
request line is copied to the worker's stdin unread, and the worker hands both
pipes to `runuser`, so no root process reads what the browser typed. The worker
gets a fixed `PATH` and nothing else from the gateway's environment, and the
site user's process never inherits the gateway's stderr. See
[Terminal](terminal.md).

The one-shot actions declared `own-account` (Security Keys' `keys`,
`register-options`, `register` and `remove`, WordPress Tools'
`my-new-site-defaults` and `save-my-new-site-defaults`, and the manager's
`my-access`, `step-up-options` and `step-up-verify`) are checked the same
way for any active account rather than an administrator: the request carries the session
id, the gateway appends the `--panel-user` it found, a manager that names one is
refused, and every other action refuses a session id instead of ignoring it.
These verbs have no direct-spawn fallback in the client. See
[Security Keys](security-keys.md) and
[WordPress Tools](wp-tools.md#defaults).

### Delegated site-scoped access

Administrators can delegate per-site access to five site addons (`dns`, `git`,
`maintenance`, `instatic`, and `stager`) for CloudPanel Site Managers
(`ROLE_SITE_MANAGER`) and Users (`ROLE_USER`), each set to `Off`, `Read`, or
`Site Write`. Server-wide addons (System Tweaks, Firewall, Resource Limits,
SMTP Relay, Terminal, Manager), Redirects, the administration of Panel Tweaks,
Security Keys and WP Tools, shared DNS profiles, API credentials, whole-zone
Cloudflare or WAF settings, DNS-only domains, and the panel hostname remain
strictly administrator-only and cannot be stored in the delegated policy.
Stager is restricted to Site Managers; CloudPanel Users cannot be granted
Stager access in policy, at the gateway, in actions, or in UI templates.

Policy lives in `/var/lib/clp-addons/manager/access.json`, written atomically
by root under a file lock at mode `0640 root:clp-addons` (so the manager can
gate HTTP requests without spawning root while panel usernames stay unreadable
to site accounts). `lib/delegated-access.ts` opens the file through one
descriptor without following links and checks owner, mode, and parent
directory trust. Only a missing file falls back to the backwards-compatible
defaults (`git` and `instatic` at `Site Write` for `ROLE_SITE_MANAGER`, and
`Off` for everything else). Any symlink, untrusted owner or mode, writable
parent directory, or invalid JSON or schema fails closed to `Off` for every
non-administrator. Per-user overrides can raise or lower a user's role default,
including setting `Off`. Saving a change through `manager:access-save` that
raises any role default or account grant under either delegated role (including
removing a lowering `Off` override, adding an override above either role
default, or replacing a damaged fail-closed file with any non-`Off` grant)
requires [step-up](#step-up), checked under the access file lock without relying
on a point-in-time role snapshot; lowering or revoking access stays free without
step-up.

Verbs reachable by delegated non-administrators declare `delegated-read` or
`delegated-write` in their `verbs.ts` table. For both one-shot and streaming
requests, the gateway verifies the live `cloudpanel` session and database role,
reads `access.json` itself, rejects any caller-supplied `--as-user` or
`--access-level`, and refuses `--preview-user` for non-administrators or on
write verbs. For non-administrators, the gateway checks the user's effective
grant for the addon and appends `--as-user=<user>` and
`--access-level=<level>` itself. Every root action rechecks `access.json`,
verifies site ownership in CloudPanel's database via `panelUserOwnsSite` or
`panelUserSites`, redacts secrets on `Read` and preview (Git push webhook
tokens and Stager generated database/Instatic passwords), and enforces
addon-specific boundaries: `instatic create` and `instatic delete` (which also
removes the CloudPanel site) require `ROLE_ADMIN` or `ROLE_SITE_MANAGER`;
cloning or promoting an Instatic site through Stager also requires Instatic
`Site Write`; DNS site actions refuse non-CloudPanel sites, DNS-only domains,
and the panel hostname by name even when a CloudPanel site carries it; delegated
site sync skips any record outside the site's own scope (such as apex `{zone}`
or sibling-site records), and verification TXT mutations fail closed when any
assigned domain in the same zone cannot be planned. One-way
delegated streams (`watch-job`) recheck both the live session and the user's
grant in `access.json` every 15 seconds and stop the worker if access is
revoked or lowered below the level the stream opened with, so a `Site Write`
stream lowered to `Read` ends. Stager reads the grant again for every job
snapshot it sends, so a lowered grant redacts generated passwords before the
gateway's next recheck. The manager never runs a session-bound or delegated
verb itself when the gateway socket is missing.

Administrators can verify effective access on `/addons/access` and open a
server-rendered read-only preview at `/addons/access/preview` (`--preview-user`
on `delegated-read` verbs only, with mutation scripts omitted and controls
disabled).

Maintenance actions also require the normalized domain to exist in
CloudPanel's site database. The public maintenance directories allow traversal
without directory listing; flag files remain root-only and HTML files are
readable by Nginx. Custom pages are size-bounded, stripped of active markup,
and served with a restrictive content security policy.

WordPress Tools (addon identifier `wp-tools`) is the only addon that puts its
own code inside a site, and it is a separate addon for that reason: an operator
who does not install it does not have that code on the box, and the gateway's
addon-and-verb table refuses its verbs to anything else. It installs a
must-use plugin and a one-time secret, and later removes them, through
`runuser` as the site's user: the site's user controls every name under its
root, so a symlink there would aim a root write or `rm -rf` anywhere on the
box. Those commands get only a fixed `PATH`, not root's environment. Minting
has ten seconds and removal has thirty. It refuses a domain the panel does not
have, a root that is not a WordPress, and a site account that belongs to the
box or shares its uid with another site, as SMTP and Terminal do. The secret is
a SHA-256 of a token that lives for a minute, is removed before it is compared,
and travels in a POST body rather than a URL.
An administrator can explicitly allow their request address through CloudPanel's
native basic-auth IP allowlist. The root action rejects that operation for
named non-administrator requests, preserves the site's credentials, and updates
only the native allowlist and a trusted generated vhost, validating and reloading
Nginx with rollback on failure through the same vhost machinery as Cloudflare IP
Access. Extra access rules and unknown includes in the affected authentication
scope are refused, including CloudPanel's Cloudflare range include, so adding
`satisfy any` cannot turn an existing access rule into a public auth bypass.
Minting runs before the basic-auth database transaction, and maintenance
bypasses run after it commits. The shared HTTP IP reader normalizes mapped IPv4
hosts before either gate uses the request address; native basic-auth allowlist
updates normalize mapped single hosts while preserving CIDRs. Consent to a
maintenance bypass does not authorize a basic-auth bypass. Nginx commands and
worker handovers are bounded on both the change and recovery paths, leaving
recovery time within the gateway's 60-second deadline. Only the sign-in
window's own page lets a form leave, and only to the one site it signs in to.
Disabling removes the sign-in helper from every site. Accepted
IP bypasses stay in their respective CloudPanel or Maintenance Mode settings.
Optional
Varnish automation runs fixed WP-CLI commands after dropping root to the site's
Unix user, using its configured PHP version, for the same accounts sign-in
accepts and under a deadline root enforces itself. Only administrators can manage
that policy or install the official CLP plugin; sign-in's non-administrator
exception does not apply. Checks, installations and MainWP connections run as
background jobs whose runner the gateway cannot start; the page can only start
one of a fixed set of tasks and watch it. Plugins chosen on CloudPanel's
new-site form are named only by a WordPress.org slug of a strict pattern or by
the random id root gave an uploaded zip; root inspects each zip without
extracting it, fetches directory plugins only from WordPress.org's API and
download host, refuses a site that already exists, and hands each zip to the
site's user on stdin. Uploads reach root through the gateway in parts under its
input limit and are kept root-only until a job installs or discards them. Only
administrators upload. Site managers choose only directory plugins and zips an
administrator put among the server's default plugins, and only while an
administrator's switch allows it, which root reads along with the account's role and status in CloudPanel's database. The normal WordPress plugin remains installed when
automation stops. See [WordPress Tools](wp-tools.md).

Panel Tweaks' size measurement is the same kind of job: the page can start the
one measurement and watch it, but not run it, and neither verb takes a path or
a site. The unattended sweep is the repair timer's and has no gateway verb. See
[Panel Tweaks](panel-tweaks.md#measure-now-is-a-background-job).

CloudPanel's native basic-auth allowance inherits its global real-IP trust.
CloudPanel's `set_real_ip_from 0.0.0.0/0`, dropped from the sites' Nginx in
`nginx-common` 1.30.6-2, accepts a forged `X-Real-IP` from
any IPv4 peer, so anyone who knows an allowed IP can replay it to bypass
authentication. [System Tweaks](system-tweaks.md#forged-visitor-ips) removes that
line by default; a box without it keeps the native trust. Ordinary
Cloudflare proxy requests carry the visitor in `CF-Connecting-IP`, which that
configuration does not use; Nginx sees the edge, so the panel IP may never
match. Both limits appear in the confirmation. WordPress sign-in itself changes
no real-IP trust.

### Root locks

An administrator can switch a protection off from the web, so a stolen
administrator session could switch them all off. `clp-addons lock <addon>`
holds them to the safer state: while it holds, the panel can only switch a
protection on, never off. The gateway checks the verbs the addon declares
`lock`, on the one-shot and streaming paths alike. An `"on"` verb passes only
when its JSON input names at least one setting and sets every one to `true`;
anything else gets the usual "root has locked" refusal. The action checks again
under the settings lock, so a request admitted before `lock-settings` took that
lock cannot switch off what it just switched on. A `"newer"` verb, the panel's
PHP, reaches the action, which alone knows the version the panel runs and
accepts only a newer installed one. The manager refuses to disable a locked
addon, alone or among several, when the job is asked for and again when its turn
comes, so one queued before a lock does not run; it lets a locked addon be enabled, since enabling only
adds protection. System Tweaks declares its Hardening and Failed logins switches and the panel's
PHP; updates, backups, unblocking and the SSH login message stay with
administrators. Firewall declares its Cloudflare visitor IPs switch under root's
lock (`clp-addons lock firewall`), keeping tunnel IP forgery closed while
leaving site and cloud-firewall rules editable by administrators. Upgrading
from an installation where System Tweaks was locked carries the lock to
Firewall when the visitor-IP preference migrates, so `set-visitor-ip` remains
locked without freezing Firewall's other switches. If System Tweaks was disabled,
visitor IPs migrate switched off and no lock is carried.

So a panel lock can only freeze protections on. While locked, the panel can
switch a protection on, enable the addon or move the panel's PHP to a newer
version. A stolen administrator session can at worst push the server toward
its safer state; it cannot switch protections off, let alone lock them off.
The one way to lock from the web is System Tweaks' `lock-settings` verb, which
switches every lockable switch on first and locks only if all of them came on.

Only root removes a lock, from a shell: `unlock` is not a gateway verb, and
the web can only add one, through `lock-settings`. `lock`, `unlock`, `lock-settings` and a
fresh install change the list through one function that holds a file lock, so
concurrent runs keep each other's change, and that makes the same file and
directory checks as every reader before it writes. A root shell is not held to
a lock, since it could unlock anyway; that includes the panel's root terminal,
so an administrator root allowed one unlocks from there.

A new install locks System Tweaks before it enables any addon. `update` never
adds a lock, because an existing box's switches may be off on purpose; it
prints a one-line hint while System Tweaks is enabled and unlocked.

The locks are `/etc/clp-addons/locks.json`, mode `0644` so the manager can show
them, read through one descriptor opened without following links. Only a
missing file means no locks. A file that cannot be read, is not root's alone,
is not a regular file or does not parse, or a directory others could remove it
from, locks every lockable addon; `lock`, `unlock` and `lock-settings` then
refuse, and for an untrusted file tell root to remove it and lock again what
should stay locked, and for an untrusted directory to make it root's alone.
A read error is reported as it is, so a healthy file is not removed. A write
creates the directory `0755` whatever root's umask. The page leaves a locked
switch that is on read-only and an off one free to switch on, taking which
switches from the verbs' `lock` flag, and names the command to run in a root
terminal, or `clp-addons lock` when the file is damaged.

### Step-up

The threat is a stolen administrator session acting alone, such as a cookie
lifted from a browser. Without a lock it could switch every protection off.
So on an unlocked addon, everything the lock would refuse needs a fresh second
factor from the session that asks: a System Tweaks protection or Firewall's
Cloudflare visitor IPs switched off, the panel's PHP moved to an older version,
and disabling System Tweaks or Firewall. Turning off a Hetzner or netcup
Cloudflare-only firewall, lowering Panel access, a Cloudflare edge review that
lowers the SSL/TLS mode, turns Always Use HTTPS off or lets another address skip
the WAF, a site's Cloudflare only or its
default for new sites, or automatic updates or their Nginx, MySQL or CloudPanel
packages, asks too, though no lock holds them. Raising delegated non-admin
access via `manager:access-save` (`raise-access`) also requires step-up, as does
another sender for [account emails](system-tweaks.md#account-emails), or another
server or account for its SMTP Relay profile (`change`), and disabling SMTP Relay
while they go through it, which the gateway reads from its policy, while
lowering or revoking delegated grants stays free. A site's Cloudflare only is
CloudPanel's own setting, so its site form and vhost editor still turn it off
without step-up; only the addon's path asks. The schedule, the reboot option
and its time stay free: each leaves security updates installing. Each verb declares
`stepUp` next to `lock` in its `verbs.ts`, and `weakens` in
`lib/root-locks.ts` reads the request against it; anything it cannot read as
switching on counts as off. `{ offExcept }` reads JSON input as `"off"` does,
leaving out the keys it names. Switching on never asks, and keeps its own checks,
such as a cloud firewall's review. Step-up never unlocks: only root removes a
lock, from a shell or the root terminal.

The gateway enforces it on the one-shot and streaming paths, after the lock,
so a lock still refuses what step-up would let through, disabling a locked
addon included, before any prompt. The manager sends a
step-up verb with the request's CloudPanel session (`gatewaySession` in
`lib/gateway-client.ts`); the gateway checks it is an active administrator's
and whether it passed step-up in the last five minutes, and refuses a request
without one. The panel's PHP (`older`), delegated access saves
(`raise-access`), account emails' sender (`change`), and Panel access and the edge defaults (`lower`) are the rules the gateway cannot
decide alone, so it passes its answer to the action in `CLP_ADDONS_STEP_UP`,
and each action refuses a move to an older PHP version, a widened access
policy, a lower Panel access level or a lowered zone without it. A
root shell is held to neither.

The factor is a passkey from Security Keys, while that addon is on, or a
CloudPanel TOTP code, checked by the root terminal's own code
(`addons/security-keys/second-factor.ts`): a single-use challenge bound to the
session and the sign-in on it, a code from a step after the sign-in's, each step accepted once, and
a guess budget the account shares with the root terminal. A success holds for
five minutes for that panel session and the sign-in on it, not the account:
the hold is keyed by the session's digest and CloudPanel's sign-in stamp, so
signing in again on the same session id ends it. It also records the `user.id`
and the factor it was passed with, and every weakening request looks at the
ledger first, so it ends as well once root resets the ledger or that factor no
longer counts. The refusal carries
`data.stepUp`, and the page's `call()` opens the prompt, the root terminal's
markup in a dialog, then sends the request again. When no code would count,
the prompt offers only the passkey.

A code phished and relayed live is out of scope: the proxy that relays it
holds the session too. A stolen session could still swap the factor: switch
2FA off and set up its own, add a passkey, or create an administrator with 2FA
of its own and sign in as it. So root records when the addons first saw each
active administrator, a digest of its TOTP secret (CloudPanel makes a new one
whenever 2FA is set up again) and a digest of each passkey's credential id and
public key, in `/var/lib/clp-addons/step-up/factors.json`, root's alone. The
client chooses a credential id, so a key pair registered under the id of one
removed is a new passkey; Security Keys also refuses any id it has removed. A factor or an
administrator first seen less than 24 hours ago does not count: long enough
for the owner to see Setup's notice and act, short enough not to hold up a real
new administrator for long. CloudPanel's Account → Security page tells an
administrator without 2FA about the wait, in one line under its button. Install, update, repair, Setup and every step-up
check look, so a change is seen within fifteen minutes; a late first sighting
only makes the wait longer. A `user.id` that changed, a demotion, a
deactivation and a removed factor are forgotten, so they count as new if they
come back.

Only the first install, or an update from a release before 2.2.0-rc.3, the
first with step-up, seeds a missing ledger, with every
current factor trusted, so nobody is stuck after updating; a passkey or an
administrator CloudPanel created in the last day keeps that time instead. A
`seeded` file is written beside every ledger, so once there has been one, a
missing ledger stays missing whatever runs next, an update an administrator
starts from the panel included. Then, and with a ledger of another version,
every look counts nothing: step-up refuses with the root command, and Setup's
Action needed asks root to run `clp-addons step-up reset`. That rebuilds the ledger with every administrator
and factor first seen now, so a factor an intruder added does not count
either, and replaces a ledger or directory root does not own alone, which
refuses every step-up the same way, as does one that does not parse.
`clp-addons step-up trust <user>` then makes an account root vouches for, and
its current factors, count at once, ends the step-ups it passed, and gives back
its guess budget; the code it used last stays used. When `/var/lib/clp-addons` itself is not root's
alone, the refusal says to make it so. `clp-addons step-up` lists each
administrator's factors, with when each was first seen and each passkey's name
and registration time, so root sees what `trust` would approve, and a passkey
as not counting while Security Keys is off; `trust` lists what it trusted.

An administrator with no TOTP and no passkey that counts is refused, with the command that makes the
same change from a root shell. Setup's Action needed asks that administrator to set up 2FA, or to
enable Security Keys or set up a 2FA code when its only factor is a passkey while that addon is off,
and tells the others of an administrator first seen in the last day. New 2FA raises no notice: it
confirms nothing for a day, and the refusal says so.

## CloudPanel authentication

The gateway reads the bounded `cloudpanel` session file without following
symlinks, verifies its owner and size, and parses only the expected Symfony
token shape with depth and item limits. It checks expiry, and refuses a session
whose `mfaAuthenticated` marker is anything but `true`, which is what a pending
TOTP challenge leaves. An absent marker is accepted for a user without TOTP.
For a user with TOTP it is accepted only while Security Keys is enabled:
CloudPanel's own `/autologin`, which that addon uses after a verified key and
which only root or the panel's user can mint a token for, never writes one, and
neither does a login from before TOTP was turned on. CloudPanel serves both
sessions; without the addon, the gateway keeps refusing them. On a
normal CloudPanel installation it also rechecks the user's active status and
role in CloudPanel's database for every request, and that the `user.id` and
password hash in the session are still that user's. CloudPanel ends the sessions
of a deleted account or a changed password only when they next open one of its
pages, and leaves the file until then.

Expiry is the session's own `u + l` metadata. CloudPanel leaves
`session.cookie_lifetime` at 0, so `l` is 0 and the bound is whenever PHP's
garbage collector would drop the file: the gateway reads
`session.gc_maxlifetime` from the panel's own php.ini rather than assume PHP's
documented 1440 seconds, which had been logging operators out of the addon
pages twenty-four minutes after their last panel page -- a wait a job watched
over SSE reaches on its own.

The manager requires `ROLE_ADMIN`. Invalid sessions return to CloudPanel's
login page, and authentication failures do not fall back to anonymous access.

The gate is where a request goes by default, after the URL is taken apart and
before the route is chosen. The liveness probe the update page polls is inside
it, and nothing reads it without a session: the page that polls it has one. The
exceptions are below: sixteen named routes, two routes settled ahead of the
gate by a credential of their own, and one public route for branding images.

Sixteen routes are named as exceptions. Eight are WordPress Tools':
`POST /wp-tools/api/sign-in`, the `GET /wp-tools/api/session` that hands out
the CSRF pair, and `GET /wp-tools/api/site-kind`, which says only whether one of
the caller's own sites is a WordPress. The links that use them are injected into
CloudPanel's own Sites page and site pages, which a non-administrator sees too.
`GET /wp-tools/api/plugin-search`, `POST /wp-tools/api/new-site` and
`GET /wp-tools/api/new-site-status` are the plugin picker on CloudPanel's New
WordPress Site form and the page it lands on, which site managers use as well.
The handler turns away anyone but an administrator or a site manager; root
holds a site manager to the administrator's switch, to WordPress.org plugins
and the server's default ones, to a domain CloudPanel does not have yet, to a site CloudPanel's event log
says that account created, and to the status of the job they recorded
themselves. `GET` and `POST /wp-tools/api/my-new-site-defaults` read and save
the caller's own default plugins for that form; they are `own-account`, so the
gateway reads whose they are from the session, and root holds a site manager to
the same switch. Uploading, the switch and the server's default stay behind
the gate.
The ninth is Panel Tweaks' read-only `GET /panel-tweaks/api/panel`, which
answers the script injected into that same page with the sites CloudPanel would
list for the caller. Three are DNS's: `POST /dns/api/provision` and its
`GET /dns/api/session`, which Panel Tweaks' script calls on the page a new site
lands on, for whoever created it, and `GET /dns/api/site`, which a site's
SSL/TLS page asks for that site's readiness.
The remaining four are Security Keys' own-account routes, called from the card
on CloudPanel's Security page; the gateway reads whose keys they are from the
session itself.

A session that only clears the gate this way is dispatched straight to that
addon, ahead of the update check and the manager's own routes, so nothing else
in the manager runs for it. The authorisation it skips here is made up for as
root: the sign-in and provision actions are told which panel user the request is
for and refuse any site CloudPanel would not list for that account, and the
plugin picker's are told which site manager it is for. Each addon names its
routes as exact strings in its definition's `selfScopedRoutes`, rather than a
prefix or a pattern, so a route cannot join them by being named something similar.

The manager also holds such a request to the verbs declared for its caller.
Each verb declares who may ask for it from the web: `admin`, `site-manager`,
`delegated-read`, `delegated-write`, `panel-user` (any signed-in account, which
the route names to root with `--as-user`), `own-account` or `pre-gate`. A
request that passed the gate as a non-administrator, or a route answered ahead
of the gate, runs with its caller and effective delegated grants recorded, and
the gateway client refuses any verb above them before the socket is reached.
Root's own checks do not depend on this one.

An addon may also have an entry in `lib/delegated-addons.ts`, the one allowlist
of delegatable addons, from which the policy defaults, the Site Manager only
rule, the Access page and the site tabs are all derived. It lets the gate admit a signed-in `ROLE_SITE_MANAGER` or `ROLE_USER` to that
addon's mount only when `manager/access.json` grants that account `Read` or
`Site Write` for that addon. DNS, Git Deploy, Maintenance Mode, Instatic CMS,
and Stager have one (with Stager hard-restricted to `ROLE_SITE_MANAGER`).
Each addon's HTTP handler keeps fleet overviews, global settings, and mutations
beyond the caller's grant strictly refused, while root actions enforce
site ownership and policy independently. All other addons and the manager's own
pages (including `/addons/access` and `/addons/access/preview`) remain strictly
administrator-only, apart from `GET /addons/api/my-access` (used by injected
site-tab scripts to reveal only the tabs the signed-in account is granted on
that site) and the named `selfScopedRoutes`.

One route ahead of it takes a different credential. A `POST` to
`/addons/git/hook/<domain>/<token>` is a push-to-deploy delivery, and the token
is a per-site secret the Git addon minted and keeps in a root-owned `0600`
record. It is a second credential type rather than an exception: the route
returns a response only when the root gateway confirmed the token, and returns
null for everything else, so a stranger, a wrong token and a rotated one all
fall through to the gate and receive the login redirect byte for byte. Nothing
about the URL says whether a site has a webhook. The token is compared with
`timingSafeEqual` where the record can be read, which is root -- the manager
cannot read it, so verifying the delivery and queueing its deployment are one
gateway call. This route is necessarily outside `guardMutation`: a repository
sends no CSRF token and its Origin is not the panel. For the same reason it is
the one path under `/addons/` the panel's optional basic auth does not cover:
the proxy block gives `/addons/git/hook/` its own location with
`auth_basic off`, and every other addon page and pre-gate route keeps it.

The other is passkey sign-in, `POST /addons/security-keys/login/options` and
`/login/verify`, called from the login page before there is a session. The
key's signature is the credential, checked as root against a single-use
challenge root signed, so issuing one writes nothing. Both routes exist only while the addon is installed and
require the panel's own Origin; every other request under that prefix meets the
gate. See [Security Keys](security-keys.md).

The third has no credential, because what it serves is public: `GET
/addons/panel-tweaks/branding/<sha256>.<ext>` answers the logos and favicon
Theme & Branding puts on CloudPanel's pages, the login page among them. The name
must be a content hash, and root answers only a file a branding slot currently
names; anything else falls through to the gate. The reply carries
`nosniff`, a `sandbox` policy with `default-src 'none'`, so an SVG opened on its
own runs and loads nothing, and an SVG carrying scripts, event handlers or
embedded documents is refused at upload as well. The same prefix answers the
installable app's manifest, icon and service worker, which say nothing but the
host the request named and which of those images is the icon. See [Panel Tweaks](panel-tweaks.md).

What a stranger gets back is the redirect Symfony sends for any path CloudPanel
will not serve them, reproduced byte for byte: same status, same headers, same
body, and no `Content-Length`, which means streaming the body rather than
handing Bun one whose length it can count. The project's own header policy used
to go over the top of it, and that was the one thing that told `/addons` apart
from the rest of the panel. It still applies to everything behind the gate.

A response can outlive the request that authorized it. The job event stream
rechecks the session every 15 seconds and closes when the account loses access.
Delegated addon job streams (`git`, `instatic`, `stager`) recheck the live
session, role, and `manager/access.json` grant in both the manager and the root
gateway every 15 seconds; other job streams and Terminal require an
administrator. A Stager clone's job record carries the database and Instatic
passwords it generated, which root redacts on `Read` and preview responses.

State-changing HTTP requests also require the expected origin and a CSRF token.
The token cookie is scoped to the whole panel rather than to `/addons`, because
an addon page mounted into one of CloudPanel's own site pages runs at that
page's path and has to read it. Path is not what protects it: the panel is a
single origin, so any panel page could read the cookie at any path, and the
same-origin check and `SameSite=Strict` are what refuse a forged request.

## One response and one body policy

`lib/app-http.ts` builds every HTML and JSON response an addon or the manager
sends: content type, `Cache-Control: no-store` and the security headers,
applied before the caller's own headers so a deliberate override -- Maintenance
Mode's preview CSP, the year-long cache on the editor mode asset -- is the only
way to differ from the default. A page that needs another Content-Security-Policy
builds it with `contentSecurityPolicy`, which replaces or adds directives by
name, so a change to the default cannot leave an override silently matching
nothing. Caller headers are merged through `Headers`
rather than spread, because spreading a `Headers` instance yields nothing and
silently drops what the caller asked for, and `Set-Cookie` is taken from the
accessor that keeps repeated cookies apart rather than by name. The CSRF cookie
is attached by the same builder, so no response can set it without the rest of
the policy, and `guardMutation`'s own refusals go out through it too.

Request bodies are read by one bounded reader. It refuses a declared
`Content-Length` over the limit before reading anything, and counts the stream
as it arrives so a chunked body with no declared length -- or a declared length
that lies -- is abandoned at the limit rather than buffered whole. Invalid JSON,
JSON that is not an object, and a `Content-Length` that is not the run of digits
RFC 9110 defines each have their own message and status. What the fields mean
stays with the handler that owns them: the reader does not pretend a type
parameter validates anything.

Percent-decoding of path segments goes through one helper that returns null on
malformed encoding, so a stray `%` is a 400 rather than a URIError escaping to
the socket boundary as a 500.

A fault that escapes a handler is answered by the same JSON shape with the
detail left in the journal. `Bun.serve` renders its own error page, stack trace
included, whenever `NODE_ENV` is not `production`, and the unit sets no such
variable, so the server states `development: false` rather than depending on an
environment an operator could change.

## One atomic replacement

`lib/atomic-write.ts` is how a managed file is replaced: written to an
unpredictable name in the target's own directory with `O_EXCL`, chmodded, given
its ownership, then renamed. The rename is last, so the target is either the old
file or the new one, and a failure at any step removes the temporary file and
leaves the target alone.

Ownership is passed explicitly or not at all. Most writes want the installing
process to own the result; the Cloudflare policy and the vhosts it stages must
keep the panel's ownership, and a default for either would be wrong somewhere.
Whether the existing target is one this project is willing to replace stays with
the caller too -- the Cloudflare action refuses a policy file that is not a
root-owned regular file before it writes.

Secrets follow the same path. `writeFileSync`'s mode argument applies only when
it creates the file, so writing a credential over an existing path left that
path's old permissions in place until a later `chmod` caught up, with the
credential already on disk. A file a command is about to write a secret into is
created with `O_EXCL` rather than truncated, so nothing can leave a symlink at
that name first. CloudPanel's MySQL master password is never written at all; see
[Resource Limits](resource-limits.md#mysqls-master-password).

## PHP session upload progress

Any installation disables `session.upload_progress.enabled` through a managed
`99-clp-addons-upload-progress.ini` in every `/etc/php/<ver>/fpm/conf.d`, the
panel's own PHP included -- its FPM scans that version's directory, so one
drop-in reaches the panel and the root File Manager pool, whether it runs on
CloudPanel's 8.1 or a version [System Tweaks](system-tweaks.md#the-panels-own-php)
moved it to. Session upload progress is a
confirmed consumer of CVE-2026-109619 and CVE-2026-115560
(GHSA-658j-r8rw-q6mx). Upstream PHP flipped the built-in default to `Off` in
8.2.36, 8.3.37, 8.4.28, 8.5.13 and 8.6.0, and PHP's advisory recommends leaving
it off even after patching. `clp-addons` still writes the drop-in on every
installed PHP-FPM so end-of-life 7.x/8.0/8.1, unpatched 8.2--8.5 builds, and
any `php.ini` that explicitly enables it stay protected. This is not a fix: it
addresses the upload-progress path, does nothing for the OOM corruption
in CVE-2026-109618, and the real remedy is patched PHP packages -- a backported
build for the end-of-life 8.1, or moving the panel off it; System Tweaks'
[automatic updates](system-tweaks.md#automatic-updates) install CloudPanel's PHP
builds as they ship. The drop-in is written on install,
update and repair, stays when addons are disabled, the last one included, and
is removed by `clp-addons self-uninstall`. [System Tweaks](system-tweaks.md#php-upload-progress-mitigation)
shows each FPM's effective value -- checking installed `php<ver>-fpm` package
versions via `dpkg-query` to know PHP's built-in default, failing safe to `On`
when unknown -- and is the only opt-out, which counts only while
it is enabled. Each changed FPM is config-
tested and reloaded, the panel FPM with it. Config-test and reload failures
propagate to the caller. Rollback attempts every written file independently;
when all files are restored, it reloads every service whose reload was attempted,
including the failing service. Recovery failures are reported alongside the
original error. `memory_limit` is left to PHP
Resources and the operator; the project does not set the advisory's incomplete
`memory_limit=-1` workaround.

## Files and secrets

Addon metadata and job records are root-owned. Local snapshots, deletion
archives, recovery archives, and job results containing generated credentials
are mode `0600` below non-public directories; the snapshot of an Instatic
update is a directory, mode `0700`. Instatic credentials used by a
Stager clone travel to the action over stdin and are removed from the job after
source authentication.

## MainWP authority

Enrollment deliberately gives one administrator-chosen Dashboard administrative
control of each connected site: a compromised Dashboard can run PHP as every
connected site's user. With automation on that is every site on the server,
including one a site owner had connected to another Dashboard, and the guard
stops site administrators undoing it; the page asks before turning it on. A child receives only its own Security ID and the
Dashboard's public key. Child and Dashboard code run as their own site users
through the shared WP-CLI runner, and root only validates their marked replies.
A child's administrator login reaches the Dashboard only if it matches
WordPress's strict login characters. The Security ID travels on stdin, never in
arguments, and stays in root-only state only until the connection is verified or
cleaned up. Adapter failures are fixed codes, so no adapter reply text reaches
logs or the page; a failed plugin download keeps WP-CLI's bounded summary, as
Varnish's does. Readiness and registration verify certificates, and the record keeps
verifying. Firewalls, Cloudflare-only rules, basic auth and maintenance pages are
never bypassed. Every MainWP route is administrator-only behind CSRF; Connect and
cleanup need explicit confirmation. Repair only queues a runtime-bounded policy
pass; site code and enrollment run outside the global operation lock. Each
policy checks the enabled config under its lock, and disable holds
every policy lock while withdrawing it. Revoking MainWP access does not undo
what was done through it or end WordPress sessions it opened.

WP-Cron from the server has root write CloudPanel's `cron_job` table and
`/etc/cron.d/<site user>`, which carry rows panel users make. A row that could
add a crontab line of its own, a domain or path that is not plain, or a file
that is not that site user's crontab stops the change for that site; see
[WordPress Tools](wp-tools.md#wp-cron-from-the-server). The job runs as the site
user, as CloudPanel's own jobs do.
