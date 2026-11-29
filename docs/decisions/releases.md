# Releases and updates

## Where a change is proven

`dev` is the integration branch and `main` is what gets tagged. A pull request
targets `dev`; once it lands, the checks run and that commit of `dev` is
installed on the staging CloudPanel box, and a release's pull request into
`main` is installed again as it would merge, so a change is observed on a real
panel before it reaches a release. A pull request into `dev` is not deployed:
several are often open at once, and the one box should hold `dev` rather than
whichever of them pushed last. A push to `dev` of a commit already on `main` is
not deployed either: that is `dev` reset to a merged release, which its pull
request already installed. Trying one first is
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
`packageManager` in `package.json`. The pin is a dated Bun canary,
`1.4.5-canary.20261119.1`: no Bun release has the compile options below yet,
and the pin moves to Bun 1.5.0 when it ships.
Until then `bun-types` comes from the same canary through `overrides`. GitHub
keeps only the newest canary, under a tag that moves, so the workflows install
Bun with `.github/actions/install-bun` instead of `setup-bun`: it downloads
`@oven/bun-linux-x64` or `@oven/bun-linux-aarch64`, whichever matches the
runner, at the pinned version from npm, where a version cannot be republished,
checks the tarball against the sha512 the action records for that package, and
fails if `packageManager` names a different version. Installs use the frozen
`bun.lock`.

Builds compile minified ESM from `tools/build.ts`, ahead of time to machine code
(`aot`), dropping the Bun and Node.js APIs the code never calls (`trim`), and
embedding no function source (`functionSource: false`). The gateway starts a
fresh `clp-addons action` process for every request, and the compiled binary
starts in under half the time of a bytecode build at about half its size. An
`aot` build only targets the platform it runs on, so `tools/build.ts` builds for
the host, and CI and releases build, typecheck and test on an x64 and an arm64
Linux runner (`ubuntu-24.04` and `ubuntu-24.04-arm`). `tools/deploy-stg.ts`
refuses to install a build whose architecture is not the box's. With no function
source, `fn.toString()` returns `[native code]`; script a page runs is shipped
as its own `.client.js` text rather than read back from a server function.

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
Ed25519 key, held in Bitwarden and used only through its SSH agent, signs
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

The key can push code to every box, which is why it stays in Bitwarden and is
never exported. GitHub provenance remains the normal path. The release workflow
does not sign; the maintainer signs afterwards and uploads the signature
(`docs/release-without-github.md`). `--skip-attestation` skips both roots.

## Supported CloudPanel versions

A release states the CloudPanel versions it supports as `CLOUDPANEL_RANGE` in
`lib/cloudpanel-version.ts`: `min`, the oldest it was checked against, and
`max`, the newest. Both are upstream versions (`2.5.4`, without the Debian
revision), compared numerically. `max` rises when a release is checked on a
newer CloudPanel.

