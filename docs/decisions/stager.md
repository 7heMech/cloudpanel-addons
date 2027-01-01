# Stager

## Supported sites

Stager clones CloudPanel PHP and static sites. It also clones reverse proxy
sites when the backend is an Instatic instance managed by this installation.
Node.js, Python, and other reverse proxy backends are excluded.

For PHP sites, Stager copies the document root, exports and imports the site's
CloudPanel database, carries the source Nginx configuration when it can be
validated (turning System Tweaks' root-owned Varnish and log lines back into
CloudPanel placeholders, leaving the source's Cloudflare-only include behind,
and writing CloudPanel's `#{"rootDirectory",...}` template header so copies keep
their source's subdirectory root and Varnish flag, failing the clone before
copying files if the target root cannot match), and writes the new database
credentials into supported application configuration: a `wp-config.php` or
`.env` of the copy; `export` in front
of a `.env` key is kept. Until that is rewritten the copy names the live
database, and the WP-CLI step that follows would rewrite the live site's URLs.
So a source with a database fails the clone, which is then removed, when neither
file is found, when a `wp-config.php` sets `DB_NAME`, `DB_USER` or `DB_PASSWORD`
as anything but one quoted value, or when a `.env` sets `DATABASE_URL` or
`DB_URL` or lacks `DB_DATABASE`, `DB_USERNAME` or `DB_PASSWORD`.

The text of a `wp-config.php` does not settle which database it uses: an
included file, a condition or another way of defining a constant can decide it.
So after rewriting it, `addons/stager/clone-database.ts` has the site's own PHP
version run WordPress's `wp-load.php` as the copy's user, with a stand-in for
`wp-settings.php` that answers with the credentials and ends there. The
stand-in is in place only for that run and answers nothing to a visitor. The
clone fails unless `DB_NAME`, `DB_USER` and `DB_PASSWORD` are then the copy's
own; PHP compares the password itself and answers only yes or no. This is PHP's
command line, so a file that asks for `PHP_SAPI`, or settings only PHP-FPM gets
from a `fastcgi_param` or a `.user.ini`, can still answer a visitor differently.
WP-CLI is asked the same of its open connection before any URL is rewritten,
because a `wp-content/db.php` can choose another database; when WP-CLI cannot
load the copy, the URLs are left as they are and a note says so.

The files are looked for in every directory from the root directory up to the
site's own. WordPress may also lie below the root directory, where its
`index.php` says, and its `wp-config.php` beside it or one level above.
Without a WordPress, a `.env` goes before a leftover `wp-config.php`. A `.env`
above the root directory goes before one inside it, as Laravel reads it. Any
other `wp-config.php` or `.env` that names the live database is rewritten too.
When it cannot be rewritten, a note says so and the clone goes on, because the
application does not read it on its own.

Of a failed check the job tells only the kind of error and its place, because
what PHP says can hold a credential. Laravel's `bootstrap/cache/config.php` is removed from the copy,
because Laravel reads that instead of the `.env` and it holds the live
credentials. A promote leaves it out of the new release for the same reason.

The site's database is the one its `wp-config.php` or `.env` names. When neither
names one, a site's only database is used. A clone or promote is refused when
the named database is not among the site's in CloudPanel, or when there are
several and none is named: the first in the list may belong to something else.

WordPress URLs are rewritten when WP-CLI is available: `https` and `http`, for
the source's domain and its `www` counterpart, unless that name is another
CloudPanel site. A multisite is rewritten by bare hostname instead. A job whose
rewrite replaced nothing says so in its notes. Other applications may retain
absolute source URLs in their database.

For Instatic sites, Stager creates a separate instance, key, owner, and port,
then transfers pages and media through Instatic's export and import APIs. The
operator must publish the clone once to build its runtime assets. Exported
content is limited to what the supplied Instatic account can access.

`clpctl` takes passwords as arguments, which any local account can read in
`/proc` while it runs. The copy's site user is therefore given another password
through `chpasswd` on stdin as soon as its site exists, which is also how
CloudPanel changes one; CloudPanel stores no copy of it, and nobody is shown it.
When that password cannot be replaced the clone fails and CloudPanel is asked to
delete the copy, as after any other failure; the job's error says when it could
not. For an Instatic site the Instatic addon does the same.

