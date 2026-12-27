import { createAddonAction } from "../../../lib/gateway-client";
import { TWEAKS } from "../registry";
import type { BackupCompressionSettings } from "../backup-compression";
import {
  ACCOUNT_MAIL_GATEWAY_TIMEOUT_MS, BACKUP_COMPRESSION_GATEWAY_TIMEOUT_MS, INSTALL_GATEWAY_TIMEOUT_MS, LOCK_SETTINGS_GATEWAY_TIMEOUT_MS,
  LOGIN_JAILS_GATEWAY_TIMEOUT_MS, PANEL_PHP_GATEWAY_TIMEOUT_MS,
} from "../limits";
import type { SystemTweaksVerbResults } from "../verbs";

type Switching = Extract<(typeof TWEAKS)[number], { switch: unknown }>;
export type SwitchVerb = Switching["switch"]["verb"];

export const SWITCH_VERBS: readonly SwitchVerb[] = TWEAKS.flatMap((tweak) =>
  "switch" in tweak ? [tweak.switch.verb] : [],
);

const SWITCH_VERB_SET = new Set<string>(SWITCH_VERBS);

/** Every on/off switch's verb timeout when it exceeds the gateway default. */
const SWITCH_TIMEOUTS = Object.fromEntries(
  TWEAKS.flatMap((tweak) => "switch" in tweak && "timeout" in tweak.switch ? [[tweak.switch.verb, tweak.switch.timeout] as const] : []),
) as Partial<Record<SwitchVerb, number>>;

const run = createAddonAction<"system-tweaks", SystemTweaksVerbResults>("system-tweaks", {
  timeouts: {
    ...SWITCH_TIMEOUTS,
    "install-updates": INSTALL_GATEWAY_TIMEOUT_MS,
    "set-panel-php": PANEL_PHP_GATEWAY_TIMEOUT_MS,
    "set-login-jails": LOGIN_JAILS_GATEWAY_TIMEOUT_MS,
    "set-account-mail": ACCOUNT_MAIL_GATEWAY_TIMEOUT_MS,
    "set-account-mail-sender": ACCOUNT_MAIL_GATEWAY_TIMEOUT_MS,
    "lock-settings": LOCK_SETTINGS_GATEWAY_TIMEOUT_MS,
    "install-fail2ban": INSTALL_GATEWAY_TIMEOUT_MS,
    "set-backup-compression": BACKUP_COMPRESSION_GATEWAY_TIMEOUT_MS,
  },
});

export function isSwitchVerb(verb: string): verb is SwitchVerb {
  return SWITCH_VERB_SET.has(verb);
}

export const systemTweaksService = {
  setSwitch(verb: SwitchVerb, enabled: boolean) {
    return run(verb, [], JSON.stringify({ enabled }));
  },

  state() {
    return run("state");
  },

  setUpdates(wanted: Record<string, boolean | string>) {
    return run("set-updates", [], JSON.stringify(wanted));
  },

  installUpdates() {
    return run("install-updates");
  },

  setPanelPhp(php: string) {
    return run("set-panel-php", [], JSON.stringify({ php }));
  },

  setLoginJails(wanted: { panel?: boolean; ssh?: boolean }) {
    return run("set-login-jails", [], JSON.stringify(wanted));
  },

  setAccountMail(wanted: Record<string, boolean>) {
    return run("set-account-mail", [], JSON.stringify(wanted));
  },

  /** `user` is who asks, and gets the test. */
  setAccountMailSender(sender: { from: string; profileId: string | null; user: string }) {
    return run("set-account-mail-sender", [], JSON.stringify(sender));
  },

  /** Every lockable switch on, then root's lock; the page comes from its reply. */
  lockSettings() {
    return run("lock-settings");
  },

  installFail2ban() {
    return run("install-fail2ban");
  },

  unban(jail: string, ip: string) {
    return run("unban", [], JSON.stringify({ jail, ip }));
  },

  /** Answers with the saved settings; the page comes from `state()`. */
  setBackupCompression(settings: BackupCompressionSettings) {
    return run("set-backup-compression", [], JSON.stringify(settings));
  },
};
