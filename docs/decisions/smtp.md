# SMTP Relay

## Scope

Postfix, which CloudPanel installs and enabling the addon installs if missing,
is the relay client. A named profile holds one SMTP account and a From template.
Sites are assigned to profiles in bulk, and one profile can be the default for
new sites, as in Resource Limits. A site in no profile is not relayed. Discard is
the built-in `dont-send` profile, which routes its sites' mail to Postfix's
`discard` transport, so it is logged and never delivered; Stager assigns
staging copies to it. Every profile the operator creates has an SMTP server.

1.5 let any profile discard and let `dont-send` be edited into a relay. Reading
the policy folds the first kind into `dont-send`, moves a relay profile holding
the `dont-send` id to an id of its own with its sites, and restores a deleted
`dont-send`; reconcile writes the result back, so `update` and `repair` migrate
the file.

## Postfix enforces

Every local submission passes through `postdrop`, which knows the submitting
Unix login, so a site's identity does not depend on PHP.

- `local_login_sender_maps` lets each CloudPanel site user, of any site type,
  use only its bare login and its own domains as the envelope sender: the site's
  domain, the bare domain of a `www.` site, granted domains, and whatever its
  From template produces. `root`, `postfix` and `clp` keep `*`. Any other login
  falls back to its bare name through a regexp table, so an account the
  reconcile has not seen yet is never refused outright. So does a site the
  addon cannot bind (a domain mail cannot use, a reserved user, a UID shared
  with another site), which the page lists instead of failing for every site.
- `sender_canonical_maps` rewrites a routed site's bare login (`user@$myorigin`,
  as cron and other callers without `-f` produce) to the site's default From.
- `sender_dependent_default_transport_maps` and sender-dependent
  `smtp_sasl_password_maps` pick the profile's relay and credential by envelope
  sender, exact addresses before whole domains. There is no global `relayhost`,
  so senders that are not routed leave as before. TLS to each relay is
  `secure match=nexthop`.
- Loopback SMTP carries no login. CloudPanel's stock Postfix listens on all
  interfaces and relays anything from 127.0.0.0/8, which would let any site
  process send through any profile by naming its domain. While any site is
  routed, `smtpd_relay_restrictions` loses `permit_mynetworks`.
- For the same reason `smtpd_sender_restrictions` refuses, over SMTP, every
  envelope sender that is routed, and every routed login at `$myorigin`: mail for
  a local mailbox can be forwarded on, and would then leave through that sender's
  relay. The logins are a `hash:` table because Postfix finds `login+extension`
  in one, as it does in `sender_canonical_maps`. An operator's own restrictions
  follow ours. The cost is that this server no longer accepts SMTP mail from a
  routed domain for one of its own mailboxes; an app that writes to a local user
  has to use sendmail.

A site whose envelope senders overlap another profile's, counting literal
template addresses and granted domains, is blocked: it is not relayed and its
login keeps only its bare name. Sites in a profile claim first, so a site in
none never displaces one that is. A save is refused if it blocks a site that was
not blocked before, so a block that arose without a save, such as a site created
on a domain another site was granted, does not stop other changes. A new site
joins the default profile only if that would block nothing and the profile's
From template forms a valid address for it. Port 465 is refused:
implicit TLS needs its own transport.

## The From header

Postfix cannot rewrite a From header per submitting user without a milter. PHP's
`sendmail_path` is therefore `clp-addons smtp-submit -t -i`, set by one
`99-clp-addons-smtp.ini` in every PHP version's `fpm/conf.d` and `cli/conf.d`,
except an `fpm/conf.d` whose `php-fpm` binary is gone.
That covers web requests, cron and WP-CLI, and survives CloudPanel rewriting a
pool when a site changes PHP version. A site cannot change it: `sendmail_path` is
`PHP_INI_SYSTEM`, and CloudPanel's PHP settings reach PHP as nginx `PHP_VALUE`,
which php-fpm applies in user mode. A pool's own
`php_admin_value[sendmail_path]` still wins: the page marks such a site
Bypassed, and the test refuses it.