The copy's database password stays the one `clpctl db:add` was given, and this
exposure is accepted. CloudPanel keeps its own encrypted copy, which the
phpMyAdmin link on the Databases page signs in with, so changing it in MySQL
alone would break that link, and `clpctl` has no command that changes both. An
account that watches the process list while a clone runs can read it. It opens
only the staging database, which holds a copy of the live site's data. Changing
it on CloudPanel's Databases page and in the copy's configuration ends that.

## Promote

Promote is the return leg of a clone: it puts a staging site back onto the live
site it was cloned from. It is started from a finished clone record, so the two
sites are always the pair that clone produced rather than two hostnames from the
request.

A promote never overwrites the live database. The live database holds what the
site's own visitors created since the clone was taken -- orders, form entries,
comments, accounts -- and nothing in a promote can tell those apart from stale
rows. No host or staging plugin surveyed solves this by merging: they all
overwrite, whole tables at a time at best. So Stager moves files and, for an
Instatic site, content, and refuses the database outright rather than offering a
table selection that is only safe if the operator already knows the answer.

`/addons/stager/` is one page: every clone and promote on the box, with Promote
on each finished clone whose staging and live sites both still exist. The job
reply carries `panelSite` and `sourcePanelSite` from the panel database, and the
list, the job page, the Staging tab and the promote page all refuse up front
rather than after the confirmation. An unknown answer, when the panel database
cannot be read, refuses too, since the action would. `/promote` without `?job=`
returns to the list. A row opens its job page, and Promote is the one action in
it. The promote page is one card that lists in a few words what is replaced, not
changed, not copied and kept for 14 days, by the site's type: an Instatic
promote overwrites what was added on the live site since the clone, and a PHP
site cloned without a CloudPanel database may keep an SQLite one in the files
that are replaced. The page does not look up whether the live site still has a
database, so it promises a dump only if CloudPanel lists one. The operator types
the live hostname in the shared confirmation, which repeats the main effect.

A clone starts from that page, from the site's own Staging tab, or from a Sites
row's action menu. Not from a link in the row
itself: cloning is not an everyday action, and a link in every row of the list
an operator reads every day is priced as though it were. `Clone` is marked
`clp-addons-menu-only` from `lib/row-actions.ts`, and Stager emits the rule that
hides it, so on a box with no action menu it appears in neither place.
Choosing the source at `/new` is a fleet list: its headings sort, and from six
sites it has the shared search and filters by type and application.

The clone form names the source in one line from the `sites` listing and
prefills the hostname `stg`. It does not measure the source, because measuring
a large site as root takes tens of seconds; the job does, as below. A bare label goes
under the source's domain, without a leading `www.`; `expandTarget` in
`app/service.ts` is the one copy, and the page's script carries its source.

Staging is a tab on CloudPanel's own site page, beside Maintenance, on the site
types Clone works on (PHP, static and reverse proxy); the injected Twig,
the reproduced tab strip and the action share `STAGER_SITE_TYPES` in
`lib/delegated-addons.ts`. Its entry there (defaulting to `Off`) is restricted strictly to
`ROLE_SITE_MANAGER` and `ROLE_ADMIN`: `ROLE_USER` cannot be granted Stager
access in `manager/access.json`, is refused by the root gateway, root actions,
and HTTP handler, and never receives Stager's injected Twig tab or Clone row
action.

- The fleet list (`/addons/stager/` without `?domain=`) is strictly
  administrator-only.
- For a Site Manager granted **`Read`**, the site Staging tab and job views
  show clone/promote status and logs with generated database and Instatic
  passwords redacted in `job.result` by the root action (and in admin previews),
  without clone or promote controls.
- For a Site Manager granted **`Site Write`**, the site Staging tab, Clone row
  action, `/new`, and `/promote` allow cloning and promoting sites. Cloning or
  promoting an Instatic site also starts and replaces Instatic instances, so it
  also requires Instatic **`Site Write`**: root `clone` and `promote` refuse
  it otherwise, `/new` leaves Instatic sites out of the list, and
  `POST /api/clones` and `POST /api/promotions` answer 403. Without Instatic
  **`Site Write`**, job results also hide the generated Instatic admin password. Their Back links
  return a Site Manager to the site's Staging tab (or the panel's site list),
  never to the administrator-only fleet list, and `/promote` without a job
  answers 400 rather than redirecting there.
- The site Staging tab fails closed: a refusal of the job list, such as
  `access denied`, answers 403 rather than showing no jobs.