The range informs and never refuses. `status` shows the installed CloudPanel
against it, and `install` and `update` warn outside it, below `min` with a
suggestion to update CloudPanel with `clp-update`, and go on. Refusing would
keep System Tweaks' fixes and every other change off the boxes that are behind
or ahead, and the template and vhost checks already keep the addons off any
page that changed
([After a CloudPanel upgrade](platform.md#after-a-cloudpanel-upgrade)).

`tools/build.ts` writes the same range to `dist/cloudpanel.json`, which the tag
workflow publishes beside the binaries, lists in `SHA256SUMS` and attests with it.
`install` reads the range from the binary itself; `update` reads the asset
before downloading the binary, so it can warn about the release it is about to
install rather than the one running. The asset is checksummed when it is read
and its provenance is checked with the binary's before anything is installed.
A malformed range and a release from before the asset skip the warning. A
CloudPanel version dpkg cannot give, or one the range cannot compare, gets its
own warning naming why: dpkg has not finished installing it, does not list it,
or did not answer.

Turning `min` into a floor that `update` enforces, for a release that truly
cannot run on an older CloudPanel, is a separate change made with that release.

## Installer

`install.sh` checks the host, downloads the binary for its architecture from
GitHub's `/releases/latest/download` or the `--version` tag, checks it against
`SHA256SUMS`, and installs it. It makes no GitHub API call. It then runs
`clp-addons install --local=DIR` with the addons from `--addons`, if any. With
none it installs the manager and its CloudPanel hooks with every addon off,
the state disabling the last addon leaves, and the operator enables addons on
the Addons page or in the `clp-addons` menu. It never asks, so it needs no
terminal. The addon names and what each addon needs, such as Docker, live only
in the binary.

The installer does not check provenance. Under `curl | bash`, `install.sh`
comes from the same release as the binary, so anyone able to substitute the
binary could substitute the script and its check with it. The checksum catches
a damaged download; provenance protects every update, which the installed
binary verifies. An operator who verifies `install.sh` itself, which is
attested with the binary, before running it gets the same assurance for the
first install. `install` takes no `--version`; changing version is `update`.

## Release fallback

Installs and updates download from GitHub first, so GitHub's download counts
stay whole. When GitHub cannot answer, they use the clp.7he.dev Worker's copy
at `https://clp.7he.dev/releases/<tag>/<file>` (`RELEASE_FALLBACK` in
`lib/paths.ts`): when it is unreachable, as from an IPv6-only server since
GitHub has no IPv6, or answers `403`, `429` or `5xx`. A `404` is an answer and
is not retried.

- `install.sh` falls back when the checksum or binary download cannot be
  answered or does not match; a `404` stops it. For `latest` it reads the tag from `/releases/latest`.
- `resolveRelease` in `cli/release.ts` falls back when GitHub's API cannot
  answer. It takes the tag from `/releases/latest` (with
  `?channel=prerelease` when pre-releases are allowed) or `--version`, and
  takes the release's files from what its `SHA256SUMS` lists, plus
  `attestations.jsonl` and `SHA256SUMS.sig` where the Worker has them, so a
  release signed with the offline key and never on GitHub can still install.
- Each download from a GitHub release URL that cannot be answered is fetched
  again from the Worker.
- The daily check asks `/releases/latest` when both `/check` and GitHub's API
  fail.

Checksums and provenance, or the offline key's signature, are checked exactly
as for GitHub: both are bound to the tag, not to where the bytes came from. The Worker can withhold a release from an update, but cannot change one it
accepts. A first install that falls back trusts the Worker's checksums as it
trusts GitHub's.

## Default selection

No addon is enabled by default; the installer recommends System Tweaks, which
holds the security fixes. `update` never adds an addon.

A new install, one with no artifact manifest at all and no addon enabled,
does lock System Tweaks ([root locks](security.md#root-locks)), before it
enables any addon, so the panel can switch its protections on but never off,
and System Tweaks enabled later starts from its defaults. Re-running the installer on an installed box,
and `update`, never add a lock: that box's switches may be off on purpose.
A manifest that is there but cannot be read still marks an installed box.
`update` prints a one-line hint to run `clp-addons lock system-tweaks` while
System Tweaks is enabled and unlocked.

## Uninstall

The commands that act on one addon are only `enable` and `disable`. Removing
the installation is `self-uninstall`, named so that it cannot be mistaken for
removing one addon. It refuses while any addon is enabled, so every addon's own
withdrawal has already run through disable. It deletes no data and leaves every
site serving: Instatic containers run under Docker's own restart policy behind
CloudPanel reverse-proxy sites, and neither disable nor `self-uninstall` stops
them. Their daily recovery archive stops with Instatic's backup cron.
`/var/lib/clp-addons` stays, since sites created before 1.1.3 keep their data
there.

## Daily update check

Each server asks once per UTC day. `clp-addons repair --quiet`, which
`clp-addons-reconcile.timer` runs as root every fifteen minutes, calls
`runDailyCheck` in `lib/update-check.ts`; so do `install` and the updated
binary's half of `update`, which ask at once because the saved answer is for
another version. The answer goes to `/var/lib/clp-addons/update-check.json`,
root-owned `0644`, which the manager (user `clp-addons`) reads through the state
directory's group and the menu reads as root. Neither touches the network, so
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

Nothing beyond the check is sent until root says yes, on the Setup page (the box
is unticked) or with `clp-addons share-usage on`. Saying yes writes a random
128-bit install ID to `/var/lib/clp-addons/manager/usage-sharing.json`
(root-owned `0600`), and the daily check then also carries:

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
manager is the source of truth.

The installed binary and helper checksums are recorded in a root-owned
manifest. An update to the version already installed whose checksums all still
match says so and changes nothing; re-applying the panel side is `repair`'s job.
If a checksum differs, the release is downloaded, verified and installed again.

The binary being replaced is hard-linked aside under `/usr/local/libexec` with
its manifest. The outgoing process outlives the one it hands off to, so it is
what restores both, restarts the services and names the version the box is left
running when the replacement fails part-way, the handoff exits non-zero, or the
manager unit does not come back. The kept-aside binary is checked for being a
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
integrations from its own definitions, then restarts services last. It does not
ask GitHub for the release again when the installed files already match the
version it was handed: the outgoing process resolved and verified it, and a
rate limit or a network blip there would roll the whole update back. Re-entering
the stable update command also preserves explicit downgrades to releases from
before the handoff existed. A downgrade from 2.1 to an earlier release waits
until Resource Limits is disabled: those releases know neither its config nor
the MySQL, Redis and OOM drop-ins it leaves, so nothing could change or remove
them. Merely moving the restart would not be sufficient:
the old process could still write old Twig or unit definitions after installing
a new release. The manager job records `restarting background services`
immediately before the manager service is restarted. The browser treats the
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
treats the newest release that is not one as "latest", and that is the URL the
documented `curl | bash` bootstrap fetches `install.sh` from, so a tag that says
it is not finished must not become what a new install receives.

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
