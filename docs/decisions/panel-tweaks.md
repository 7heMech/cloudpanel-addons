# Panel Tweaks

## One addon for the small additions

Small changes to CloudPanel's own pages ship as one addon with a switch each,
not as an addon each. A site count, a search box, columns you pick, a narrow
screen that reads, a login-page theme: each is a card's worth of description and
none of them is a system; listing them separately on the Addons dashboard would
have put a fifteen-line script beside Instatic and Stager and implied they were
comparable.

The switches are separate because what they cost is. Most are markup; one reads
the whole disk periodically, so measured sizes are off until asked for.
The layout switches are separate for a different reason: they change the shape
of a page CloudPanel drew itself, and the operator who prefers the panel's own
shape is not wrong. So the narrow-screen site list, the panel's own pages on a
phone and the row menu are each their own switch. The row menu is on by
default: several addons put a link in every row, and one button per row reads
better than the list of links they add up to.

WordPress sign-in and plugin installation belong to
[WordPress Tools](wp-tools.md) because they write into a customer's site. Panel
Tweaks only changes CloudPanel's pages and, for automatic SSL, submits the
panel's own certificate form. An operator who wants a filterable site list
should not have to install the code that can do that, and a switch is a weaker
withdrawal than not having it on the box.

The page uses the shared `.section-shell` to split Sites, Whole panel, and
Theme & Branding. Sites opens first with its switches and the live preview of
the Sites page directly under them. Whole panel holds the four switches that
change the whole panel -- its mobile layout, the current page in the header,
installing it as an app and the device theme on first visit. Theme & Branding is
one card: its switch, and under it, while it is on, the logos, the CSS and the
footer, whose two texts open in a window.
Measured sizes is nested under the Sites table enhancement
because the size column is its only visible result, and is drawn as a setting that
belongs to the one above it. That nesting is enforced rather than only drawn: measured sizes cannot be
switched on while the Sites table enhancement is off, and turning the parent off
turns it off too, in the action rather than in the page, so a stale state file
or a direct API call cannot leave a disk sweep running for a column no page
draws.
Its scan status, manual scan button and progress live in that row rather than
taking a card of their own.

## Site-list anchors

Everything the addon adds to the Sites table is one script and one toolbar
injected above the sites table, which then edits the table below it. The
alternative -- separate anchors for the heading, the table head, the loop body
and the action cell -- is four more pieces of CloudPanel's markup to match
exactly, and the reconciler stops on all of them when any one changes.

That anchor is not `required`, so a CloudPanel release that renames the sites
card costs the site list its enhancements rather than preventing the addon from
being enabled. The login page's anchor is required: it is one line inside
`{% block stylesheets %}` and there is nothing to degrade to.

The toolbar is in that markup rather than created when the reply lands, and it
is visible from the start whenever the sites-table switch is on. Revealed later
it pushed the whole table down, which was the largest layout shift on the page.
The script hides it again on a page whose table it does not recognise and when
the reply never arrives. The same stylesheet drops the duplicate horizontal
padding from CloudPanel's nested `.container-limited-width` on Sites and clears
`.sites-container`'s top padding so the Sites page matches Dashboard and Addons
in content width and heading position.

The reply lands after the page is first painted, so the table was drawn as the
panel's four columns and redrawn with the added ones a frame later. The tab
therefore keeps the last reply in `sessionStorage`, cut to the sites that page
listed, and a table listing exactly those sites is built from it when the page
is parsed, before it is painted. The reply still comes on every page: it
replaces the stored copy and rebuilds the cells whose facts changed, and a failed
reply forgets the copy. Saving a switch on the addon's page moves a revision in
`localStorage`, which every tab of the browser shares, and a copy taken under
an older revision is not built from, so the next Sites page in any tab is built
from the new switches. The rendered template cannot say which switches hold,
because disk usage is read at request time (below). A
switch changed from a shell still shows on the page after next. The preview
under the switches is told it is the preview, keeps no copy and is built from
each reply. Another account's
table lists other sites and is not built from it, and following Logout forgets
it.

## What is read at request time, and what is not

