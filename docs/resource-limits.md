# Resource Limits

Open **Addons → Resource Limits** for categories of PHP workers and storage, and
the server's memory budget. Existing PHP Resources categories and saved System Tweaks memory
choices move here automatically on upgrade.

## PHP workers

Select sites and assign a category, or edit a category to change all its sites.
Lite, Standard and Pro start at 3, 8 and 12 workers per site; adjust them for your
applications. Under **Categories**, choose the default beside **New sites**.
Existing sites stay where they are until you assign them.

PHP's `memory_limit` and `upload_max_filesize` stay in CloudPanel, under PHP
Settings in each site's Settings tab, which also shows the site's current worker
category and limits.

## Storage

Each category has a **Storage (GB)** for a site's files and databases together; 0
is no limit. Lite, Standard and Pro start at 5, 10 and 20. Categories you saved
before an update have none until you set one.

1. Give the categories their storage, and put sites in them. Sites without PHP
   can join too.
2. Switch on **Storage limits** under **Sites**. The files are counted first,
   which can take a few minutes on a big disk. Sites that would be full at once
   are named, and nothing is limited until you agree.

**Sites** then shows what each site uses:

- From 80% it is yellow, and the administrators get one email. It needs a sender
  under [Account emails](system-tweaks.md#account-emails).
- At 100% it can save no new files. Its databases go on working.
- At 110% its databases take no new rows, which ends below 105%. They can still be
  read and emptied.
- At 120% their rows cannot be changed either, until the site is below 115%.
  Where somebody gave a database user more rights than CloudPanel does, the page
  says that the site is not blocked, and why.

Once a site has room again, everything works again within a minute or two,
sometimes five. Raise the limit, or delete files or whole tables. Rows deleted
here and there usually free nothing until an administrator runs
`OPTIMIZE TABLE`, which a blocked site cannot do itself. CloudPanel's own backups
in a site's home and the files of its SSH and FTP users count too.

The limit is for sites that grow or are broken into, not a wall against somebody who
sets out to go around it. What can be put past it is named on the page, such as a
database that is not in CloudPanel: look at that site and delete it.

This works on ext4 without a reboot, and on XFS that is mounted with user quotas.
Elsewhere the switch says why it is not possible. Switching it off takes
everything back. After a server crash a site can show more than it uses, by files
that were being deleted; switching the limits off and on counts again.

## Memory

The **Memory** card in Resource Limits sizes MySQL and Redis from the server's RAM, and decides
what the kernel kills first when memory runs out.

1. Choose a **Memory profile**: **Balanced**, **Database-heavy** or
   **Cache-heavy**. This chooses the sizes; only the MySQL and Redis switches
   below enable them. The bar at the top shows RAM split between the services
   at the profile's sizes and PHP's worst case, and what to change when PHP
   does not fit. Only the profile is saved: the sizes are
   worked out again each time MySQL or Redis starts, so after you resize the
   server they follow its new RAM at the next boot.
2. Switch on **Size MySQL to this server** to replace CloudPanel's fixed MySQL
   values with the profile's buffer pool, connection limit and smaller
   per-connection buffers. It writes `zz-clp-addons-memory.cnf` next to
   CloudPanel's `mysqld.cnf`. A **Working** line under the setting shows
   while it saves and checks the sizes. It never restarts MySQL by itself: the
   card shows **Pending** with a **Restart MySQL** button until the next
   restart. Press it when it suits you; every site loses its database for a few
   seconds while MySQL restarts.

   More connections at once than the limit get *Too many connections*.
3. Switch on **Cap Redis** to limit Redis to the profile's share. When it is
   full, Redis evicts the keys used least recently. It applies at once. Leave
   it off if a site keeps a job queue or other data in Redis it cannot lose.
4. **Protect MySQL and nginx when memory runs out** is on by default. When the
   server runs out of memory, the kernel kills a site's PHP worker, failing one
   request, instead of MySQL or nginx, which would take every site down.
   This protection is independent of the profile and sizing switches.

To turn sizing off, switch off **Size MySQL to this server** and **Cap Redis**.
The budget still counts them at the profile's sizes.
Each service returns to its own configured limits: Redis at once, MySQL at its
next restart. The out-of-memory protection has its own switch.

The budget preview includes each PHP pool's workers × its CloudPanel memory
limit. It is an estimate, not measured usage: PHP extensions and other services
need extra room. Unlimited or unreadable PHP limits leave the remainder unknown.

## Abandoned temp files

While System Tweaks is off, Resource Limits clears the PHP and ImageMagick temp
files timed-out requests leave in `/tmp`, so a box without System Tweaks keeps
that cleanup. See [System Tweaks](system-tweaks.md#abandoned-temp-files).
