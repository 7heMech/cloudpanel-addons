import { handle } from "./app/index";
import { pruneInstaticJobs, runInstaticAction, runInstaticSupervisor, superviseInstances, sweepUnfinishedCopies } from "./action";
import { INSTATIC_TARGETS } from "./inject/targets";
import { ensureMailBridge, mailGateway, syncMailFirewall, withdrawMailBridge } from "./mail-bridge";
import { runInstaticMail } from "./mail";
import { defineAddon } from "../../lib/addon-definition";
import { errorMessage } from "../../lib/errors";
import { log } from "../../lib/log";

/** Once a container has made the network. A failure leaves sites running and is reported, as on a container start. */
function keepMailBridge(): void {
  try {
    if (mailGateway()) ensureMailBridge();
  } catch (error) {
    log.warn(`Instatic mail cannot reach the server: ${errorMessage(error)}`);
  }
}

export const INSTATIC_ADDON = defineAddon({
  name: "instatic",
  title: "Instatic CMS",
  description: "Instant static site hosting and staging on CloudPanel.",
  docs: "https://github.com/CoreBunch/Instatic",
  disabling: [
    "Instatic sites keep running, but their nightly recovery backups stop and they can no longer send mail through this server. A backup schedule you changed is lost.",
    "To remove a site, delete it in Instatic CMS first. Docker stays installed.",
  ],
  changed: [
    { in: "2.2.0", note: "Instatic access for Site Managers and Users is now managed under Addons -> Access (Site Managers keep Site Write by default; Users start Off and can never create or delete Instatic sites)." },
    { in: "2.2.0", note: "systemd now starts Instatic containers again after a crash or a reboot, one clp-instatic@<domain> unit per site, instead of Docker. Stop a site from the panel or with clp-addons: one stopped with docker stop comes back. A site whose data or uploads folder is a link no longer starts." },
    { in: "2.2.0", note: "Instatic sites send email through the server's Postfix, and so through SMTP Relay. A site whose Instatic has email and no mail setup of its own gets an SMTP connector for it, sending as noreply@ its domain, when it is next created, updated or recreated." },
    { in: "2.2.0", note: "Updating an Instatic site keeps it down only while its database is copied and the new version starts, not while its uploads are. The first update of a site whose files are still in /var/lib/clp-addons is the exception: they move to the site's home while it is down. Updates started in the panel run one after another. The snapshot each keeps in /var/lib/clp-addons/instatic/<domain>/snapshots is now a folder instead of a .tar.gz. An update or snapshot is refused when it would leave less than 5% of the disk, or less than 512 MB, free." },
  ],
  requiresUnits: ["docker"],
  targets: INSTATIC_TARGETS,
  handler: handle,
  action: runInstaticAction,
  commands: {
    "instatic-mail": { root: true, enabledOnly: true, run: runInstaticMail },
    // With the addon disabled too: its sites keep running.
    "instatic-supervise": { root: true, run: runInstaticSupervisor },
  },
  // The network exists once a container has been started on it.
  activate: () => {
    keepMailBridge();
    superviseInstances();
  },
  deactivate: () => withdrawMailBridge(),
  firewall: { label: "instatic mail", run: () => syncMailFirewall() },
  // A creation job killed part-way stays `running` for ever, and `running` is
  // what blocks a retry for that hostname.
  repair: {
    label: "instatic",
    run: () => {
      // Not through the verb: the verb prints JSON for the manager, and repair
      // speaks to a person.
      const { removed, stuck } = pruneInstaticJobs();
      keepMailBridge();
      const migrated = superviseInstances();
      const swept = sweepUnfinishedCopies();
      return [
        removed || stuck ? `job records: ${removed} expired, ${stuck} marked failed` : "",
        migrated ? `${migrated} container(s) now started again by systemd instead of Docker` : "",
        swept ? `${swept} unfinished snapshot ${swept === 1 ? "copy" : "copies"} removed` : "",
      ].filter(Boolean).join("; ") || null;
    },
  },
});