The injected script asks the addon for the current switches along with the site
data, so the count, the filter, the extra columns and the measured sizes follow
the reply. A Sites page rendered before the sites-table switch moved shows the
panel's own columns once the reply says it is off.

Most switches also decide the markup. The login page has no session to ask with,
and every route the manager serves is behind the administrator gate. The sites
table's toolbar and columns, the narrow-screen site list, the CloudPanel mobile
layout and the row menu decide how a page looks the first time it is painted,
and a rule that waits for a reply is a rule the reader watches arrive. Automatic
SSL's checkbox and status line are Twig, which reads the cookie and site list
only while rendering. So for these the switch decides whether the markup is
there at all, and moving one asks the manager to render the templates again
through a `reconcile` verb. That verb belongs to the manager rather than to the
addon because one pass regenerates every addon's block in a shared file; an
addon that reconciled only its own would strip the others.

The header rules are two blocks, one for each of CloudPanel's headers, anchored
ahead of the `<header>` tag both of them open with rather than inside it. What
makes that row able to wrap at all is `headerWrapStyle` in `lib/panel-nav.ts`,
shared with the manager, which asks for the same rules while its update notice
is in the row; the addon asks for them whenever its switch is on. They carry a
`body` in front to keep the narrow-screen overrides strong. While an update is
present, the styles the manager sends with it explicitly repeat the navigation's
second-row placement and full-width flex basis so its shared flex shorthand
cannot collapse that row; the update controls then occupy the third row.

The frontend header also marks the current page, under a switch of its own that
does not need the mobile layout: CloudPanel draws every link alike, all grey or,
in the dark theme, all white. Twig reads the route, so there is no script and
the first paint is right. A site's own pages and the new-site forms count as
Sites; an account page marks neither. The Admin Area's header has no such links.

Both headers also carry `layout.css`, under no switch, as the addon pages have
the same rules: `scrollbar-gutter: stable` keeps the scrollbar's room on a page
that does not scroll, so the header and the content stay put from page to page.
Bootstrap pads the page for a scrollbar its dialog hides, which the kept room
makes wrong, so that padding is off. Scrollbars are thin, with a thumb of at
least 3:1 on every background in either theme; forced colours leave them to the
browser. A site's pages lose the second container's 12px on each side, so their
content is as wide as Dashboard's. The Admin Area's column beside its sidebar
and the 800px of the new-site forms stay CloudPanel's own. In a window too narrow
for side margins, content starts 20px from the edge, like the logo, rather than
12px.

From 961px the header is CloudPanel's 75px, border included, on its pages and
ours. From 761 to 1199px the tools drop their labels, so the links stay on the logo's
row with the root terminal shown too. The Admin Area's server details are
longer, and take a row of their own from 960px down.

Below 760px those rules give the panel's header the shape the addon's own pages
already use: the logo and the tools in one 64px row of equal cells, the
navigation on the row beneath. The panel's 75px row and its 25px cell padding
are drawn for a desktop and only crowd a phone, the logo shrinks before the
tools leave its row, and an operator moving between
CloudPanel's pages and an addon's should not see the header change height. The
same switch fixes the Dashboard, whose charts are drawn at a fixed 545px and
whose information boxes at a fixed 240px -- both wider than the phone they are
on -- and the new-site pages, whose chooser and forms live in a fixed 800px
container of two-column cards and unstacking halves. Below 760px the container
becomes the viewport and the cards become one centred column; below 576px,
Bootstrap's own stacking point, each form half takes the whole row, except
the Back and submit row, whose two buttons stay side by side. The page for
turning on two-factor sign-in is drawn at a fixed 850px with a 350px code
field; below 760px it takes the card's width, the manual-entry secret breaks
anywhere rather than running off the card, and the field shares its row with
the button. Below 576px that row leaves the field too narrow for its own
placeholder, so the field takes the whole row and the button goes under it.
At any width the switch also gives that page's links the dark theme's blue:
CloudPanel's rule for every link in the dark theme outranks the page's own.

