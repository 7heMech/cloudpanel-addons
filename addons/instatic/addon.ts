import { handle } from "./app/index";
import { dropLeftContainers, keepMailBridge, pruneInstaticJobs, queueMoves, retryMail, runInstaticAction, settleSites, sweepUnfinishedCopies } from "./action";
import { runInstaticSupervisor, superviseInstances } from "./docker";
import { pathsFor } from "./instance";
import { runInstaticMailSetup } from "./mail-setup";
import { pruneReleases } from "./release";
import { INSTATIC_TARGETS } from "./inject/targets";
import { syncMailFirewall, withdrawMailBridge } from "./mail-bridge";
import { runInstaticMail } from "./mail";
import { defineAddon } from "../../lib/addon-definition";

export const INSTATIC_ADDON = defineAddon({
  name: "instatic",
  title: "Instatic CMS",
  description: "Instant static site hosting and staging on CloudPanel.",
  docs: "https://github.com/CoreBunch/Instatic",
  disabling: [
    "Instatic sites keep running, but their nightly recovery backups stop and they can no longer send mail through this server. A backup schedule you changed is lost.",
    "To remove a site, delete it in Instatic CMS first.",
  ],
  changed: [
    { in: "2.6.0", note: "Sites run without Docker." },
    { in: "2.5.0", note: "Sites are down for less time during an update, and can send email." },
  ],
  targets: INSTATIC_TARGETS,
  handler: handle,
  action: runInstaticAction,
  commands: {
    "instatic-mail": { root: true, enabledOnly: true, run: runInstaticMail },
    // With the addon disabled too: its sites keep running.
    "instatic-supervise": { root: true, run: runInstaticSupervisor },
    // As the site user, whose database it opens.
    "instatic-mail-setup": { run: runInstaticMailSetup },
  },
  activate: () => {
    keepMailBridge();
    superviseInstances();
    queueMoves();
  },
  deactivate: () => withdrawMailBridge(),
  firewall: { label: "instatic mail", run: () => syncMailFirewall() },
  // A creation job killed part-way stays `running` for ever, and `running` is
  // what blocks a retry for that hostname.
  repair: {
    label: "instatic",
    run: async () => {
      // Not through the verb: the verb prints JSON for the manager, and repair
      // speaks to a person.
      const { removed, stuck } = pruneInstaticJobs();
      keepMailBridge();
      const settled = await settleSites();
      retryMail();
      const migrated = superviseInstances();
      const swept = sweepUnfinishedCopies();
      const moving = queueMoves();
      dropLeftContainers();
      const versions = await pruneReleases(pathsFor());
      return [
        removed || stuck ? `job records: ${removed} expired, ${stuck} marked failed` : "",
        settled ? `${settled} site${settled === 1 ? "" : "s"} put right after an interruption or a deletion in CloudPanel` : "",
        migrated ? `${migrated} container(s) now started again by systemd instead of Docker` : "",
        moving ? `${moving} site${moving === 1 ? "" : "s"} moving off Docker, one after the other` : "",
        versions.length ? `removed Instatic ${versions.join(", ")}, which no site runs` : "",
        swept ? `${swept} unfinished snapshot ${swept === 1 ? "copy" : "copies"} removed` : "",
      ].filter(Boolean).join("; ") || null;
    },
  },
});
