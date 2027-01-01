# Releases and updates

## Where a change is proven

`dev` is the integration branch and `main` is what gets tagged. A pull request
targets `dev`; once it lands, the checks run and that commit of `dev` is
installed on the staging CloudPanel box, and a release's pull request into
`main` is installed again as it would merge, so a change is observed on a real
panel before it reaches a release. A pull request into `dev` is not deployed:
several are often open at once, and the one box should hold `dev` rather than
whichever of them pushed last. That holds for one stacked on the release's pull
request too: GitHub matches it to the workflow's `main` filter, so the gate job
checks its own base. A push to `dev` of a commit already on `main` is
not deployed either: that is `dev` reset to a merged release, which its pull
request already installed. A change only to the clp.7he.dev Worker, its page
or docs is not deployed, since it does not change the binary. Trying one first is
`bun run deploy:stg` from its branch. There is one box, so it holds whatever
deployed last; a pull request from a fork is skipped, because it cannot be
given credentials that authenticate as root on a live machine. Some of this project's behaviour has nowhere else to be
seen -- CloudPanel's own templates, a site's generated vhost, an addon injected
into a panel page -- and a unit test cannot stand in for it.

The deploy workflow calls `tools/deploy-stg.ts`, the same script a workstation
runs, rather than reproducing the upload-swap-restart-repair sequence in YAML.
Replacing the binary is a rename, so the services keep serving the old inode
until they are restarted; the restart is part of the install. The binary the box
was running is hard-linked aside just before the rename, so a restart or repair
that fails puts it back, including on a box deploying for the first time.
It reads the box from `STG_HOST` and its credentials from `STG_SSH_KEY` and
`STG_SSH_KNOWN_HOSTS`; the host key is pinned rather than learned on connection,
because the deploy authenticates as root and then runs a command sequence.
Staging is IPv6-only and hosted runners have no IPv6, so the workflow reaches
it through the box's Cloudflare Tunnel with `cloudflared access ssh`. A
Cloudflare Access application on the tunnel's SSH hostname admits only the
service token in `STG_ACCESS_CLIENT_ID` and `STG_ACCESS_CLIENT_SECRET`, so
nothing else reaches the box's sshd through the tunnel.

## Code scanning

CodeQL runs from `.github/workflows/codeql.yml` rather than GitHub's default
setup, because only an advanced setup can leave out paths. It scans the
workflows and the JavaScript/TypeScript with the default query suite, skipping
`tests/`: tests build HTML and match hostnames with plain substring checks on
purpose, and those lines read as security alerts. The workflow and default
setup cannot both upload, so default setup stays off.

## Toolchain

Development, CI, staging, and release use the Bun version pinned by
`packageManager` in `package.json`, Bun `1.5.0`, with `bun-types` at the same
version through `overrides`. Cloudflare's Workers Builds installs that same
Bun for the clp.7he.dev Worker. The workflows install Bun with
`.github/actions/install-bun` instead of `setup-bun`: it downloads
`@oven/bun-linux-x64` or `@oven/bun-linux-aarch64`, whichever matches the
runner, at the pinned version from npm, where a version cannot be republished,
checks the tarball against the sha512 the action records for that package, and
fails if `packageManager` names a different version. Installs use the frozen
`bun.lock`.

`tools/build.ts` compiles `cli/index.ts` ahead of time (`aot: true`) into one
trimmed binary for the host. Trim removes ICU/Intl (`"intl"`), the dev-only
`/bun:info` handler (`"bun-info"`), and the other unused runtime features in
`TRIM_OPTIONS`; `Bun.serve` runs with `development: false`, server code uses
`lib/compare.ts` and `lib/timezone.ts` instead of `localeCompare` and
`Intl.DateTimeFormat`, and `lib/semver.ts`, `lib/glob.ts`, `lib/cookies.ts`,
`node:crypto` and `addons/firewall/resolve.ts` stand in for `Bun.semver`,
`Bun.Glob`, `Bun.CookieMap`, `Bun.CryptoHasher` and `node:dns`. The binary omits
function source text and disables `.env` and `bunfig.toml` autoloading.

What a program names decides what of the runtime is compiled in. One use of
`process.stdin`, `process.stdout` or `process.stderr`, `node:fs/promises`,
`node:child_process`, or `node:fs` as a whole object adds Node's streams, tty
and readline, about 1 MiB, so output goes through `lib/stdio.ts` and commands
run through `lib/command.ts`. `bun:ffi` (`flock`, `SO_PEERCRED`), Bun's bundled
root certificates, SQLite and `HTMLRewriter` stay, whatever their size.

`tools/dependency-plugins.ts` changes npm packages for the build only, and
stops it when a package no longer has the text it replaces:

- `tuf-js` and `@sigstore/tuf` download through synchronous `node:fs` calls
  instead of streams, on the same temporary file, with the same length limit
  and hash checks. `util.isDeepStrictEqual` becomes `Bun.deepEquals`, and
  `debug`, which blocks trimming, a stub.
- `matchesTargetSegment` replaces `minimatch` for the paths in TUF
  delegations. It throws on braces, extglobs, negation and POSIX classes:
  calling such a pattern unmatched would hand the target to a less trusted role.
- Sigstore's generated messages lose the methods that write JSON and the
  messages for a verifier's options. Nothing here uses either.
- `tldts`'s public suffix trie and Sigstore's starting root and trusted keys
  are embedded compressed, without npm's registry keys, which nothing here asks
  for.

