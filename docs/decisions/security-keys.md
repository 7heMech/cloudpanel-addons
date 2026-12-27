# Security Keys

## Shape

A "Use a passkey" button beside Log In on CloudPanel's login form, and a
Security Keys card under Two-Factor Authentication on Account → Security, where
every panel user adds, lists and removes their own keys. Administrators see
everyone's keys on Addons → Security Keys, can remove any of them, and set the
panel-wide settings below. Nobody else can change those.

The page puts the keys first and the two settings, set once, in one card
below. The roles are a pick-any list, not three settings, so each is a tile
that turns on and off, outlined while on, with no checkbox showing; it counts
its accounts' keys, or the keys it refuses while it is off. Synced passkeys are
one switch. Until anyone has a key, a checklist takes the list's place: open
the panel on its hostname (ticked by the browser), add your own key under
Account → Security, sign in with it. That is the only place the page explains
setup.

The list groups keys under the user they belong to, with the role only while
the CloudPanel account is still the one the keys were made for. Every key that
cannot sign in says why: an account that no longer signs in, a role that is
off, or a synced passkey while those are refused. Settings warns when every
role is off and counts the synced passkeys it refuses, since both leave keys on
file that silently do nothing. Search and a filter for keys unused in 90 days,
synced passkeys, and keys that cannot sign in hide rows in the browser; every
key is already on the page. A key works only at the address it was added on, so
that address shows only when it differs from the one the panel is open on: once
above the table when every key shares it, otherwise on each key it is true of.
Only synced passkeys are labelled; a key without a label stays on its device.

A user's own card leaves out the key type, except to mark a synced passkey the
panel no longer accepts, the one case where the type changes what a key can do.
It names the address of a key added on another one, the same way as the list.
Adding, listing and removing a key all answer with the same view of the account:
its keys, whether it may add one, and whether synced passkeys are accepted.

It is passwordless sign-in, not a second factor. The password and CloudPanel's
own TOTP still work exactly as before; a key is another way in. Requiring a key
on top of the password would need a gate in front of every panel request, which
this does not add.

## Settings

Two, in root-owned `settings.json`, changed only through the administrator's
page and checked by root on every registration and sign-in:

- Which CloudPanel roles may use keys: administrators, site managers and users,
  all on by default. An account whose role is off cannot add a key or sign in
  with one; its keys are kept, it can still remove them, and its password works.
- Whether synced passkeys are accepted, on by default. A synced passkey is one
  whose authenticator reports it backup-eligible (Bitwarden, iCloud Keychain,
  Google Password Manager). Off, such keys are refused at registration and
  sign-in, and the account card asks the browser for a hardware key first.

The account card asks root what the account may do with every list, so it
follows a change without the page being told.

## Sign-in

The login page asks the manager for a challenge, the browser asks the key, and
the manager hands the answer to the root action. Root checks the signature,
writes CloudPanel's own one-time token to `var/.token_<64 hex>` as the panel's
user, and the login page fetches `/autologin?token=…`. CloudPanel's
`AutoLoginAuthenticator` reads the file, deletes it and starts the session; the
addon never builds a session itself. The page then replaces itself with where
that request landed, so the spent token is never a page address that a reload,
or Chrome's "Desktop site" toggle, would send again. The token lasts 60 seconds. Expired tokens
of that shape are removed on the next sign-in. Each sign-in's user, key and
time are recorded first in `sign-ins.json`, root's alone, the newest 20 per
user for 30 days, so the gateway can tell a session a key opened from one that
skipped CloudPanel's code: [Terminal](terminal.md#root) lets only the former
open a root shell.

