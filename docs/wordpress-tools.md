# WordPress Tools

Enable **WordPress Tools** in Addons. Its command-line name is `wp-tools`.

## Sign in

Click **Sign in** beside a WordPress site to open its first administrator's
account in a new tab. Allow pop-ups for CloudPanel. On CloudPanel's Sites page
a **WP Login** shortcut does the same, and on each WordPress site's own pages
the domain at the top signs in; Ctrl-click it to open the site instead. Panel
users get both for their own sites. To keep the domain opening the site, turn
off **Sign in from the domain** under **CloudPanel's pages**; a WP Login link then sits
beside it.
To clean up helpers, choose **Remove** in the **Sign-in helper on N sites** line
under the table. The next sign-in installs the helper again. In WordPress the
helper, and the MainWP guard below, are one must-use plugin, **Hosting Tools**
(`hosting-tools.php`).

## Plugins for a new site

On CloudPanel's **New WordPress Site** form, the **Plugins** row chooses plugins
to install on the site being created. Search WordPress.org and choose **Add** on
a result, or **Upload .zip** for a plugin from elsewhere, up to 32 MB. Turn off
**Activate** to leave one installed but inactive, or remove it with **×**. Then
create the site as usual. Plugins show their icon, which your browser loads from
WordPress.org.

The row is for administrators. To offer it to site managers too, turn on **Site
managers choose plugins for new sites** under **CloudPanel's pages**. They get
WordPress.org plugins and the server's default plugins, with no **Upload .zip**,
and see only how their own choices went. Panel users never get it.

The row starts with default plugins. Set the server's in **Default plugins** on
the **New sites** tab of WordPress Tools: search WordPress.org or choose **Upload
.zip** to add one, turn off **Activate** to install it inactive, or remove it
with **×**. An uploaded default stays at the version you uploaded; upload a newer
zip of the same plugin to replace it.

To start your own forms differently, change the row and choose **Save as my
default**; **Reset to server default** goes back to the server's. A zip uploaded
on the form is for that site alone. Each site can still add or remove plugins.
While automation installs CLP Varnish Cache or MainWP Child, neither can be a
default. A site created without the form, such as with `clpctl`, gets no default
plugins.

WordPress.org plugins are installed first, then uploads, as the site's own user
once CloudPanel has set up WordPress. The page the new site lands on says how
each went; **Plugins on new sites** on the **New sites** tab lists the recent
ones, failures included, once there are any. A plugin WordPress already ships, such as Akismet, is
left in place and activated if asked. One failing does not stop the rest;
install it in WordPress instead.

A zip must hold one folder with the plugin in it, as WordPress.org's do. An
upload nobody creates a site with is deleted after six hours. WP-CLI and the
site's PHP command must be installed on the server, as for CLP Varnish Cache.

## Two-factor sign-in for new sites

Turn on **Two-factor sign-in for new sites** under **CloudPanel's pages** to
add **Turn on two-factor sign-in for the admin user** below the Plugins row,
ticked. With it ticked, the new site gets the Two Factor plugin from WordPress.org,
and its admin user has to enter an authenticator code at `wp-login.php`. The
page the site lands on shows a QR code and the key once that is done. Scan it
or enter it in an authenticator app then: only that browser tab has it. **WP
Login** in CloudPanel still signs in without a code.

Set **Password manager** to **Bitwarden** to get **Download for Bitwarden** on
that page. It saves a file with the site's admin user, password and
two-factor code, matched to the site's host and its `www.` name. In Bitwarden,
choose **Import data** with the **Bitwarden (json)** format, then delete the
file. The button shows even without two-factor sign-in. Filling in the codes
needs Bitwarden Premium or an organization plan.

## CLP Varnish Cache