The wrapper reads `/etc/clp-addons/smtp/<uid>.json`, root-owned and readable
only by that site's group. It keeps the requested From when the template uses it
and its domain is the site's own or granted, otherwise applies the template. It
keeps the display name, or uses the site's From name where there is none or it is
WordPress's default "WordPress". It moves the requested address to `Reply-To`
whenever the address changes and the message has none, except `wordpress@` the
site's domain, WordPress's default for a mailbox nobody has, and replaces
`-f` with the result. A
site in no profile, or a blocked one, has a rule with no From: the wrapper
leaves its message alone and only drops an `-f` outside its domains, which
Postfix would refuse, so the mail still goes out under its login. When it cannot
apply a rule (no rule file, an untrusted one, unknown flags, or a message it
cannot parse), it passes the message to `/usr/sbin/sendmail` with the original
arguments, and Postfix still enforces the envelope. The panel's own PHP-FPM
reads its version's conf.d and passes through this way. Laravel and Symfony
sendmail transports run `sendmail -bs` themselves and never reach the wrapper.

Instatic sites send through Instatic's SMTP connector, which a bridge hands
to sendmail as the site's login with the same From rule (see
[Instatic CMS](instatic.md#email)).

Other apps run sendmail themselves, often by name, as Nodemailer does. The
default PATH leaves out `/usr/sbin`, so while any site is routed,
`/usr/local/bin/sendmail` links to `/usr/sbin/sendmail`, unless something else
is already there.

## State and changes

Credentials live in `/var/lib/clp-addons/smtp/config.json` (0600). The manager
receives relay host, port and username, never the password. A blank password
keeps the saved one only while the host and username stay the same. Before changing
Postfix, the action records the operator's value of every key it manages and
restores them once no site is routed or the addon is disabled. Its maps go ahead
of the operator's existing `smtpd_sender_restrictions`, `smtp_sasl_password_maps`, `smtp_tls_policy_maps`,
`sender_dependent_default_transport_maps` and `sender_canonical_maps`; an
operator `transport_maps` is refused, because it overrides sender routing.

DNS's root action reads the same file, through `smtpRelayAccounts`, for each
relay profile's name, host and username, so a Mailcow relay mailbox entered
here can fill DNS's Mailcow settings (see [DNS](dns.md#mailcow)). Nothing flows
back: SMTP Relay never reads DNS's settings, since it needs the mailbox password
DNS does not have.

A save applies the new policy and only then writes it: `postfix check`, a
Postfix reload, then `php-fpm -t` for every changed PHP version before any of
them reloads. If any step fails, the previous policy is applied again, and a
step that fails there does not stop the rest. Disabling withdraws everything and
keeps the policy; enabling applies it again.

## Import from WordPress plugins

`find-plugins` lists the sites whose WP Mail SMTP, Easy WP SMTP, FluentSMTP or
Post SMTP is active; `import-plugins` moves the named ones to a profile. WordPress
starts only where one of the plugin folders is on disk, eight sites at a time.

The settings are read by our own PHP through WP-CLI as the site's user, with
plugins skipped, so no plugin code runs. The formats it knows:

| Plugin | Option | Password |
|---|---|---|
| WP Mail SMTP | `wp_mail_smtp` | libsodium secretbox, key in `wp_mail_smtp_mail_key` or `WPMS_CRYPTO_KEY` |
| Easy WP SMTP 2 | `easy_wp_smtp` | the same, with its own names |
| FluentSMTP | `fluentmail-settings`, the default connection | AES-256-CTR, key and salt from `LOGGED_IN_*` or `FLUENTMAIL_ENCRYPT_*` |
| Post SMTP | `postman_options` | base64 |

Constants in `wp-config.php` win where the plugin lets them. The reply is the
site's word and is held to that: a host or address is checked like one typed
into the form, the password stays in root's process, and a site is put in an
existing profile only when it knows that profile's password. A From on another
site's routed domain fails the same check as any save.

An import signs in to each account over STARTTLS as Postfix will, without
sending anything, then saves one policy for all sites, then turns each plugin
off and reads it back, holding the SMTP lock from the save on so that no other
change can take the new route away in between. An addon disabled while accounts
are signed in to stays withdrawn: the import then stops. So a site always has a
way to send, and what stops one site leaves it as it was and does not stop the
others. If WordPress keeps the plugin on, the site keeps sending through it, and
importing again only turns it off. That is also what importing does to a site
that is already in a relay profile, which is how a plugin with any other API
mailer is retired.

The relay sends over SMTP only: the providers offer it beside their API, and
Postfix already queues, retries and logs. Where an API key is an SMTP login the
import makes it one: SendGrid (`apikey` and the key), Resend (`resend` and the
key), Postmark (the server token as both) and Amazon SES (the access key, and a
password derived from the secret key for its region). A Postmark stream other
than `outbound` needs a header Postfix does not add, so it is refused, as are
temporary Amazon keys and regions outside `amazonaws.com`. Amazon accepts the
login of a key that may not send, so its row says to send a test. The list
shows only the provider's hostname for a key, since Postmark's username is the
key; the profile then shows it as it does one typed in, and DNS is not offered
an account whose username is its password.

Left alone, with the reason shown: a site on Discard or a staging copy Postfix
refuses, since a copy of a live site holds the live account; a plugin set not to send; two active plugins; a
WordPress network, whose settings can differ per blog; and a site that is
Blocked or Bypassed. The From becomes the plugin's one address, as `{site}` where
that is the site's domain, because a template cannot say "this address unless
the app chose another".

## The page

Until a profile has an SMTP server, a checklist shows the three steps to a
relayed site; on a server with no sites and no default yet, the checklist is
the whole page and holds the New sites choice, so Discard needs no relay. Otherwise `.section-shell` splits the
page into Sites (the default tab) and Profiles, and `#smtp-profiles` opens
Profiles. In Sites, from six sites, a search and filters for Not handled,
Discarded, Blocked and site type sit above the list, and the headings sort.
Import from WordPress is offered once there is a PHP site.
Each site's Mail choice reads as what happens to its mail: Relay through a
profile, Don't handle, or Discard (never delivered). Profiles lists the
profiles that have an SMTP server, with where new sites' mail goes in its
header. A `dont-send` default is called out above the tabs, since new sites'
mail would be discarded. A site's extra sending domains
show under its name, and its row opens the test and the Sender dialog, which holds those domains
and the From name. Why a
site is Blocked or Bypassed stands in amber under its Mail choice, and sorting
by Mail puts those first. From says in words what the app decides, as in Any
name at example.com, and is empty for a site that is Not handled, Discarded,
Blocked or Bypassed; the template itself shows under Profiles. Test is
offered only for a site whose mail reaches a relay.

The test sends with a unique Message-ID, then reads the mail log
(`journalctl SYSLOG_FACILITY=2`) for up to eight seconds: the queue ID that
`cleanup` logged for that Message-ID, then the first `status=` for it. It
reports sent, deferred or bounced with the server's reason, or still queued.

## New sites

SMTP's `sync-sites` runs from the shared new-site watcher
(see [Platform integration](platform.md#new-sites)), after DNS, or after
fifteen seconds if DNS is still waiting. It does nothing
unless CloudPanel's sites have changed since the last run; then it binds new
site users, puts new sites in the default profile and drops deleted sites.
Repair runs the full reconcile, which also undoes drift, every 15 minutes.

Stager assigns each staging clone to `dont-send` through `assign` as soon as
its site exists, which marks the site known, so the new-site pass leaves it
there. While this addon is off, Postfix refuses the clones' logins instead (see
[Stager](stager.md#mail)). Every verb therefore first counts the clones Postfix
refuses as in `dont-send`, and a saved policy lifts the refusal of those it
routes or an administrator moved. Disabling hands the clones in
`dont-send` back to that refusal, and takes them out of the saved profile, before
it withdraws the policy.

## Limits

The From rewrite covers PHP `mail()` and Instatic's bridge only; a site that calls sendmail directly
can put another domain in its From, and Postfix holds only its envelope. The
provider is the boundary for From, so sites that do not trust each other need
separate profiles rather than one account allowed to send as all of them. The
test runs the site's PHP CLI `mail()`, or sendmail for other sites; a relay that
answers slower than the wait is reported as still queued.
