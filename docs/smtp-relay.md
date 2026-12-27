# SMTP Relay

SMTP Relay sends your sites' mail through SMTP accounts you choose, using the
Postfix that CloudPanel already installs. WordPress and other PHP apps need no
plugin: their `mail()` goes through the relay as it is.

## Set up

1. Enable **SMTP Relay** in Addons. Postfix must be 3.6 or newer with Cyrus SASL
   client support; the installer adds the SASL modules if they are missing.
2. Create a **profile** for each SMTP account: hostname, a STARTTLS port (587 or
   2525), username, password, and the From its sites send with.
3. In each site's **Mail** column, one at a time or in bulk, choose **Relay
   through** a profile; **Don't handle**, which leaves the site's mail to this
   server's own Postfix; or **Discard (never delivered)**, which logs mail and
   never delivers it, and which Stager puts new staging copies in. Under **Profiles**,
   choose where new sites' mail goes. A site marked **Blocked** could send as a
   domain another site sends through a different profile; put both in one
   profile or remove the domain with **Domains** on its row. A site marked
   **Bypassed** has a PHP-FPM pool that sets its own `sendmail_path`; remove it.
4. Press **Test** on a site's row and send to an inbox you control. It runs as
   the site's own user, through PHP's `mail()` for a PHP site and sendmail for
   any other, and shows what the SMTP server did with it within about eight
   seconds: delivered, deferred or refused with the server's reason, or still
   queued. Full logs are in `journalctl -u postfix@-`, or in `/var/log/mail.log`
   where rsyslog is installed.

The provider must accept the addresses a profile's sites send as. The addon does
not create mailboxes, verify domains at the provider, or set DNS records.

## The From address

| From template | WordPress asks for `wordpress@example.com` | A form asks for `jane@gmail.com` |
|---|---|---|
| `noreply@{site}` | `noreply@example.com` | `noreply@example.com` |
| `{from.local}@{site}` | `wordpress@example.com` | `noreply@example.com` |
| `alerts@agency.com` | `alerts@agency.com` | `alerts@agency.com` |

`{site}` is the site's domain. A leading `www.` is removed only when the bare
domain contains a dot and is not another CloudPanel site. For example, `www.example.com` uses
`example.com` unless `example.com` is a separate site, in which case it keeps
`www.example.com`. `{from.local}` and
`{from.domain}` keep the app's From only on the site's own domain or one of its
extra sending domains (**Domains** on its row). Whenever the address changes, the
original moves to `Reply-To`, unless the message already has one or the original
is WordPress's own `wordpress@` address, which is no mailbox.

The display name is kept. Where an app sets none, or WordPress's own
"WordPress", the site's **From name** is used, typed under From on its row. Enter
saves it and goes to the next site.

## Other apps

Node.js, Python and other apps send with `sendmail`, which the addon puts on the
default PATH while any site is relayed, so Nodemailer's `sendmail: true`
transport works as it is. Their From is sent as written, name included, and
Nodemailer also uses it as the envelope sender, which Postfix accepts only on the
site's domain, one of its extra sending domains, or the profile's From.

## Limits

- Postfix lets each site send only as its own domains and its extra sending
  domains, so a site can only use its own profile. The From header is rewritten
  only for PHP `mail()`: code that calls sendmail directly can still put another
  domain in From. A shared account allowed to send as many domains, such as one
  Mailcow mailbox permitted to send as all of them, then lets any of its sites
  send signed mail as every one of those domains. Give sites that do not trust
  each other separate profiles.
- While any site is in a profile, Discard included (as every Stager clone
  is), Postfix stops relaying unauthenticated SMTP from `localhost:25`. Point apps that used it at sendmail or PHP `mail()`.
- Mail sent over SMTP from a routed site's domain to a mailbox on this server is
  refused. An app that writes to a local mailbox has to use sendmail.
- A profile System Tweaks sends its
  [account emails](system-tweaks.md#account-emails) through cannot be deleted
  until you choose another one there, and disabling SMTP Relay asks for your 2FA
  code or a passkey.
- Apps with their own SMTP settings keep connecting to their provider directly.
- The DNS addon can fill its Mailcow settings from a profile here, so a Mailcow
  relay mailbox is typed once, in SMTP Relay.
- Enabling the addon puts staging copies whose mail Stager holds in **Discard**.
  That counts as a site in a profile, so `localhost:25` stops relaying for the
  whole server at once. Disabling the addon keeps the mail of staging copies in
  Discard held.
- New sites are picked up seconds after CloudPanel creates them. Disabling the
  addon restores Postfix's previous settings and removes its PHP setting; the
  profiles are kept, and enabling it again applies them.
