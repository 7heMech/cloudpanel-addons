import { defineAddon } from "../../lib/addon-definition";
import { activateSmtp, deactivateSmtp, executeSmtpAction, runSmtpAction, type SmtpActionOptions } from "./action";
import { handle } from "./app/index";
import { runSmtpSubmit } from "./submit";
import { SMTP_SETUP } from "./setup";

const count = (value: number, word: string) => `${value} ${word}${value === 1 ? "" : "s"}`;

export const SMTP_ADDON = defineAddon({
  name: "smtp",
  title: "SMTP Relay",
  description: "Send each site's mail through a relay profile, with Postfix keeping every site to its own domains.",
  docs: "docs/smtp-relay.md",
  disabling: ["Sites stop sending through your relay profiles, and Postfix gets its earlier settings back. Postfix stays installed."],
  changed: [
    { in: "2.2.0", note: "While sites are routed, Postfix accepts a routed site's sender addresses only through sendmail, not over SMTP. Mail sent over SMTP from such a domain to a mailbox on this server is refused; an app that writes to a local user has to use sendmail." },
  ],
  requiresUnits: ["postfix"],
  targets: [],
  setup: SMTP_SETUP,
  handler: handle,
  action: runSmtpAction,
  // Postfix's sendmail for every site user, holding each to its own domains.
  commands: { "smtp-submit": { run: runSmtpSubmit } },
  deactivate: deactivateSmtp,
  activate: activateSmtp,
  newSites: {
    label: "SMTP relay",
    run: async (options) => {
      const result = await executeSmtpAction(["sync-sites"], (options ?? {}) as SmtpActionOptions) as { joined: number };
      return result.joined ? `${count(result.joined, "new site")} joined the default profile` : null;
    },
  },
  repair: {
    label: "SMTP relay",
    run: async (options) => {
      const result = await executeSmtpAction(["reconcile"], (options ?? {}) as SmtpActionOptions) as { repaired: number; joined: number };
      const done = [
        ...(result.joined ? [`${count(result.joined, "new site")} joined the default profile`] : []),
        ...(result.repaired ? [`${count(result.repaired, "mail setting")} restored`] : []),
      ];
      return done.length ? done.join(", ") : null;
    },
  },
});