The Admin header additionally carries rules for the Admin Area, under the same
mobile-layout switch and without another template anchor. Below 760px the fixed
235px sidebar becomes a full-width navigation row above the content; its links
and the page tabs scroll within their own rows. The instance information,
navigation and tabs hide their native scrollbar tracks while keeping scrolling,
as the frontend navigation does. The content loses its desktop
side margins, card headings wrap, and tables scroll inside their existing body
wrapper. Below 576px the form columns take the whole row, including the narrow
columns used for firewall rules, except a form's Back and submit row. Long site labels wrap beside their checkboxes. Events
gives its date-range input a full row and stacks the two calendars in a popup
bounded by that row and 65% of the viewport height, with an inner scroller and
sticky Apply and Cancel controls. These rules only ship in the Admin header, so
the shared class names do not alter frontend pages.
All changes are CSS present before the content is parsed; navigation and forms
keep CloudPanel's own markup and behavior, and desktop retains its sidebar.

The frontend header carries the same switch's rules for the tables on a site's
own tabs -- certificates, databases, users, cron jobs and security -- whose
fixed column widths cut off the last columns and the action menu on a phone.
Below 760px each row is a card: the first cell its title, the action cell at
its top right, and every other cell under its column's heading. The layout is
keyed on CloudPanel's own `site-content` and `table` classes, so it is in force
from the first paint; the headings are copied onto the cells by a script in the
same block that names rows as the page is parsed, once per frame, so
the labels are there when the cards are painted. A translated panel gets its
own headings. The table's own heading row is hidden only visually, so a screen
reader keeps the headings for the cells. Only a table with a heading row
becomes cards, which leaves out the Logs tab's lines: they are a headless table
and were cards titled by their colour bar. On a phone that tab instead puts its
four controls two to a row and an access log's date above its line, so the line
has the card's width. The Sites table is left to its own cards.

## Theme & Branding

A copy of the Theme & Branding tab CloudPanel v3 has in its Admin area: header
logos for each theme, a square mark, a favicon, custom CSS and the footer. Its
settings live on the addon's page rather than in Admin, so that when v3 ships
its own, removing this is removing the addon's switch and `branding.ts`. The
switch is a mode: off takes every block out of the templates and keeps the
settings, and each section's own switch, as in v3, does the same for that part.

Everything is baked into CloudPanel's templates, since the login page has no
session to ask with, so a change to the switch or, while it is on, to a setting
renders the templates again. One block goes in the head of each of the three
layouts, after their stylesheets so custom CSS wins ties, and one before the
footer's closing list. All four are optional anchors. The operator's CSS and
HTML are written inside `{% verbatim %}`; text containing `endverbatim` is
refused on save and dropped on read, because what followed it would be Twig run
by the panel's PHP. A `</style` in the CSS is escaped so it cannot close its
sheet. The footer HTML is an administrator's markup on every user's page; an
administrator already has root through the addons, so that grants nothing.

Images are stored under the addon's state directory, named by their SHA-256,
and served from the addon's mount ahead of the session gate (see
[Security](security.md)): inlined, every page would carry them, and written into
CloudPanel's webroot, root would be writing into a directory the panel's own
user can swap for a link. A content name is never stale, so the reply is
cached for a year. The type is read from the file's first bytes, not from its
name. An image nothing names any more is deleted on the next save.

A script in the head block puts the logos into `.logo img` as the parser adds
them, before they are painted. In the header it rewrites the data attributes
CloudPanel's theme switch reads, so that switch keeps swapping light and dark.
The square mark replaces the cloud on the login pages and, below 760px, the
header logo; each pair falls back to the other, and each theme to the other.
The favicon replaces the panel's icon link, and the first mark that is not an
SVG is the `apple-touch-icon`. The footer's own items replace CloudPanel's links but not
its language selector, and the panel's Update available button moves into the
last of them.

The addon pages draw their own header, so the manager asks root for the logo
slots (`appearance`, which names them only while the switch and the logo section
are both on) and keeps the answer for a minute; saving either setting from the
addon's page drops it at once. The header uses the same pairs and fallbacks,
with the mark below 760px; the terminal window's bar shows the logo too. Their favicon is the panel's unless one is set here.
Custom CSS and the footer stay on CloudPanel's pages: they are written against
its markup.

## Installing the panel as an app

