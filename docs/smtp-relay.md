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
   profile or remove the domain with **Sender** on its row. A site marked
   **Bypassed** has a PHP-FPM pool that sets its own `sendmail_path`; remove it.
4. Press **Test** on a site's row and send to an inbox you control. It runs as
   the site's own user, through PHP's `mail()` for a PHP site and sendmail for
   any other, and shows what the SMTP server did with it within about eight
   seconds: delivered, deferred or refused with the server's reason, or still
   queued. Full logs are in `journalctl -u postfix@-`, or in `/var/log/mail.log`
   where rsyslog is installed.

The provider must accept the addresses a profile's sites send as. The addon does
not create mailboxes, verify domains at the provider, or set DNS records.

## Import from WordPress plugins

**Import from WordPress**, under **Profiles** and in the first-run card, finds
the sites that send through WP Mail SMTP, Easy WP SMTP, FluentSMTP or Post SMTP
and lists the account each one uses. Pick the sites and press **Import**:

- The relay signs in to each account first. A site whose account it cannot
  sign in to keeps its plugin and is listed with the reason.
- Each account and From address becomes a profile, shared by the sites that use
  the same ones, and the site is assigned to it. The plugin's From name is kept
  under **Sender** on the site's row.
- The plugin is turned off, not deleted. Turning it back on in WordPress sends
  the site's mail through the plugin again.

All mail then goes out from the plugin's From address, also where the plugin let
an app choose its own. A plugin on port 465 is moved to 587, which its server
must offer. Only a plugin's main connection is imported, not backup or
per-sender ones.

A plugin that sends through the API of SendGrid, Resend, Postmark or Amazon SES
is imported too: its API key becomes the SMTP login. A Postmark server must
have SMTP turned on and use its default message stream. An Amazon key needs the
`ses:SendRawEmail` permission, which Amazon checks only when mail is sent.

Any other API plugin, such as Mailgun or Brevo, has no SMTP account to import.
Create a profile with the provider's SMTP login, choose it in the site's
**Mail** column, then import the site: that only turns the plugin off. A
WordPress network cannot be imported at all: choose its profile the same way,
then turn the plugin off in WordPress.

Send a **Test** afterwards.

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
extra sending domains (**Sender** on its row). Whenever the address changes, the original moves to
`Reply-To` unless the message already has one or the original is WordPress's
own `wordpress@` address, which is no mailbox. The display name is kept. A
**From name** under **Sender** is used where an app sets none, or WordPress's
own "WordPress".

## Other apps

Node.js, Python and other apps send with `sendmail`, which the addon puts on the
default PATH while any site is relayed, so Nodemailer's `sendmail: true`
transport works as it is. Their From is sent as written, and Nodemailer also
uses it as the envelope sender, which Postfix accepts only on the site's domain,
one of its extra sending domains, or the profile's From.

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