`tools/dependency-probe.ts` reports what those packages answer to a signed TUF
repository, real and forged attestations and a set of hostnames. The report from
the published packages and from a compiled binary must be equal: the test suite
compares a plain build, the smoke check a trimmed one.

Identifiers are minified, so a stack trace names positions only. The build
writes the source map to `dist-maps/`, never `dist/`, whose every file is
checksummed as a release asset. The tag workflow keeps it for 90 days as the
`source-map-x64` and `source-map-arm64` artifacts. For a trace's
`compiled.js:LINE:COLUMN`, `new SourceMap(map).findEntry(LINE - 1, COLUMN - 1)`
from `node:module` gives the file, line and function.

CI and releases run typecheck, tests, build and `bun run smoke:binary`
(`tools/smoke-binary.ts`) on both x64 and arm64 Linux runners (`ubuntu-24.04`
and `ubuntu-24.04-arm`). The smoke check asserts that `bun:ffi.dlopen` is the
only trim blocker, checks that no repo file uses a removed feature (including
`intl`), checks that the `.gz` unpacks to the binary, and reads the source map's
module list to refuse a binary that has Node's tty, readline, streams,
`fs/promises` or `glob`, or `minimatch`. Trimmed probes under `de_DE.UTF-8` and
`tr_TR.UTF-8` exercise `bun:ffi`, intl-free timezone and sorting helpers,
`Bun.serve` without `bun-info`, fetching by hostname without c-ares, DNS over
UDP and TCP, writes larger than a pipe, pre-gzipped `$bunfs` assets, every
embedded text and the changed packages. The binary itself runs from a directory
with hostile `.env` and `bunfig.toml` files under `de_DE.UTF-8`.
`tools/deploy-stg.ts` refuses to install a build whose architecture is not the
box's. Script a page runs is shipped as its own `.client.js` text rather than
read back from a server function.

`bun run sizes` (`tools/sizes.ts`) then holds each size to its own limit: the
binary and its download per architecture, the embedded texts, the heaviest
CloudPanel page's additions and an addon page. The limits sit just above the
current sizes, so growth is a decision: going over one means raising it in the
same pull request.

`bun run typecheck` runs `bun check --project tsconfig.tools.json`, covering
the CLI, shared libraries, addons, manager, tools, and tests with the existing
strict compiler options. Bun supplies the checker and standard library types;
`@types/bun` supplies its API declarations, so a separate `typescript`
dependency is unnecessary.

`bun run test` uses
`bun test --isolate --max-concurrency=1 --parallel --timeout=20000 --timings=tests/timings.json`.
Each test file gets a fresh global object and module registry, containing its
`mock.module` overrides and cleaning up its timers and I/O. Tests stay
sequential within a file because some fixtures share mutable state, and because
the code under test spawns commands and waits on SQLite locks synchronously, so
overlapping tests in one process would not save time. Files share nothing on
disk or network beyond their own temporary directories, so they run in one
worker process per CPU core. A fixed, larger count would waste a large machine
or overload a small one when several suites run there at once; more workers
than cores starve the timing-sensitive tests past their timeouts when suites
overlap. Several tests need most of a second of CPU, so when four suites share
two cores they pass Bun's default 5-second limit; the 20-second limit lets an
overloaded run finish slowly instead of failing. Tests that check their own
deadlines set them explicitly. `tests/timings.json` holds measured per-file
durations so the slowest files start first; refresh it with
`bun run test --update-timings` after adding a slow file. Bun discovers the
suite and accepts file filters through `bun run test ./tests/test-update.test.ts`;
a failure returns a nonzero exit code to CI.

## Verified artifacts

The tag workflow builds a Linux binary for each architecture,
`clp-addons-linux-x64` and `clp-addons-linux-arm64`, and publishes both with the
installer, SHA-256 sums, and GitHub build provenance. Each build job checksums
what it built; the release job checks each build against its own sums, refuses
the release if the two builds differ on `install.sh` or `cloudpanel.json`, and
merges them into one `SHA256SUMS` that the attestation covers with every file.
The installer and the binary each pick the asset for the architecture they run
on; releases from before arm64 builds have no arm64 asset, so an arm64 box
cannot install them. Updates verify the checksum and repository-bound
attestation before replacing the binary.
`--skip-attestation` is an explicit operator override.

`tools/build.ts` also packs each binary as `clp-addons-linux-<arch>.gz`, less
than half its size. `SHA256SUMS`, the attestation and the offline key's signature
cover both files. `install.sh` and `update` download the `.gz` when the release
has one and the plain binary otherwise. An update verifies the `.gz` before
unpacking it, then checks the result against the plain binary's `SHA256SUMS`
line; the manifest and the rollback copy record the plain binary. The plain
binary stays in every release for good: installed versions from before the `.gz`
ask only for that name.

The binary checks provenance itself with Sigstore's `@sigstore/verify`, the
checks `gh attestation verify --repo --signer-workflow` makes: a SLSA
provenance statement naming the artifact by its file name and SHA-256, signed in Sigstore's public
log by a GitHub Actions certificate for this repository's `release.yml` on the
release's own tag, with this repository as its source. An attestation of an
older tag does not vouch for the same bytes republished under a newer one. Sigstore's trusted keys come through its TUF
repository, `tuf-repo-cdn.sigstore.dev`, and are cached in
`/usr/local/libexec/clp-addons/sigstore`, where only root can write. They are
not frozen into the binary: a rotated key would then refuse the very update
that carries the new one. An update removes the GitHub CLI earlier releases
kept in `/usr/local/libexec/clp-addons/gh`.

