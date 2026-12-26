import { handle } from "./app/index";
import { runStagerAction } from "./action";
import { syncCopyMail } from "./mail";
import { STAGER_TARGETS } from "./inject/targets";
import { defineAddon } from "../../lib/addon-definition";
import { log } from "../../lib/log";
import { refusedLogins } from "../../lib/mail-hold";

export const STAGER_ADDON = defineAddon({
  name: "stager",
  title: "Stager",
  description: "Create staging copies of WordPress, PHP, static, and Instatic sites.",
  disabling: ["Staging sites stay, and mail held from them stays held. To remove one, delete it in CloudPanel, or an Instatic copy in Instatic CMS."],
  changed: [
    { in: "2.5.0", note: "New copies hold their mail, and cloning checks disk space and the database first." },
    { in: "2.1.3", note: "A clone or promote copies only the files the source site's user can read." },
    { in: "2.0.0", note: "While SMTP Relay is enabled, new staging copies no longer send mail through PHP's mail() or sendmail." },
  ],
  targets: STAGER_TARGETS,
  handler: handle,
  action: runStagerAction,
  // Kept, because a disabled Stager must not let the copies it made write to real customers.
  deactivate: () => {
    const logins = refusedLogins();
    if (logins.length) log.warn(`this server still refuses mail from these staging copies' logins; enable Stager to let one send: ${logins.join(", ")}`);
  },
  // Deleting a site wakes this too, so its login's refusal is gone before another site can get that login.
  newSites: { label: "staging copies' mail", run: async () => { await syncCopyMail({}); return null; } },
  // A clone killed by an OOM, a `systemctl stop` or a reboot leaves its target
  // stuck `running` for ever, and only prune clears that.
  repair: {
    label: "stager (prune)",
    run: async (options) => {
      const code = await runStagerAction(["prune"], { ...(options ?? {}), emitReply: false });
      if (code !== 0) throw new Error(`prune returned exit code ${code}`);
      return null;
    },
  },
});
