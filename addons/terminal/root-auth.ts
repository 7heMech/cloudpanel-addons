import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { failAction } from "../../lib/action";
import { checkProof, DEFAULT_FACTOR_STORAGE, openChallenge, withFactorState, type FactorStorage } from "../security-keys/second-factor";
import { accountPasskeys } from "../security-keys/sign-ins";
import { allowedGrant, type RootAccessPaths } from "./root-access";

export { totp } from "../security-keys/second-factor";
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

/** What the gateway says of the panel session a request came with. */
export interface PanelSessionInfo {
  /** How it signed in: see SESSION_2FA_ENV. */
  proof: string;
  /** A digest of its id, so a challenge or ticket answers only there. */
  binding: string;
  /** When the gateway first saw it signed in, if it said. */
  seen: number | null;
}

/**
 * Root-owned, serialized state: failed attempts survive worker exits and
 * tickets are single use. `consume` returns how the ticket was earned.
 */
export function rootAuth(verb: "options" | "verify" | "consume", user: string, { proof: session, binding, seen }: PanelSessionInfo,
  input: Record<string, unknown>, paths: RootAccessPaths, now = Date.now(), storage: FactorStorage = DEFAULT_FACTOR_STORAGE): unknown {
  if (!/^[a-f0-9]{64}$/.test(binding)) failAction("A verified panel session is required.");
  const grant = allowedGrant(user, paths, session);
  const fingerprint = digest(JSON.stringify(grant));
  // The account's keys while Security Keys is on; a ticket's consumption needs none.
  const accountKeys = () => existsSync(storage.securityKeys) ? accountPasskeys(paths.securityKeys, user, grant.id, paths.rootUid) : [];
  // By pin, not id: the same credential id under another public key is another key.
  const pinned = (key: { pin: string }) => grant.passkeys.includes(key.pin);
  return withFactorState(user, paths.rootUid, now, storage, (state, save) => {
    if (verb === "consume") {
      const id = digest(typeof input.ticket === "string" ? input.ticket : "");
      const ticket = state.tickets[id];
      if (!ticket || ticket.session !== binding || ticket.grant !== fingerprint) failAction("Verify with 2FA or a passkey before opening a root terminal.");
      delete state.tickets[id];
      save();
      return ticket.method;
    }
    if (verb === "options") {
      const challenge = openChallenge(state, binding, "terminal", now);
      save();
      const keys = accountKeys();
      // Someone who signed in with a passkey expects it here, so the prompt says why it is missing.
      const untrusted = keys.some(key => session === `passkey:${key.id}` && !pinned(key));
      return {
        challenge, keys: keys.filter(pinned).map(key => key.id),
        ...untrusted ? { untrusted } : {},
      };
    }
    const method = checkProof(state, save, {
      user, binding, purpose: "terminal", input, seen, panelDb: paths.panelDb,
      securityKeys: paths.securityKeys, uid: paths.rootUid, keys: () => accountKeys().filter(pinned).map(key => key.pin), what: "root verification",
    }, now);
    const ticket = randomBytes(32).toString("base64url");
    state.tickets[digest(ticket)] = { session: binding, expires: now + 60_000, grant: fingerprint, method };
    save();
    return { ticket };
  });
}