Updates have a second trust root for when GitHub is gone. The maintainer's
Ed25519 key, kept offline and used only through an SSH agent, signs
`SHA256SUMS` as an OpenSSH SSHSIG in the namespace `clp-addons-release`; the
signature is the release asset `SHA256SUMS.sig`. The binary embeds the trusted
public keys in `lib/release-keys.ts`, a list so a key can be rotated. The
update tries GitHub's attestation first. It falls back to the signature only
when there is no attestation asset, no attestation names these bytes, or
Sigstore's keys cannot be loaded. An attestation that names the bytes and fails
to verify is fatal, not a reason to try the signature: it means the release
carries a forged or damaged bundle, which an operator should see. The signature
would not weaken the check, since either root alone is enough by design.

The signed message is `clp-addons-release <tag>\n` followed by the exact bytes
of `SHA256SUMS` (`lib/release-signature.ts`, used by the client and
`tools/sign-release.ts`), so a signed release cannot be replayed under a newer
tag. After the signature verifies, every downloaded file must match its
`SHA256SUMS` line by name and digest. The binary parses the SSHSIG itself and
verifies it with `node:crypto`; it accepts version 1, that namespace, sha256 or
sha512, and only an embedded key.

The requested tag must equal the release's `tag_name`, and a pre-release is
decided from the tag string, so unauthenticated JSON cannot swap in another
signed release or pass off a pre-release as stable.

Signatures do not expire. Every release the key signed stays installable on
boxes that trust the key, though an update without `--version` never goes below
the installed version, and removing a key protects only boxes updated past it.
There is no signed "latest" pointer, so a hostile mirror can withhold newer
releases. That is accepted, since `clp-addons update` asks GitHub first.

The key can push code to every box, which is why it stays offline and is
never exported. GitHub provenance remains the normal path. The release workflow
does not sign; the maintainer signs afterwards and uploads the signature
(`docs/release-without-github.md`). `--skip-attestation` skips both roots.

## Supported CloudPanel versions

A release states the CloudPanel versions it supports as `CLOUDPANEL_RANGE` in
`lib/cloudpanel-version.ts`: `min`, the oldest it was checked against, and
`max`, the newest. Both are upstream versions (`2.5.4`, without the Debian
revision), compared numerically. `max` rises when a release is checked on a
newer CloudPanel.

`min` is a floor: a new install of a release, and an update to it, are refused on
an older CloudPanel before anything is replaced. That lets a release drop a
protection the CloudPanel it needs has built in, without a server on an older one
going without it. The refusal says to run `clp-update`, and names the last release
for the installed CloudPanel when the range's `previous` has one newer than what is
installed: `previous` lists, for each CloudPanel left behind, the last release that
runs on it and that release's own `min`. Putting the installed release back is not
refused.

- `update` reads the range of the release it is about to install.
- Releases 1.4.0 to 2.5.1 do not refuse, so the new binary they hand over to checks
  its own `min` before it changes anything, and they roll back. Earlier ones cannot
  roll back, so nothing stops an update from them.
- `install`, which `install.sh` runs, checks before the binary puts itself in
  place, so the script needs no check of its own.

