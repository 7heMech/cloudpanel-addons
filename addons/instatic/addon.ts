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
    { in: "2.5.0", note: "Sites come back after a crash, are down for less time during an update, and can send email." },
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