CloudPanel has no web app manifest, so the switch links one from its three
layouts and from the addon pages, and a browser then offers to install the
panel. The manifest covers the whole panel, starts at Sites and carries the
panel's host in its name, which tells several servers apart on a computer; the
label under a phone's icon is too short for it and says CloudPanel. It is asked for
with cookies, or basic auth and Cloudflare Access would refuse it. Browsers
install only from HTTPS with a valid certificate, so the panel's own
self-signed address does not qualify.

The icon is Theme & Branding's square mark, else its favicon, else CloudPanel's
cloud. A PNG counts only when square and at least 192px, the least Chrome
installs with. Computers take an SVG but not every phone does, so an SVG mark is
followed by the first PNG that counts, or by the cloud, and is never the
`apple-touch-icon`. Only the cloud has a maskable version, a smaller one that keeps
room around it in the circle Android cuts out. Android draws its splash screen
from the icon and the background colour, so with the cloud that is its blue, and
with an operator's icon the panel's own background. `theme-color` follows the panel's
light and dark header.

The same head holds speculation rules: pressing a link to one of the panel's
main pages asks for it at once, before the click ends. On staging that took the
time from click to first paint from 218 to 138 ms. It is a list of pages rather
than every link, because some of CloudPanel's plain links restart a service or
delete something. It waits for the press rather than for the pointer to rest on
the link, so a page is as fresh as the click. A press that opens nothing here,
dragged away or into a new tab, would leave its copy for a later click, so the
rules are then taken out and put back, which makes the browser drop it. CloudPanel's own scripts and
styles are cached by the browser for 30 days, so the worker keeps no copies.

A service worker shows a page of ours when the device has no connection. It
stores nothing: panel pages are private and change constantly. While the device
is online it leaves every request to the browser, so sign-in prompts,
redirects and certificate warnings are the browser's own. Only the installed app
registers it, so a browser without the app never gets it. It is served with
`Service-Worker-Allowed: /` because it sits below the addon's path. While the
switch is off, its URL answers a worker that removes itself. Disabling the
whole addon leaves the worker in browsers that have it, where it still does
nothing but the offline page.

## SSL after native site creation

`autoSsl` is off by default. It adds a checked, unnamed checkbox to the
WordPress, PHP, Static HTML, Node.js, Python and Reverse Proxy creation forms;
unnamed because Symfony rejects a field its form does not declare. Everything
else is CloudPanel's: the browser submits the panel's own Let's Encrypt form
with its CSRF token and the operator's session, so issuance, permissions and
renewal stay the panel's, and site managers get it too. Panel Tweaks has no
gateway verb or manager route for it.

Submitting a creation form with the box checked adds its domain to the
`__Host-clp_addons_ssl` cookie for 15 minutes. `__Host-` means no other host can
set it. CloudPanel answers a rejected creation by drawing the form again, and
that page drops the domain, so only a successful creation reaches a completion
page with it:

- WordPress's credentials page, when the cookie names the domain in CloudPanel's
  session credentials.
- Sites, for the other five, when the cookie names a site in the page's own
  `sites` list whose installed certificate is still the self-signed placeholder.
  The list is the one the native table draws, so a panel user sees no other
  sites, and an existing certificate is never replaced.

Twig draws a status line there, in the shape of CloudPanel's flash messages, and
the script forgets the domain before any request, so a refresh or Back never
issues twice. When the DNS addon is installed, the script first asks it to
write the new site's records (see [DNS](dns.md)). DNS answers with the names its
records cover (`www` only where it writes one), or with `ready: false` or
`zoneCreated: true` when DNS is not ready yet or a brand-new zone was just
created, including a PowerDNS Native zone whose API reports `active` before
registrar delegation propagates. In either case no certificate is requested from
the browser and DNS retries as root later. The page says so with no link, as
there is nothing to do on the SSL/TLS tab; a pending or newly created zone gets
DNS's own notice (`lib/nameserver-notice.ts`) with copyable nameservers and
provider-appropriate wording, matching the Admin Settings Custom Domain helper,
or a delegation warning if no nameservers were returned. Without DNS, or for a
site DNS does not manage, the certificate is for the created domain alone; the
form's default `www` name needs DNS the operator may not have. DNS counts as
absent only when its session route answers 404 or 403; when it does not answer,
or cannot write the records, nothing is requested and the domain is remembered
again, so a refresh starts over. The script then fetches the native form and
posts it for those names. CloudPanel redirects to the site's certificate list
only on success; anything else shows the panel's own error with a link to the
site's SSL/TLS tab. The page must stay open until browser issuance finishes. On
Sites, the enhanced table then refetches its data and repaints that row's SSL
cell. Panel Tweaks itself never retries and never scans existing sites; when DNS
is also installed and Automatic, DNS's `sync-sites` pass picks up brand-new
self-signed sites within fifteen minutes whenever `autoSsl` is enabled so sites
created through `clpctl` or whose completion tab closed early still get
automatic retries as root.