Above `max`, installs and updates only warn, since the template and vhost checks
already keep the addons off any page that changed
([After a CloudPanel upgrade](platform.md#after-a-cloudpanel-upgrade)).
`status` shows the installed CloudPanel against the range.

`tools/build.ts` writes the same range to `dist/cloudpanel.json`, which the tag
workflow publishes beside the binaries, lists in `SHA256SUMS` and attests with it.
`install` reads the range from the binary itself; `update` reads the asset, so it
can judge the release it is about to install rather than the one running.
The asset's checksum and provenance are checked with the binary's before it is read.
A malformed range only warns, and a release from before the asset has none to check. A
CloudPanel version dpkg cannot give, or one the range cannot compare, gets its
own warning naming why: dpkg has not finished installing it, does not list it,
or did not answer.

## Installer

`install.sh` checks the host, downloads the binary for its architecture from
GitHub's `/releases/latest/download` or the `--version` tag, gzipped when
`SHA256SUMS` lists that copy, checks it against `SHA256SUMS`, and runs its
`install --local=DIR` with the addons from `--addons`, if any. It makes no GitHub
API call. The binary makes every other check, such as the addon names and
CloudPanel's version, before it puts itself in place, so a refusal or a download
that does not run leaves the server as it was. With no addons it installs the
manager and its CloudPanel hooks with every addon off, the state disabling the
last addon leaves, and the operator enables addons on the Addons page or in the
`clp-addons` menu. It never asks, so it needs no terminal.

It ends with the pages of the addons it was given, or, given none, with the
Addons page and the optional guides under `/addons/setup` (left out while root
has Setup off). It recommends no addon.

An older release cannot read all that a newer one saved, so `install` refuses to
replace a newer one. Releases up to 2.5.1 do not, so with `--version` the script
stops when another version is installed and names `clp-addons update --version`,
which checks what can go back and keeps the replaced binary for a rollback. Without
`--version` the script does not compare, so while the latest release is 2.5.1 or
older it replaces a newer pre-release.

`install` takes the installed release from the artifact manifest, not from the
binary's `--version`: the 2.5.0 `install.sh`, which an operator may have saved, puts
the new binary in place before running it. The manifest outlives an uninstall, so
when the binary is gone or does not run, the server counts as new.

The script's body is one `{ }` block, so a `curl | bash` download cut short runs
nothing.

The installer does not check provenance. Under `curl | bash`, `install.sh`
comes from `https://clp.7he.dev/install.sh`, a copy built from `main`, so anyone
able to substitute the binary or the Worker could substitute the script and its
check with it. The checksum catches
a damaged download; provenance protects every update, which the installed
binary verifies. An operator who verifies the release's own `install.sh`,
which is attested with the binary, before running it gets the same assurance for
the first install. `install` takes no `--version`; changing version is `update`.

## Release fallback

Installs and updates download from GitHub first, so GitHub's download counts
stay whole. When GitHub cannot answer, they use the clp.7he.dev Worker's copy
at `https://clp.7he.dev/releases/<tag>/<file>` (`RELEASE_FALLBACK` in
`lib/paths.ts`): when it is unreachable, as from an IPv6-only server since
GitHub has no IPv6, or answers `403`, `429` or `5xx`. An update also gives up on a
GitHub whose API has not answered, or whose download has not begun, after fifteen seconds. A `404` is an answer and
is not retried.

- `install.sh` falls back when the checksum or binary download cannot be
  answered or does not match; a `404` stops it. For `latest` it reads the tag from `/releases/latest`.
- `resolveRelease` in `cli/release.ts` falls back when GitHub's API cannot
  answer. It takes the tag from `/releases/latest` (with
  `?channel=prerelease` when pre-releases are allowed) or `--version`, and asks
  the Worker for every file a release can have. One the Worker lacks answers
  `404`, so a release signed with the offline key and never on GitHub can still
  install, and so can one from before the `.gz` or the CloudPanel range.
- A download from a GitHub release URL that cannot be answered is fetched again
  from the Worker, and so is every later file of that update without asking
  GitHub first. It is said once, as a step and not a warning, since it is normal
  on an IPv6-only server.
- The daily check asks `/releases/latest` when both `/check` and GitHub's API
  fail.

Checksums and provenance, or the offline key's signature, are checked exactly
as for GitHub: both are bound to the tag, not to where the bytes came from. The Worker can withhold a release from an update, but cannot change one it
accepts. A first install that falls back trusts the Worker's checksums as it
trusts GitHub's.

## Default selection

No addon is enabled by default, and `update` never adds one.

A new install, one with no artifact manifest at all and no addon enabled,
does lock System Tweaks ([root locks](security.md#root-locks)), before it
enables any addon, so the panel can switch its protections on but never off,
and System Tweaks enabled later starts from its defaults. The installer says so
only when it enables System Tweaks; otherwise the confirmation before enabling
it does. Re-running the installer on an installed box,
and `update`, never add a lock: that box's switches may be off on purpose.
A manifest that is there but cannot be read still marks an installed box.
`update` prints a one-line hint to run `clp-addons lock system-tweaks` while
System Tweaks is enabled and unlocked.

## Uninstall

The commands that act on one addon are only `enable` and `disable`. Removing
the installation is `self-uninstall`, named so that it cannot be mistaken for
removing one addon. It refuses while any addon is enabled, so every addon's own
withdrawal has already run through disable. It deletes no data and leaves every
site serving: neither disable nor `self-uninstall` stops an Instatic site.
After `self-uninstall` nothing starts one that is still in Docker again when it
crashes or the server reboots ([Restarts](instatic.md#restarts)), and it names those
sites. The daily recovery archives stop with Instatic's backup cron.
`/var/lib/clp-addons` stays, since it has the Instatic sites' settings and the data
of those created before 1.1.3. `/opt/clp-addons/instatic`, which they run from,
stays too.

## Daily update check

Each server asks once per UTC day. `clp-addons repair --quiet`, which
`clp-addons-reconcile.timer` runs as root every fifteen minutes, calls
`runDailyCheck` in `lib/update-check.ts`; so does `install`. An update starts that
repair as it ends, which asks at once because the saved answer is for another
version; the update does not wait for it, as the notice is gone once the
installed version is the saved one. The answer goes to `/var/lib/clp-addons/update-check.json`,
root-owned `0644`, which the manager (user `clp-addons`) reads through the state
directory's group and the menu and the [account
emails](system-tweaks.md#new-versions) read as root. None touches the network, so
a page view never waits on it and each server makes one counted request a day.
A check that reached nothing keeps the last answer, records `failedAt` and the
version that asked, and the next try for that version waits an hour, whatever
the saved day or version. Development builds never ask.

For the default repository the check is
`POST https://clp.7he.dev/check` with `User-Agent: clp-addons/<version>` and:

```json
{ "version": "2.2.0", "channel": "stable", "arch": "x64" }
```

`channel` is `prerelease` for a box on a pre-release, which then follows
pre-releases. The Worker answers `200`:

```json
{ "latest": "2.2.0", "update": true, "urgent": false, "usage": "none" }
```

`latest` is the release this server should be on, which the Worker may hold back
or stage behind the newest one; `update` says whether to move to it; `urgent`
marks a release between the two as urgent; `usage` is `saved`, `refused` or
`none` for the opt-in part below. The box shows an update only when `update` is
true and `latest` is newer than what runs. Any other status or shape, or no
answer within five seconds, falls back to GitHub's releases API as before
(`/releases/latest`, or the list of 100 for a pre-release), and then to the
Worker's `/releases/latest` ([Release fallback](#release-fallback)). A custom
`repo` asks GitHub only. The Worker only decides whether to update: `clp-addons
update` still resolves, downloads and verifies the release from GitHub, so a
held-back release is still installed by an explicit `clp-addons update`.

## Opt-in addon usage sharing

Nothing beyond the check is sent until root says yes, on the Setup page or in
the first pop-up (Share usage or Don't share) or with `clp-addons share-usage
on`. Saying yes writes a random 128-bit install ID to
`/var/lib/clp-addons/manager/usage-sharing.json` (root-owned `0600`), and the
daily check then also carries:

```json
"usage": {
  "id": "3f9c1e7a2b6d4058a1c9e0f7b2d4a6c8",
  "cloudpanel": "2.5.4",
  "addons": ["dns", "firewall"],
  "activity": { "dns": { "assign": 2 }, "firewall": { "set": 1 } }
}
```

`activity` counts the addon actions the root gateway (`cli/auth-action.ts`) ran
for the panel since the last send, kept in `usage-activity.json` beside the
state file. The gateway counts after it has answered, under a two-second lock,
and drops the count on any error, so counting cannot slow or fail an action.
Only the names `countedActions()` in `lib/usage-actions.ts` lists are counted:
each catalog addon's web verbs except streams and job polling (`job`, `jobs`).
The same list is what the Worker accepts, so no domain, path, user name or error
text can be counted or sent. A count stops at 10,000 between sends. When the
Worker answers `usage: "saved"`, what was sent is subtracted, keeping what ran
meanwhile; any other answer keeps the counts for the next day.

Saying no, from either place, deletes the ID and the counts on this server, so
the daily check stops carrying `usage`; saying yes again makes a new ID. What
was already sent stays with the Worker: a random ID with no personal data,
pruned after 90 days. Nothing asks the Worker to delete it, and the Worker has
no route that would tell anyone whether an ID exists. `clp-addons share-usage
status` prints both parts with this server's values.

## Update behavior

Updates are manual. The manager shows an available release and starts the same
verified update path as `clp-addons update` only after an administrator selects
**Install update**. The work runs in a transient systemd job because replacing
the binary restarts the manager.

The native CloudPanel header asks the manager for update state; it does not
depend on the updater process's compile-time version. That process can reconcile
Twig after replacing the binary, so the version-independent header reads
`GET /addons/api/update` and rechecks restored or refocused pages. The running
manager is the source of truth. It also sends the notice's CSS and markup, only
when an update waits, so other pages do not carry them. The template and the
manager can be of different versions for a moment: without that part of the
answer the header shows no notice, and an older header ignores it.

The files of a release and Sigstore's keys download side by side, and
`fetchRelease` returns nothing before every checksum and the provenance hold, so
only verified bytes reach the disk.

The output is for an administrator: one line per stage, and a count instead of a
line per template block. `--verbose`, or `clp-addons repair` afterwards, names each
block. Warnings and errors are always whole. The page shows a job's warnings and
error after its output is gone, so the installed copy leaves its own in a file
the outgoing process names (`CLP_ADDONS_UPDATE_REPORT`); a release from before
that file only says that its setup failed.

The installed binary and helper checksums are recorded in a root-owned
manifest. An update to the version already installed whose checksums all still
match says so and changes nothing; re-applying the panel side is `repair`'s job.
If a checksum differs, the release is downloaded, verified and installed again.

The binary being replaced is hard-linked aside under `/usr/local/libexec` with
its manifest. The outgoing process outlives the one it hands off to, so it is
what restores both, restarts the services and names the version the box is left
running when the replacement fails part-way, the handoff exits non-zero, or the
manager unit does not come back. The new binary exits non-zero unless the manager
answers on its socket within 30 seconds: systemd calls it active before its first
line has run. The kept-aside binary is checked for being a
root-owned, non-group-writable executable at the moment it is restored rather
than trusted for having been written there. Its manifest's checksum is compared
and a disagreement is reported, not refused: the manifest is rewritten only by
the release install path, so a binary installed by `tools/deploy-stg.ts` or by
hand legitimately disagrees with the manifest left beside it, and refusing would
leave the box on the binary that just failed. Both files need root to write, so
the comparison catches drift rather than tampering: whoever could rewrite the
checksum could rewrite the binary, and authenticity is established upstream,
when the release is downloaded and verified. A box with no usable earlier copy
is told so rather than left looking rolled back.

This rolls the two artifacts back and nothing else. Config files, units,
templates and Nginx fragments the update had already written are the new
version's and stay, so the failure message asks for a `repair`, which is what
converges them.

After replacement, the outgoing process performs no provisioning. It re-runs
the same update command through the installed binary with an internal flag that
bounds the handoff. That process generates configuration, units and panel
integrations from its own definitions, then restarts services last, in one
`systemctl` call. It does not
ask GitHub for the release again when the installed files already match the
version it was handed: the outgoing process resolved and verified it, and a
rate limit or a network blip there would roll the whole update back. Re-entering
the stable update command also preserves explicit downgrades to releases from
before the handoff existed. A downgrade from 2.1 to an earlier release waits
until Resource Limits is disabled: those releases know neither its config nor
the MySQL, Redis and OOM drop-ins it leaves, so nothing could change or remove
them. A downgrade below 2.2 likewise waits until DNS, Firewall and Redirects are
disabled: earlier releases cannot read DNS's saved policy and do not know the
other two, whose rules and redirects would stay with nothing managing them.
A downgrade below 2.6, its pre-releases not included, is refused while an Instatic
site runs without Docker, is on its way there, or has a unit left of a failed
rollback, which Start removes, also with Instatic disabled: those releases would
start a container beside the site's own server, on the same data. Records that
cannot be read refuse it too, and while a site is being changed the refusal says
to wait. This is checked before the download and again before the binary is
replaced. From then until the update is over, rolled back or not, it holds a lock
that every action that changes a site shares, and such an action does nothing once
its own binary has been replaced. Putting the previous release back after a failed
update asks none of this. That can be 2.5, which does not know the lock, so such
an action first waits while any update runs, before it takes the site's own lock:
a job for at most five minutes, Start, Stop, Restart and Recreate for 20 seconds,
which leaves most of the time the panel gives them. What only queues a job does
not wait.
Updating again reads everything back. Merely moving the restart would not be sufficient:
the old process could still write old Twig or unit definitions after installing
a new release. The manager job records `Restarting the Addons services`
immediately before it hands over to the new binary. The browser treats the
expected SSE disconnect as a reconnecting state, waits for `/addons/health` to
recover (a Stager, Instatic or Git job page waits for its addon's own
`/health`, the only addon pages that follow a job this way), and then resumes from the on-disk job record. That probe is behind the
session gate like every other route, so the browser waits for the manager's own
JSON reply rather than for any 200 -- the login page a lapsed session is sent to
is also one. The job log therefore remains available across the restart instead
of making the update appear to stop at binary verification.

Published releases are immutable in the workflow. A failed draft can be
recreated, but an existing published tag is rejected.

A tag whose version carries a semver pre-release identifier -- anything after a
hyphen, such as `v1.2.0-rc.1` -- publishes as a GitHub pre-release. GitHub
treats the newest release that is not one as "latest", and that is the release
`install.sh` installs unless given `--version`, so a tag that says it is not
finished must not become what a new install receives.

On a box running a release, the update notice and a plain `clp-addons update`
never look past "latest", so it gets a pre-release only when asked:
`clp-addons update --allow-prerelease` installs the newest published release,
pre-releases included, and adding `--version` names one. A box running a pre-release
follows them without being asked: the notice, the panel's Update and a plain
`clp-addons update` all take the newest published release. A nightly or rc build
therefore moves to the next one, and to the release once that is the newest,
which puts the box back on releases. No setting records the choice; the
installed version is the channel. The newest is picked from the latest 100
releases GitHub lists, and without `--version` an update never moves to an
older version than the one installed. That is how a release candidate is
tried on a real box before anyone else gets it. The release is then tagged on
the candidate's commit, so what was tried is what ships, and versions compare
with semver's pre-release order, so a box on `2.0.0-rc.1` is offered `2.0.0`.

## clp.7he.dev Worker

`wrangler.jsonc` deploys one Worker on the custom domain `clp.7he.dev`, with
`workers.dev` and preview URLs off. Workers Builds runs `bun run site` and
deploys from `main`, so the paths below describe what `main` ships, not `dev`.
`worker/index.ts` imports nothing from the addons, because wrangler bundles it;
`worker/main.ts`, the entry, adds `dist/usage-allowlist.json`, which `bun run
site` writes from the catalog and `countedActions()` in `lib/usage-actions.ts`.
Cloudflare's Workers Logs keep the Worker's console output and an invocation
log of each request; the Worker itself stores no IP address.

| Path | Answer |
| --- | --- |
| `/install.sh` | The repository's `install.sh`, a static asset. |
| `/releases/latest` | The newest stable tag as text, such as `v2.2.0`; with `?channel=prerelease` the newest of any. |
| `/releases/<tag>/<file>` | That release asset, from R2 or GitHub, for servers that cannot reach GitHub. |
| `/check` | `POST`: the daily update check, with or without opt-in usage. |
| `/stats` | The usage dashboard and the release policy form, behind Cloudflare Access. |
| `/stats/policy` | `POST`: saves the release policy from that form. |
| anything else | The landing page `tools/site.ts` writes to `dist/site` from the addon catalog, `CLOUDPANEL_RANGE` and `REPO`. |

There is no `/usage` or `/releases.json` route: opt-in usage rides on `/check`,
and a server that cannot reach GitHub reads `/releases/latest`. The client
described above still uses both until the daily check (#349) reaches `main`;
there the landing page answers them, and the update check falls back to GitHub.

`bun run site` copies `install.sh` into `dist/site`, so the Worker serves it
from the edge as a static asset: cached, with no Worker code run and no Worker
request counted. It is `main`'s copy, which can differ from the newest
release's; either installs GitHub's latest release by default. Whoever
controls the Cloudflare account can change what `curl | bash` runs, as whoever
controls the repository can. `README.md` and the landing page show this URL.

**Release files.** Installs and updates download from GitHub first, so GitHub's
download counts stay whole, and use the Worker only when GitHub cannot answer:
unreachable (GitHub has no IPv6, so an IPv6-only server never reaches it), rate
limited, or failing. `/releases/latest` answers from the release list `/check`
reads, with the same drafts and, for stable, every hyphenated tag left out.
`/releases/<tag>/<file>` accepts only a tag matching `v1.2.3` or `v1.2.3-rc.4`
that is a published, non-draft release, and only the asset names a release
publishes (`SHA256SUMS`, `SHA256SUMS.sig`, `attestations.jsonl`,
`cloudpanel.json`, `install.sh` and the two binaries, plain and gzipped);
anything else is a `404` without a request to GitHub, so the route is no open
proxy. The list holds the newest 100 releases, so when it is full, a well-formed
tag older than all of them is asked of GitHub by name, and the answer kept for
an hour. A release the cron has marked complete is served from R2, with no
request to GitHub. Any other release is fetched from this repository's release
once and kept in the data center's cache for a year, since a tag's files never
change; a GitHub `404` passes through and other failures are a `502`, neither
cached. A cached file is served only after the same release-list check, so once
GitHub stops listing a release (yanked, or back to draft), its cached files are
a `404` within the list's five minutes; with no list at all, the cache still
serves. The check costs a cache read of the list, and a GitHub request only when
that list, or a tag lookup, is stale. Each file is stored in the cache and then
read back, so a binary streams into the cache rather than through the Worker's
memory. Checksums, and for updates provenance, are checked exactly as for
GitHub, so the Worker can withhold a release from an update but cannot change
one it accepts.

**Why R2.** The Cache API is not storage: it is per data center, can evict at
any time and fills only when a server asks, so a GitHub outage breaks every
install or update that lands on a cold or evicted colo. A cron every 15 minutes
(`*/15 * * * *`) therefore keeps, in the R2 bucket bound as `RELEASES`
(objects `<tag>/<file>`) and in D1, what the Worker needs to run without GitHub:

- `release_list` holds the last release list GitHub answered with. `/check` and
  `/releases/latest` read it when GitHub and the colo's cached list cannot
  answer. Only the cron writes it, `mirrored` and R2; requests change none of
  them (an opt-in `/check` writes only `reporters` and `reports`).
- Every asset of the keep set is copied into R2: the latest stable release, the
  latest pre-release when newer than it, and the stable before the latest, for
  rollback. Each body streams from GitHub into an R2 `put` that carries its
  `SHA256SUMS` hash, so R2 refuses a mismatched file and never stores it. A file
  counts as stored only when its length equals GitHub's `Content-Length`, the
  asset size and the stored size. An object already in R2 is reused at the
  asset's size and, for a file `SHA256SUMS` lists, only when R2 recorded that
  same SHA-256 at its put; otherwise it is copied again. `SHA256SUMS`, `SHA256SUMS.sig` and
  `attestations.jsonl` cannot be listed in `SHA256SUMS`, so they are checked by
  length only. Clients still check `SHA256SUMS` and the attestation themselves.
- `mirrored` lists releases with `SHA256SUMS`, every file it names and the
  three unlisted assets stored. A release whose `SHA256SUMS` leaves out any
  other asset is never recorded. Only a recorded release is served from R2, so
  a half-copied one never is, and a release without `SHA256SUMS` never is.
- The account is on Workers Paid (1000 subrequests, 30 s CPU), so one run
  copies the whole keep set, capped at 40 files. A run has a 10-minute deadline,
  shared by its GitHub requests, and starts no copy in its last minute.
- A run first takes a D1 lease (`mirror_lease`) in one upsert that succeeds only
  when the lease has expired; it expires two minutes after the deadline, and an
  overlapping run skips. Writes do not rely on it: the list is replaced only if
  it is still the one read, and a `mirrored` row is added or pruned only while
  the saved list is still the one the run wrote.

GitHub going away (a repository deleted, an account suspended) must not erase
this. A run does nothing when it cannot take the lease, read the saved list
from D1, or get a `200` with at least one usable release; only a D1 with no
saved list starts from nothing. A new list is accepted, replacing the saved one
and allowing pruning, only if it holds every release of the keep set computed
from the saved list. The one exception is a yank: a list lacking only the saved
newest stable, or only the saved newest pre-release while GitHub answers `404`
for that tag, is accepted, and the keep set moves back. The same D1
transaction that saves the list removes the release from `mirrored`, so it is
never served from R2 again, and records it in `withdrawn`; each run deletes the
R2 files of every `withdrawn` release outside the keep set and then its row, so
an R2 failure is retried by the next run. Once every keep-set release is complete, the run
removes every other stored release, `mirrored` row first, including superseded
pre-releases and keys under no release tag.

**Deciding.** `/check` reads GitHub's latest 100 releases, fresh for five
minutes and kept in the colo's cache for a day so a GitHub outage serves the
last list, then the one saved in D1. A `200` with no usable release counts as
no answer and is not cached. With no list at all it answers `502` and the
server falls back to GitHub. An optional `GITHUB_TOKEN` secret lifts GitHub's rate limit and is sent
only to GitHub. A `stable` server is offered the newest non-draft release, a
`prerelease` one the newest non-draft tag. The release policy holds a version
back from everyone, offers it to a percentage of servers by the day's hash (so
a different share each day), or marks it urgent for servers below it. The
Worker only decides; servers download and verify as above.

**Release policy.** One `release_policy` row in D1 holds it as JSON
(`{ "hold": ["2.3.0"], "stage": { "2.3.0": 25 }, "urgent": ["2.2.1"] }`), with
the email that saved it and when. All three fields are optional (an empty `{}`
is valid and defaults missing fields to empty values), and unknown top-level
keys are rejected. `/check` keeps it in the colo's cache for a minute, and a
save clears it in the colo that took it, so every colo applies a change within
a minute; with D1 failing, no row, or a row that fails validation, it applies no
policy and caches nothing but the missing row. It is edited on `/stats`,
not in a variable, because Workers Builds' `wrangler deploy` drops variables
set in the dashboard. If `/stats` cannot load the saved row, it withholds the
edit form so a save cannot overwrite unseen settings. The form posts to
`/stats/policy`, which needs the same verified Access token as `/stats` with an
`email` claim, recorded as `updated_by`, and an `Origin` of
`https://clp.7he.dev`, so a page elsewhere cannot post it with a maintainer's
Access cookie. The form must name only its own fields plus `expected_updated_at` (empty when
creating the first row, or the loaded `updated_at` timestamp when updating):
versions are `x.y.z`, staged shares whole percentages from 0 to 100, at most 50
versions, and a version must set something or be removed; anything else is a
`400` and nothing is saved. If the row changed after `/stats` loaded, the write
matches zero rows and returns `409` with the current policy rendered for review.
Only that `POST` writes the policy; `/stats` itself only reads. A release whose
GitHub title has the word "urgent" (such as `v2.2.1 urgent`) is urgent too, so
marking one needs only GitHub, and the policy on `/stats` still works while
GitHub is down; to unmark an urgent release, edit its GitHub title and remove
it from the D1 policy on `/stats` if it is listed there too. The Worker sees a
title change with its next copy of the release list, within about 15 minutes.
When `/check` reports `urgent: true`, the panel's header notice, `/addons/update`,
and the CLI menu highlight it as an urgent update; installation stays manual.

**Refusing.** The body is capped at 8 KiB, counted in bytes while read. The
version must be a published, non-draft release, found as for release files,
and `channel` `stable` or
`prerelease`, and `arch` `x64` or `arm64`; anything else is a `400` and is not
counted. In `usage`, addon and action names off the allowlist are dropped rather
than refused, since a pre-release cut from `dev` can know names `main` does not
yet, and each count is clamped to 10,000. A malformed `usage` is answered
`"refused"` and the check itself still counted.

**Counting.** Each check writes one Analytics Engine point: index the day's
hash, blobs version, channel, arch and `opt-in` or `basic`. `GET /install.sh`
also runs through the Worker (`run_worker_first`) before serving the static
asset and, in `waitUntil` for HTTP 200 responses only, writes a point with
`blob4 = "install-script"` and the day's hash and sends a best-effort
`redirect: "manual"` ping to GitHub's `releases/latest/download/install.sh` (at
most once per daily hash per isolate, following only a `releases/download/`
redirect on this repository, with no token and discarding bodies) so GitHub's
download counter tracks visits too; server queries filter on
`blob4 IN ('basic', 'opt-in')` so script visits never inflate server counts.
The hash is HMAC-SHA-256 of `CF-Connecting-IP`, IPv6 cut to its /64, under a
random 32-byte key made by the first check of each UTC day and stored in KV as
`hmac:<day>` with a two-day expiry. Nothing derives it from a fixed secret, so
once the key expires a hash cannot be linked to an address or to another day's.
Two colos making the first key of a day at once can each count a server once
more that day. The address itself is never stored, and the dashboard counts
distinct hashes per day, which is the one-report-per-server-per-day rule.

**Opt-in rows.** D1 (`worker/migrations`) keeps one `reports` row per install
ID per day, upserted with counts summed: version, channel, arch, CloudPanel
version, addons, activity, and Cloudflare's country, ASN and AS organisation.
No hash or address is in it. `reporters` maps each day's hash to the one
install ID allowed to report from it that day, so made-up IDs from one address
count once; the cron empties past days, so an ID sits beside a hash for that
day only. The ID is random and the rows hold no personal data. `/check` reads
the ID's row for the day only to add the new counts to it; no route looks up or
deletes rows by ID, so none tells whether an ID exists: `/check` answers the
same for a known ID as for a new one.

**Roll-up and dashboard.** A cron at 00:20 UTC writes the last seven finished
days into `daily` (distinct servers overall and per version, channel,
architecture and tier, plus `/install.sh` total and unique daily visits from
Analytics Engine's SQL API; opt-in servers, addons
enabled, addons active, countries and networks from `reports`), then deletes
`reports` rows older than 90 days. `daily` outlives both Analytics Engine's
90-day retention and those rows. `/stats` shows servers per day and
`/install.sh` visits per day (Analytics
Engine for 30 days, `daily` before that), the last finished day's version,
channel and architecture split, opt-in rate, and over 30 days of opt-in rows:
each addon's enabled share, the share of servers using it with its median
actions, countries and networks, then the release policy form. It answers only with a `Cf-Access-Jwt-Assertion`
it verifies against the team's keys, the `ACCESS_AUD` audience and expiry, so a
route left outside Access still shows nothing. The SQL API needs the
`CF_ACCOUNT_ID` and `CF_ANALYTICS_TOKEN` secrets, a token with Account
Analytics: Read only.

**Deploying.** Workers Builds runs `bun run site`, then `bun run deploy:worker`:
`wrangler deploy` with the `wrangler` pinned in `package.json`, then `wrangler d1
migrations apply DB --remote`. The bindings carry no IDs. The first deploy
creates the KV namespace (`cloudpanel-addons-site-secrets`), the D1 database
(`clp-addons-usage`) and the R2 bucket, and the migration that follows creates
the tables. Later deploys find the bindings on the deployed Worker and reuse them, and D1 is also
found by `database_name`. The release copies start with the first 15-minute
run after the deploy. Workers Builds writes no IDs back to the repository,
and none are needed. Until the first migration has run, `/check` answers with
`usage: "refused"` and `/stats` shows the D1 error.

The account settings `wrangler.jsonc` cannot declare (the Analytics token,
secrets, the Access application, the `/check` rate limit, R2 and Workers
Builds) are set once by hand, as [Set up the clp.7he.dev Worker](../worker-setup.md)
lists.

The old `7he.dev/cloudpanel-addons` page redirects here from 7he.dev's own
`_redirects` (7heMech/7he.dev#38).
