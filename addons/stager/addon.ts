import { handle } from "./app/index";
import { runStagerAction } from "./action";
import { STAGER_TARGETS } from "./inject/targets";
import { defineAddon } from "../../lib/addon-definition";

export const STAGER_ADDON = defineAddon({
  name: "stager",
  title: "Stager",
  description: "Create staging copies of WordPress, PHP, static, and Instatic sites.",
  disabling: ["Staging sites stay. To remove one, delete it in CloudPanel, or an Instatic copy in Instatic CMS."],
  changed: [
    { in: "2.2.0", note: "A clone or promote is refused when it would leave less than 5% of the disk, or less than 512 MB, free. A promote is also refused when links in the two sites would make it lose the live site's uploads or configuration." },
    { in: "2.2.0", note: "Administrators can now delegate per-site Read or Site Write Stager access to Site Managers under Addons -> Access (defaults to Off; CloudPanel Users cannot be granted Stager access, cloning or promoting an Instatic site also needs Instatic Site Write, and the fleet list remains administrator-only)." },
    { in: "2.2.0", note: "Staging copies keep their source's root directory (such as public for Laravel) and Varnish backend, and no longer log into the live site's folder. Repair fixes copies earlier versions made." },
    { in: "2.2.0", note: "A clone now asks PHP and WP-CLI which database the staging copy uses. If it is not the copy's own, for example because an included file sets it, the clone fails and is removed, and the job says what to change. Laravel's cached configuration is left out of clones and promotes; run php artisan config:cache afterwards if you use it." },
    { in: "2.1.3", note: "A clone or promote copies only the files the source site's user can read." },
    { in: "2.0.0", note: "Staging copies no longer send mail." },
  ],
  targets: STAGER_TARGETS,
  handler: handle,
  action: runStagerAction,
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