## Nothing moves once it is on the screen

The narrow-screen rules are keyed on CloudPanel's own `table-sites` class rather
than on a class the script adds, so they apply while the browser is still
parsing the page. Keyed on the added class, a phone painted the panel's
four-column table and then rearranged it into cards when the reply arrived: the
layout moved under whoever was reading it, for as long as the request took.

The same reasoning splits the script in two. Naming the cells for the card
layout needs nothing but the document, so it happens as soon as the table
exists; only the extra columns wait for data. The request itself is started when
the block is parsed, above the table, rather than when the document is ready, so
it is in flight while the rest of the page is still being built.

The row menu hides the panel's own action links the same way: with a class put
on `<html>` by a one-line script above the table, not by the script that builds
the menus. Added later, the links would be read and then taken away. The script
removes that class again if it cannot find the table it expects, so a page a
CloudPanel release has changed keeps its links rather than losing them to a menu
that was never built.

An open menu is a child of `<body>` positioned against its button, not a child
of the cell it came from: the table sits in a horizontal scroller, which clips
anything hanging out of it. The links themselves are moved into it rather than
copied, so another addon's link keeps working with no arrangement between the
two: the addon does not know what is in the action cell, only that it is a link.
The table keeps 20px at its outer edges and 10px on each side between columns,
leaving the action menu visible with the default columns at desktop width.
With the narrow layout enabled, rows become cards at 1100px, before those
columns squeeze hostnames into fragments. A phone's desktop mode lays the page out about
980px wide and still gets the table: the block switches the cards' sheets off
when the page is wider than the screen, which only that mode does, since a
desktop window is never wider than its screen at any zoom. It runs before the
table is parsed, and the script takes the desktop column set there too. Additional columns can still use the
scroller when the table layout is active. With it off, a narrow screen keeps the
desktop table and its column choice: the narrow column set belongs to the cards,
so the script is told the switch and treats no width as narrow.

The Columns menu lists every column. Domain and Action are greyed with a lock,
because the table needs both. A shown column is tinted and checked at the end
of its row, as in the addons' own filter menus, and the rows stay a pixel apart
so a run of shown columns reads as separate toggles. The button says how many
of the optional columns are shown, such as 5/8. Reset to default forgets this
browser's choice for the current width, so the screen's default set returns.

`lib/row-actions.ts` is the whole agreement between the two addons. An addon
with an action worth a place in the menu but not a link in every row of a list
read every day marks it `clp-addons-menu-only` and emits the rule that hides it;
the menu's own rule for the links inside it is what shows it again, last in the
menu: an action nobody thought worth a link in the row is not the first thing in
the menu either, and saying so here means the order does not depend on which
addon's template patch went in first. Stager's `Clone` is the one that wants
this. `clp-addons-row-action` is the other half: a row reads right to left and
an addon's link sits left of Manage, while the menu reads top to bottom and
wants the panel's own actions first, so the menu sorts the marked links after
the unmarked ones and before the menu-only ones. The hide is the owning addon's rather than
this one's, because an operator who never installed this addon must still not be
shown that link.

## The data the panel does not have

CloudPanel's sites template carries the domain, the site user and the site type.
The certificate, the runtime version and the application are columns of a
database the unprivileged manager cannot open, so the site list is assembled by
the privileged action in one query and sent as data the script paints into
cells. The runtime tables and the certificate table arrived at different
CloudPanel versions, and SQLite will not prepare a statement naming a table the
database has not got, so the query is built from what `sqlite_master` says is
there: a build without `python_settings` selects that column as NULL and reports
no Python runtime rather than failing the list. `PRAGMA table_info` answers the
same question a column at a time, which is how the stored certificate is asked
for.

