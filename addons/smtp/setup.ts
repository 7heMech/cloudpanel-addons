import type { SetupCheck, SetupStep } from "../../lib/addon-definition";
import { named } from "../../lib/named";
import { smtpSetupState, unassignedSites } from "./action";

type SmtpSetupState = ReturnType<typeof smtpSetupState>;

export function relayCheck(state: SmtpSetupState): SetupCheck {
  return state.relays.length
    ? { state: "done", reason: `Relay: ${state.relays.join(", ")}` }
    : { state: "todo", reason: "Sites send mail straight from this server" };
}

export function newSiteMailCheck(state: SmtpSetupState): SetupCheck {
  if (!state.relays.length) return { state: "na", reason: "Needs a relay first" };
  if (state.defaultProfile?.relays) return { state: "done", reason: `New sites send through ${state.defaultProfile.name}` };
  return { state: "todo", reason: state.defaultProfile ? `New sites join ${state.defaultProfile.name}, which does not relay` : "New sites join no profile" };
}

export function existingSitesCheck({ total, direct }: ReturnType<typeof unassignedSites>): SetupCheck {
  if (!total) return { state: "na", reason: "No sites yet" };
  if (!direct.length) return { state: "done", reason: "Every site is in a mail profile" };
  return { state: "todo", reason: `${named(direct)} ${direct.length === 1 ? "sends" : "send"} straight from this server` };
}

export const SMTP_SETUP: SetupStep[] = [
  {
    id: "smtp-relay", title: "Connect a mail service", href: "/addons/smtp/",
    why: "Routes transactional mail through a real SMTP relay instead of sending directly from the server IP.",
    check: () => relayCheck(smtpSetupState()),
  },
  {
    id: "smtp-new-sites", title: "Mail service for new sites", href: "/addons/smtp/#smtp-profiles",
    requires: ["smtp-relay"],
    why: "Enrolls newly created sites into a default mail relay profile automatically.",
    check: () => newSiteMailCheck(smtpSetupState()),
  },
  {
    id: "smtp-sites", title: "Switch your existing sites over", href: "/addons/smtp/#sites",
    requires: ["smtp-relay"],
    why: "Sites you already have keep sending straight from this server until you pick the mail service in their Mail column.",
    check: () => existingSitesCheck(unassignedSites()),
  },
];