It shows the one site's two ends of
a clone -- whether it is itself a staging copy with a live site to go back to,
which comes first, and what has been staged from it -- rather than the
fleet list at `/addons/stager/`, which is the wrong altitude for a page reached
from one site's tab strip. Both addon tabs patch the same anchor in the panel's
strip; the injector applies them in a fixed order, so the panel's copy and the
reproduction in `lib/site-context` read the same left to right and the file
settles instead of being rewritten on every pass. The page itself is served as
a fragment and mounted in a shadow root, so the panel draws its own header,
site information, tab strip and footer and only the content below them is this
addon's.

A clone or promote first measures what it is about to copy, with `du` as the
source site's user, and stops when that would leave less than 5% of the disk, or
less than 512 MiB, free: a full disk takes the database and every other site
down. A promote also stops when the live site's own
[storage](resource-limits.md#our-own-addons) has no room for the copy, and a
clone when it would fill the storage that new sites get. The
figures are estimates, and what cannot be measured refuses nothing.

For PHP and static sites the new document root is assembled beside the live one
and put in place with a rename, so the site is never serving a half-copied tree.
The live site keeps its own `wp-config.php`, `.env` and `wp-content/uploads`,
in every directory a clone looks in:
the staging copy's are dropped before the switch, because the staging
`wp-config.php` names the staging database and pointing the live site at it
would be worse than any missed edit. The two configuration files are then
copied from the live root into the staged one before the rename. A root that went live without a `wp-config.php` and gained
one a moment later would be a WordPress offering its installer to whoever asked
in between, however short that moment was. `wp-content/uploads` can be
gigabytes, so the staging copy's is left out, and the live site's is moved
onto the new root after the switch: the cost is a rename rather than a second
copy, and a moment without it costs images. What the site gets there in
that moment is merged in. A staging copy in which one of these
paths lies behind a link that leads out of it, as a shared `wp-content` does, is
refused: clearing it there would delete the live site's own. What is kept is the
real place, once, whatever links lead to it, and it goes to the real place in the
release: those may differ, as where `current` leads to `releases/5` and
`releases/6`. Refused is a site where two of these places are one on the other
side, where one lies inside another's uploads, or where one is itself a link,
unless that leads out of the site and never back in, or straight to another of
these places: through any other folder of the site it would reach the staging copy's
file there, and so its database.
Uploads that cannot be moved, such as ones root owns, fail the promote and put
the live root back; a rollback that cannot move them back keeps the release
that holds them.
The retained copy therefore holds the replaced code and the site's
configuration, but not its uploads. The live database is dumped first even
though it is not written to, because promoted code can migrate it on its first
request.

For Instatic sites the staging instance's content replaces the live instance's
through Instatic's export and import APIs. The live instance's own content is
exported first and kept with the job. An export that was cut off fails the job
before anything is replaced: curl has to finish, and the zip has to reach its
end, because the HTTP status is sent before the content. The live instance
keeps its version, port, key, users and integration secrets; the operator
must publish it once afterwards.

Every read, write, removal and move inside a site's document root, and every
rename of the root itself, runs as that site's user; root only looks whether a
path is there and what kind it is; a retired root or an
unfinished release is removed through its open parent, following no link. Both trees belong to site users, and root acting by path there
would follow a link such as a `wp-content`, or the document root itself,
pointing at another site or at root's own files. The copy is read as the source
site's user, so a file that user cannot read is left out, named in the job's
log and counted in its notes, and written as the target's, who owns it as it is
written, for a clone as for a promote.

The replaced document root, the database dump and the content export are kept
with the job record and expire with it. A promote that dies between the two
renames is put back by the repair pass that marks it failed, which also removes
the release it was assembling, or the one its rollback took off unless that
holds the live site's uploads, and the retained roots once their records
expire. A failing promote is recorded as failed before it has rolled back, so
repair takes the target's lock, which the runner holds until it ends, before it
touches any of these. While uploads are still in a replaced root, the site takes
no other promote: they belong in that promote's release. A record is kept while a
release or root it names is still there, but not for one behind a linked
`htdocs`, which root does not follow and so never removes.

## Mail

A copy runs the live site's code against the live site's customers, so its mail
is held as soon as its site exists, before any of that code is copied in. What
holds it depends on SMTP Relay, and `addons/stager/mail.ts` picks.

With SMTP Relay off, Postfix refuses the copy's login: its
`authorized_submit_users` becomes `!<site user>, <the value it had>`, and letting
the copy send puts that value back, an empty one, which lets nobody send, included.
`postdrop` reads that for every submission and knows the caller's Unix login, so
it covers PHP's `mail()` in web requests, cron and the command line, `sendmail`
run by any program, and Instatic's mail bridge, and it takes effect without a
reload. sendmail then exits 75. Up to PHP 8.4 `mail()` returns false for that,
which an application may show as a failed send; from 8.5 it returns true, as it
does for any temporary failure, so the application takes the mail for sent.
Instatic would keep trying for a day and deliver it all once the copy is let go,
so the bridge answers this refusal as permanent. A `sendmail_path` was not used: a PHP version's conf.d is shared by all
its sites, a pool setting does not reach the command line, and a pool setting
would also go around SMTP Relay.

With SMTP Relay on, the copy is assigned to its seeded `dont-send` profile
through SMTP's own `assign` verb, which records the site as decided, so SMTP's
new-site pass does not move it into the default profile. Routing is then on for
the whole server, as for any routed site.

Neither covers mail an application sends itself, over SMTP (to this server's
port 25 too while SMTP Relay is off) or through a provider's API. The clone form
and the job say so. A hold that fails is a job note saying that the copy may
send, not a failed clone. It counts as failed when the copy's login is one of the
server's own or another site's too. Without SMTP Relay it also does when the
copy's PHP has a `sendmail_path`, in a `php.ini`, conf.d or its pool, that runs
something other than sendmail; one set later is not noticed.

`mail-holds.json` in Stager's state lists the copies on record by site id,
domain and site user, held or not, and says of each whether Postfix is to refuse
it. `lib/mail-hold.ts` keeps it and the Postfix setting in step under SMTP
Relay's lock, since both change `main.cf`. While SMTP Relay is on, repair adds the
finished clones that are missing, such as those an earlier release made.

A clone is always put on record as refused first, and given to `dont-send` after
that if SMTP Relay is on. Its config file is there before enabling takes the
copies over and until after disabling hands them back, so it does not tell which
of them is done, while a recorded refusal is found by both. A copy that SMTP
Relay fails to take over stays refused, and the job note names whichever holds
it.

Enabling SMTP Relay puts the refused copies in `dont-send` and then lifts the
refusal, unless a copy is one it cannot route. A copy whose place there would
take the senders of a live site, one granted the copy's domain before it was
made, stays in no profile and refused until an administrator lets it send. A
copy on record is never a new site for the default profile, so one that was let
go stays so. Disabling it has Postfix refuse
the recorded copies that are in `dont-send`, whatever was chosen for them
before, or all of them if its policy cannot be read, and only then withdraws
anything. Their assignment is taken out of the saved policy, so a copy let go
while SMTP Relay is off is in no profile when it is enabled again. A copy an
administrator moved to another profile, or to none, is left to send.

A copy whose site is gone is forgotten when CloudPanel's sites next change, by
the new-site watcher, and by repair at the latest, before its login can be
another site's. Both do that with Stager disabled too, though the watcher runs
only while an addon that uses it is enabled. Repair also puts back a refusal
somebody took out. The record and the setting name only the copy's own login, so
a promote carries nothing to the live site. Disabling Stager keeps the refusals,
and so does removing `clp-addons`: lifting them would let the copies write to
real customers. Both print which logins are still refused.

Stager's page has a Mail tab once there is a copy, with each copy's state and a
button to hold it or let it send, or a link to SMTP Relay while that decides.
Its verbs, `mail` and `set-mail`, are for administrators only, because letting a
copy send reaches people outside the site. A copy SMTP Relay has blocked is shown
as able to send, wherever it is assigned. A copy that is not on record, such as
one an earlier release made with SMTP Relay off, is not changed; the tab shows it
as able to send for as long as its clone record exists, which is 14 days, and
while the site at its domain still has the login the clone gave it.

## Jobs and cleanup

Clones and promotes run in transient systemd units so they survive a manager
restart. A job records progress, logs, generated database credentials, and any
action the operator still needs to take. Records expire after 14 days. Instatic
credentials are kept only until authentication and are removed on success or
rollback.

On failure, a clone removes the site, database, temporary vhost template, and
Instatic instance it created, and a promote puts the live document root back.
The repair pass marks interrupted jobs as failed, restores an interrupted
vhost change, repairs PHP copies made by earlier releases that were served from
their site directory or lacked a Varnish backend, and removes expired records
and the document roots a promote replaced. A promote interrupted before the release was live is undone; one
interrupted after it gets the live site's uploads moved across, with any added
since kept. Until then the replaced root, which holds them, is not removed.

Stager does not delete completed staging sites. Delete them from CloudPanel's
site settings when they are no longer needed.