CloudPanel records a certificate's type, not its issuer, so an uploaded
Cloudflare origin certificate and one from a public authority are both
"imported" to it. The issuer is read out of the certificate the panel stored,
by `lib/certificate-issuer.ts` walking the few DER fields in front of it rather
than decoding a whole X.509. Only an imported certificate is read: a
self-signed one is issued in the site's own name and a Let's Encrypt one in
whichever intermediate signed it that month, so in both cases the panel's own
word is the better one. An authority is named by its organisation rather than
its common name -- `ZeroSSL`, not `ZeroSSL RSA Domain Secure Site CA` -- except
Cloudflare's origin CA, which is called `CF Origin` because a browser reaching
the origin directly rejects it exactly as it rejects the self-signed
placeholder. A certificate that cannot be parsed keeps the panel's own name.

Every SSL value, `None` included, links to the site's SSL/TLS tab at
`/site/{domain}/certificates`, using the domain from the panel's own row.

Every value has the same 23px box and only its edge and colour change: grey for a
valid certificate, amber for one that has expired or has under 14 days left,
dashed for a self-signed one or none.

Every value the script writes goes in as text or as an element it built. None of
it is markup, because all of it came out of somebody's database.

## Whose sites the reply carries

The Sites page is one CloudPanel shows every panel user, so the block is not
administrator-only and `GET /api/panel` is one of the routes named as an
exception to the manager's administrator gate. A session that is not an
administrator's is passed by name to the action, which answers with the sites
CloudPanel itself would list for that account -- every site for `ROLE_ADMIN` and
`ROLE_SITE_MANAGER`, and the `user_sites` mapping for a `ROLE_USER` -- so the
search, the columns and the sizes describe the rows already on the reader's
page and nothing beyond them. A deactivated account and a name that is nobody
are both answered with no sites rather than with all of them, because a session
outlives the status change that should have ended it. The lookup is
`lib/panel-users.ts`, shared with the WordPress sign-in, so the two addons
cannot disagree about who owns what.

The switches themselves are in that reply unnarrowed. They are the box owner's
decision and the same for every reader; what a non-administrator cannot do is
change them, which is the Addons page, which stays behind the gate.

The newer of the columns -- the creation date, Cloudflare-only and Varnish --
are columns of `site` rather than tables of their own, and a statement naming a
column the table has not got fails exactly as one naming a missing table does.
So those three are asked for only when `PRAGMA table_info` says they are there,
and selected as NULL when they are not: an older panel loses three columns
rather than its site list.

The App column is the one the addon rewrites rather than adds, and it heads it
Application. The addon replaces CloudPanel's native site type with the
application it recorded, falling back to the site type when that value is empty;
that is also what the filter beside the table offers, so the two agree. For a
PHP site that column holds the vhost template the site was created from, which
is a set an operator can add to, so only the two run-together names the panel
ships are respelled and anything else is printed as it was written.

## Redirects' stand-ins are hidden

A stand-in site that Redirects serves a redirect from is a redirect, not a site,
so with the Sites table enhancement on its row is hidden, as it is from every
other addon's site list. The reply marks each one `standIn` through
`standInDomains` in `lib/stand-ins.ts`. The heading's count, the summary, the
application filter and the CSV leave stand-ins out. A toolbar control counts
them, for example "Redirects (3)". For an administrator, while Redirects is
enabled, it links to `/addons/redirects/`. Anyone else sees only the count,
since Redirects is admin-only, and the reply's `redirectsUrl` is null for any
request that is not an administrator's. A reply that adds or removes a stand-in
repaints the rows and the control in place. With the enhancement off, nothing
is hidden.

CloudPanel's Sites page does not page its list: `SitesController::index` passes
every site the account may see, ordered by domain, to a template that loops over
all of them. Hiding rows in the browser therefore cannot drop a site from a
later page or put a count out of step with the server.

## Which columns are on is the browser's answer, not the box's

