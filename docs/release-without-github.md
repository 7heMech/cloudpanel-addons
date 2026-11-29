# Releasing without GitHub

Boxes accept a release signed with the maintainer's offline key as well as one
with GitHub's attestation. See [Releases](decisions/releases.md#verified-artifacts).

The embedded key is `clp-addons-release`, fingerprint
`SHA256:6/Si3hiY0mGz3JNyH3D9jdSybnRNDAwh/FQ+8yZYMTU` (ED25519); check it against
Bitwarden.

## Sign

1. Build each architecture's binary and write the sums:
   `VERSION=vX.Y.Z bun run build`, then in `dist/`,
   `sha256sum -- * > SHA256SUMS`. Or download a GitHub release's assets into
   one directory and first check each with
   `gh attestation verify FILE --repo 7heMech/cloudpanel-addons`. Never sign
   downloaded assets blindly.
2. With the Bitwarden SSH agent running (`SSH_AUTH_SOCK` set):
   `bun tools/sign-release.ts DIR vX.Y.Z`. It hashes every file `SHA256SUMS`
   names and refuses a mismatch, a missing file or a duplicate name, then asks
   you to confirm the tag and entries (`--yes` skips the question). It signs
   with the first key in `lib/release-keys.ts` through the agent and verifies
   the result with the client's own code. `--key=FILE.pub` names another public
   key.
3. Publish `SHA256SUMS.sig` next to `SHA256SUMS`. For a GitHub release:
   `gh release upload vX.Y.Z DIR/SHA256SUMS.sig`.

Where the files are served from without GitHub is not set up yet.

## Verify by hand

```
{ printf 'clp-addons-release vX.Y.Z\n'; cat SHA256SUMS; } |
  ssh-keygen -Y check-novalidate -n clp-addons-release -s SHA256SUMS.sig
```

## Rotate

Add the new public key to `lib/release-keys.ts` and release. Remove the old key
in a later release, once boxes have updated.