Every key must verify its user (PIN, biometric or device unlock), so a key on
its own is still two factors. Keys are discoverable credentials: the login page
asks for no username, and the key says whose it is. Where the browser can, it
also lists the passkey under the User Name field, beside saved passwords. That
offer renews its challenge before it expires, and when another window has asked
for one since, because they share the cookie that names it; only the window with
focus does, so it never spoils a sign-in under way in another. A sign-in through a key
does not prompt for CloudPanel's TOTP, because `/autologin` does not run the
listener that asks for it; see [Security](security.md#cloudpanel-authentication).

## Verification

`webauthn.ts` accepts "none" attestation and ES256, EdDSA and RS256 keys; it
decodes the CBOR it needs and nothing else (no indefinite lengths, tags or
floats), and verifies with `node:crypto`. Attestation statements are not read,
so no make of key is preferred or refused.

Each key is stored with the origin it was registered on. Sign-in requires the
same origin in the client data and the SHA-256 of its hostname as the RP ID
hash, so a key added on `panel.example.com:8443` does not work on another
address of the same panel, another port of the same name included. Browsers
refuse WebAuthn on an IP address and on a certificate error, and the action
refuses to store an IP origin, so the panel needs a hostname with a valid
certificate; without one the login form shows no passkey button and the account
card says why. Setup declares `panel-hostname` as a
prerequisite for `passkeys`, warns when the browser is on port 8443 or an IP
address while a custom domain exists, and unlocks enrollment automatically when
the browser is already on a valid HTTPS hostname such as a Cloudflare Tunnel.

A signature counter that goes backwards is refused as a cloned key. Synced
passkeys report 0 every time, which is accepted.

The same check confirms a root terminal and [step-up](security.md#step-up),
each with a challenge of its own and only the keys it trusts.

## State and trust

Keys live in `/var/lib/clp-addons/security-keys/credentials.json`, root-owned
`0600`, keyed by panel user name and pinned to CloudPanel's `user.id`. A name
that is deleted and created again does not inherit the old keys, and a
deactivated account cannot sign in with one. The administrator page marks
both.

Step-up and root terminal grants trust a passkey by its id and public key
together, since the client chooses the id, so a key pair registered under a
freed id does not inherit that trust; that digest is the control that matters.
On top of it, the id of a key removed or revoked, or dropped with a recreated
account's old keys when the new account registers its first, is kept in
`removed.json`, and a registration under it is refused for every account. Keys
removed under 2.1 were not recorded there.

Challenges are root's too, and cost nothing to issue: a challenge is an HMAC,
under a root-only `secret`, written in full and linked into place on first use
so it is never seen empty, of an id carrying its own five-minute expiry, bound
for registration to the account, its `user.id` and its handle. Asking for one
writes nothing, so the pre-session route's cost does not grow with how often it
is asked. A sign-in naming no registered key is refused before the store lock,
so made-up requests never queue with real ones. A challenge is spent under the
store lock only after a key has
answered it, in `spent.json`, which therefore grows with real sign-ins. User
handles for new accounts are derived from the same secret and `user.id`. The
manager never decides what was signed.

Expired sign-in tokens are swept from the panel's `var`, which its user owns,
by opening each candidate without following a link or blocking, and reading it
only when it is a small regular file of that user's.

`login-options` and `sign-in` are answered ahead of the session gate, because
there is no session yet. They tell the page only why a key was refused; any
other failure, such as a file or database error or a deactivated account, is
logged and answered as sign-in being unavailable. CloudPanel records no login
event for a key sign-in, so the action logs every sign-in, added key and
removed key with the user and key name, and every refusal with its reason. The gateway passes an action's
stderr on to its own journal (`journalctl -u clp-addons-auth`), even when the
action answered in JSON. They are matched before the gate only while the addon
is installed, require the panel's own Origin, and carry the challenge id in an
`HttpOnly` `SameSite=Strict` cookie scoped to `/addons/security-keys/login`, so
another site can neither start nor finish a sign-in in the visitor's browser.

`keys`, `register-options`, `register` and `remove` act on the caller's own
account. The manager sends them with the CloudPanel session id, and the gateway
checks that session itself and appends `--panel-user`; see
[Security](security.md#privileged-actions). `users`, `revoke` and
`settings` are administrator verbs behind the usual gate.