Every column is built for every row and hidden by a rule rather than left out,
so the picker beside the search turns one back on without asking the box
anything or building the table again. The choice is kept in `localStorage`, and
a narrow screen keeps a different one from a wide one: two or three
columns fit a phone's one line and eight a desktop's, and a desktop dropping the
runtime column is not a phone's decision. Only the keys somebody moved are
stored, so a column a later release adds arrives at its own default rather than
switched off by an old answer.

The download arrow after the picker saves the sites the search and the filter
leave, in the table's current order, as CSV. It is built in the browser from the
reply the table was painted from, so it needs no route of its own and carries
nothing the reader's page does not already have. It has every column, shown or
not, because a spreadsheet is where an operator picks columns. Values are as the
panel recorded them -- UTC timestamps and bytes -- rather than as the cells
paint them. A value that starts like a spreadsheet formula gets a leading
quote, so it is read as text. The file starts with a byte-order mark so Excel
reads it as UTF-8. The arrow is part of the toolbar, so it appears only when the
Sites table enhancement is on.

The rule sheet is written while the browser is still parsing the table, from a
choice `localStorage` can answer immediately, so a column that is off is never
painted at all -- the same reason the card layout is keyed on CloudPanel's own
class. Until the script can name the cells, the panel's own two columns are
hidden by their position, which is the only thing known about them that early;
the sheet is written again, without those rules, as soon as they are named.

On a phone the panel's own cells become the row: the hostname, and under it one
line of values without headings. Every row is the same grid of narrow units and
every column has a fixed span and order in it, so the same columns stand at the
same place in every site however long a value is. Three columns take one line,
five take two and all eight take three. The user, the date and the two switches
say nothing alone, so they carry a word: `User shop`, `Created 8/3/2026`,
`Varnish on`. A switch that is off is as quiet as the rest and one that is on is
not. The second line is reserved, so the default columns arrive without moving
the list.

A tap anywhere on a row opens the site. The certificate's own link stays for a
keyboard, and is repeated as SSL/TLS among the row's actions, on a phone only.
The menu button is as tall as the row and its dots end 24px from the edge, where
the hostname starts on the other side. They are drawn, because a font's own
dots carry a margin of their own. With the menu off, the panel's action links
follow the values, each 40px high.

The search keeps the toolbar's one line. The filter, the sort, the columns, the
download and Redirects are the desktop's own controls inside a panel behind one
button, which carries a dot while a filter is set. On a wide screen that panel
has no box, so the controls are in the toolbar. The sort is a list only the phone
shows, because it has no headings to tap; it runs the headings' own sort.

An SSL badge on a phone carries a short name and a bare countdown, such as
`Let's Enc · 46d`, since the full issuer and expiry would overrun it; a type with
no short name keeps the countdown alone. The full text stays available to screen
readers and the date stays in the title. A certificate that runs for years
rather than months counts down in years, because a four-digit day count reads as
noise.

The count beside the heading is raised by half the difference between its
capitals and the title's, so it sits on the title's middle line in any font.

## The switches are shown against the page they change

Under the switches is CloudPanel's own Sites page in a frame, with the block the
templates carry rendered over the panel's own markup and stylesheets. A frame
rather than markup on the addon's page, for two reasons. The rules that turn a
row into a card are keyed to the width of the window, so only a frame can be
asked what a phone would see while a desktop is reading the page, which is what
the Phone button does. And the look being previewed is the panel's, so the frame
loads `/assets/css/style.css` from the CloudPanel it is installed beside instead
of a copy kept here that would drift with the next panel release.

The card is narrower than the window, below the 1100px where the table becomes
cards, so a frame of its width would show a desktop the phone layout. This
screen therefore lays the frame out at the window's width, up to 1240px, and
scales it down to fit.

The two things that costs are named on the route that serves the frame: it
allows this origin to frame it, and to load styles from it. The page holding it
allows the frame. Everything else in the shared policy stands.

The frame is measured by the wrapper inside it rather than by its document,
because CloudPanel gives `html` and `body` a height of their own, which inside a
frame is the frame's height: measuring either would only ever grow it. Saving a
switch reloads only the frame, leaving the addon's page and any open description
in place. A mutation observer follows the surrounding page's theme class, so a
theme change reaches the frame without reloading either document.