Enable Varnish for a site in CloudPanel, then open WordPress Tools. Under
**Automation**, turn on **Install CLP Varnish Cache automatically** to install and activate the
[official CLP Varnish Cache plugin](https://www.cloudpanel.io/docs/v2/frontend-area/varnish-cache/wordpress/plugin/)
on applicable WordPress sites. Automation starts off. Only actual WordPress
installations with Varnish enabled qualify. On a multisite network the plugin
is network-activated, which covers every site in it.

Every 15 minutes the repair timer queues a background pass to install the
plugin on sites that have not had it yet. A WordPress site created in CloudPanel
gets it within seconds of its installation finishing. **Check now** checks every site and
refreshes the status shown; with automation on it also installs where the
policy says to, with it off it changes nothing. A site shows **Install** or
**Activate** only once a check has found the plugin missing or inactive. The
status badge shows when it was checked.

Checks, installs and MainWP connections run in the background. **Check now**
shows its progress under its setting, a batch connection under the buttons
above the sites table, and a single site's action on that site's row. You can
keep using the page, or leave and come back; the progress is still there. When
the job ends the table updates and a message says what happened. A job stops
starting sites after about an hour; check again to continue.

An existing inactive plugin is never activated automatically. A plugin removed
after a check is never installed again automatically, so removing it in
WordPress keeps that site out. Use **Activate**, **Install**, or **Retry** to
make that choice explicitly; they also work while automation is off. A failed
download is tried again on the next pass.

WP-CLI and the site's matching PHP command must already be installed on the
server. Use WordPress to configure the plugin and manage its updates. The addon
does not change CloudPanel's Varnish setting or the plugin's cache settings.

Turning off automatic installation stops future changes. Disabling WordPress
Tools removes its sign-in helper and stops automation;
the CLP plugin remains available in WordPress, where you can deactivate or
delete it. Kept addon data retains automation settings for the next enable.

If the page reports that `/var/lib/clp-addons/wp-tools/varnish.json` cannot be
read, sign-in still works. Deleting that file turns automation off and forgets
which plugins were removed on purpose.

## MainWP Child

Under **Automation**, choose a **MainWP Dashboard**, a WordPress site on this
server with MainWP active. The table then gets a MainWP column. Turn on
**Keep every site connected to MainWP** to connect every WordPress site to it
and keep it connected. For a Dashboard on another server, see below.

Every 15 minutes the repair timer queues a background pass that installs,
activates and connects MainWP Child on each WordPress site as its first
administrator. No user is created and no password is changed. A Child connected
to another Dashboard is moved to this one, and one deactivated, disconnected or
deleted is put back; a site the Dashboard already lists keeps its record, groups
and notes. A site whose MainWP Child was updated or deleted is noticed on the
next pass, and so is one removed in the Dashboard, though with many sites and a
slow Dashboard that can take a few passes. Anything else, such as a Child
deactivated with WP-CLI, is noticed within 6 hours. The Hosting Tools must-use plugin hides MainWP Child from
the site's Plugins list and stops its administrators deactivating or
disconnecting it. A site the Dashboard cannot reach over HTTPS with a valid
certificate shows **Waiting for HTTPS** and is tried again on the next pass. A
new site is connected within seconds of its certificate being installed, or as
soon as WordPress is installed if its HTTPS already works, for example behind
Cloudflare's proxy. A
firewall, Cloudflare-only rule or maintenance page blocks it too; allow the
server's own address. **Check now** refreshes every site and, with automation
on, connects them at once.

With automation off, a site is connected only when you choose it: **Connect** on
its row, or tick several and choose **Connect selected to MainWP**, or **Connect
all unconnected**; both show while a site is left to connect. These also move a Child from another Dashboard. Sites already
connected are left as they are. **Retry** repeats a failed connection. The
Dashboard's own site and multisite networks are left alone.

Turning automation off leaves every connection in place, and the next passes
take the MainWP guard out. **Turn off and clean up…** removes what WordPress
Tools added: the Dashboard records it created, with their keys and cookies;
MainWP Child where it installed it, with its settings, tables, scheduled events
and an otherwise empty uploads folder; and, on a Child you had installed, the
connection, Security ID and activation it changed. That plugin and its other
settings stay; a Child taken from another Dashboard is left disconnected, not
handed back. Connections you made, including Dashboard records it reconnected,
or anyone made since, are left alone, though a Child it installed for one is
removed. **Cleanup pending** means a site or the
Dashboard needs attention; fix it and retry. Cleanup does not undo work done
through MainWP or end WordPress sessions it opened.

Disabling WordPress Tools leaves MainWP connections in place and
removes the must-use plugin; clean up first to remove the connections. Both refuse while an interrupted connection's
temporary authentication setting needs recovery. Run `clp-addons repair wp-tools`
and let its background pass finish before retrying. If the page reports that
`/var/lib/clp-addons/wp-tools/mainwp.json` cannot be read, sign-in and Varnish
still work. Deleting that file turns automation off and forgets which connections
WordPress Tools made, so cleanup can no longer remove them.

### A Dashboard on another server

Choose **On another server** as the **MainWP Dashboard**, then turn on **Install
MainWP Child automatically**. Every 15 minutes, and within seconds of a new
site's WordPress being installed, sites that have never had MainWP Child get it
installed but left inactive: MainWP Child turns itself off when no
Dashboard connects within its connection timeout, 20 minutes unless changed in
its settings. To connect a site, click **Activate** (or **Install**) beside it,
then add it in your MainWP Dashboard with the site's administrator username and
password. **Check now** then shows it **Connected**. WordPress Tools never
contacts that Dashboard, so it must reach the site over HTTPS on its own; allow
it through any firewall or Cloudflare-only rule.

**Turn off and clean up…** deletes the MainWP Child plugins WordPress Tools
installed and deactivates any it activated, except on sites a Dashboard has
connected since.

## WP-Cron

WordPress runs scheduled tasks, such as scheduled posts and plugin jobs, when
someone visits. Pages served from Varnish, and sites behind basic
authentication or a maintenance page, can leave them waiting for hours. Under
**Automation**, turn on **Run WP-Cron from the server** to run them every 5
minutes instead.

Each WordPress site gets a job in its **Cron Jobs** tab in CloudPanel, running
`wp cron event run --due-now` as the site's user, and `DISABLE_WP_CRON` in its
`wp-config.php`, so visits stop starting them. The switch applies at once;
after that, sites are checked every 15 minutes, so a new site gets the job
within 15 minutes. You can change the job's schedule in CloudPanel, unless the
site's domain or path contains `clp`, `root`, `ubuntu` or `www-data`, which
CloudPanel refuses to save in a command. A job deleted there comes back while
the switch is on. A site with a job of its own that runs `wp-cron.php` or
`wp cron event run` for that site's folder or domain keeps it, and gets
`DISABLE_WP_CRON` (making that job's schedule the site's only cron trigger)
with no job of ours; editing our job's command into such a
job makes it yours. Any other command, such as a script of your own, is not
recognized, and the site gets our job beside it. Multisite networks are left
alone.

Turning it off removes the jobs WordPress Tools added and, on those sites,
`DISABLE_WP_CRON`, or nothing would run their scheduled tasks. A site with a
job of its own loses the constant only if WordPress Tools set it. Disabling
WordPress Tools leaves both, and they keep working; turn the switch off first
to remove them. WP-CLI and the site's PHP
command must be installed, as for CLP Varnish Cache.