The wrapper keeps CloudPanel's horizontal page padding on a desktop. On phones
the outer preview card has no layout box: its heading and borderless frame
share the page gutters. The width controls disappear, and the
frame fills the available width. The embedded page drops its own horizontal
padding so the gutter is applied once. The Phone button on a desktop marks the
narrow frame as a simulation and keeps a small inner gutter around the panel
page.

## Measured sizes ride the repair timer

A site's size is `du` over its home directory, plus the files of its databases'
directories under the MySQL data directory, which root can read without asking
CloudPanel for the master password. That directory is where the running server
works, as CloudPanel puts it in `/home/mysql` on some systems. While
[storage limits](resource-limits.md#storage-limits) are on, Resource Limits
counts every site each minute: its numbers are shown instead, so both pages say
the same, and the sweep walks none of those sites. The addon's `repair` hook starts the sweep, so
it uses the existing fifteen-minute repair rather than a timer of its own. The
hook only reads the cached measurement time and, when roughly six hours have
passed, queues `scan` with `queueAddonPass`: walking every site takes minutes,
and repair holds the operation lock that toggles and template changes wait for.
`scan` checks the switch and the time again under its own lock. Enabling
the switch starts the first measurement immediately, and the operator can
request another at any time. The latest measurement and that action stay
visible beneath the switch title; only the longer explanation is in the
disclosure, so a phone does not hide live progress behind another tap.
While a measurement runs its progress takes the status's place in that row, and
completion puts the status back, updated, in place. It refreshes the Sites
preview frame when the Sites enhancement is on, but never reloads the addon
page.
Every minimized row keeps its title and switch in one center-aligned heading;
descriptions and live status sit below without moving the switch off that line.
The nested measurement row's branch terminates just above that heading's
mathematical center, which reads as a hierarchy connector rather than an arrow.

It is the one thing here a loaded box would feel, and it runs unattended, so it
asks the kernel to schedule it last -- idle I/O class, lowest CPU priority.
Where `ionice` is absent the measurement still happens without the concession.
The answer is cached in the addon's state directory; the panel's table reads the
cache and never runs `du` itself. That result cache makes page loads cheap, but
does not make a later sweep incremental: every refresh traverses each site and
database again. The kernel may retain filesystem metadata, but the schedule
does not rely on it. A site whose account has gone, or whose home directory is
not owned by it, is skipped rather than guessed at.

A measurement holds a lock file of its own rather than the switches' lock, so
moving a switch during a long sweep is not refused.

## Measure now is a background job

The operator's measurement is the same work as the timer's, but it runs as a
background job rather than inside the page's request: a sweep takes minutes on
a large box, and the gateway ends an action whose request has gone, so a sweep
tied to the page would end with a refresh. The job store is the shared one
(see [Platform integration](platform.md)). `measure` records the job and hands
it to a transient systemd unit, `clp-addons action panel-tweaks run --job <id>`,
with a three-hour `RuntimeMaxSec`. The gateway allows `measure`, `job` and
`watch-job`; `run` is absent, so only that unit runs a job, and `scan`, the
timer's sweep, is absent too. None of them takes a path or a site.

There is one measurement at a time. `measure` takes a lock of its own and, when
one is queued or running, answers with that job instead of a second, so a
second click, another tab or a stale page follows the measurement already
running rather than failing on the disk lock. The runner takes the disk lock
the timer's sweep holds, waiting up to an hour for a sweep already running and
saying so in its step. When that sweep wrote its result while the job waited,
that result is the job's: the disk was walked moments ago. The timer leaves the
disk alone while a measurement is queued or running.

The runner records the site it is on and how many of how many before each one,
through the shared per-site progress the WordPress Tools jobs use. `state`
returns the running measurement to an administrator, so the page draws its bar
in the Measured sizes row on every load and follows it through the shared job
event stream, polling where the stream drops: a reload or a return to the page
picks it up again. A narrowed reader of the injected script's state is not given
it, because the site it names may not be theirs. The bar shows only the site
name and the counts, never `du` output or paths. A job record is kept for seven
days; the repair hook prunes older ones and marks failed a job whose unit is
gone, before it decides whether a sweep is due.
