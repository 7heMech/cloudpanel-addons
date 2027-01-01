/**
 * One certificate from Let's Encrypt by DNS-01, from the order to the key and
 * chain. How records are written and looked up is the caller's, and so is
 * installing what comes back.
 */
import { failAction } from "../../lib/action";
import { errorMessage } from "../../lib/errors";
import { readState, writeState } from "../../lib/root-state";
import type { AcmeClient } from "./acme";
import { type Certificate, certificateNames, keyPem, newKey, readChain, signingRequest } from "./acme-certificate";

/** One value of a TXT record set, which can hold others that are not ours. */
export interface ChallengeTxt { name: string; value: string }

export interface ChallengeDns {
  /** Adds the values beside what is at their names, which can be one name for two of them. */
  write(records: ChallengeTxt[]): Promise<void>;
  /** Removes these values alone. One that is not there is no error. */
  remove(records: ChallengeTxt[]): Promise<void>;
  /** Whether each of the zone's authoritative nameservers now answers with all of them. */
  visible(records: ChallengeTxt[]): Promise<boolean>;
}

/** What may still be in DNS. It has to outlive the process, and be used by one order at a time. */
export interface CleanupList {
  load(): ChallengeTxt[];
  save(records: ChallengeTxt[]): void;
}

export function cleanupFile(path: string, uid: number): CleanupList {
  return { load: () => readState<ChallengeTxt[]>(path, uid, () => []), save: (records) => writeState(path, records, uid) };
}

const DNS_MS = 10 * 60_000;
const DNS_PAUSE = 5_000;

/** Removes what this or an earlier run left. What cannot be removed stays on the list, without keeping other names there. */
export async function removeLeftovers(dns: ChallengeDns, list: CleanupList): Promise<void> {
  for (const name of new Set(list.load().map((record) => record.name))) {
    try {
      await dns.remove(list.load().filter((record) => record.name === name));
      list.save(list.load().filter((record) => record.name !== name));
    } catch { /* the next run tries again */ }
  }
}

async function untilVisible(dns: ChallengeDns, records: ChallengeTxt[], { now, sleep }: AcmeClient["clock"]): Promise<void> {
  const end = now() + DNS_MS;
  for (;;) {
    let reason = "";
    try {
      if (await dns.visible(records)) return;
    } catch (error) {
      reason = ` (${errorMessage(error)})`;
    }
    if (now() + DNS_PAUSE > end) {
      const names = [...new Set(records.map((record) => record.name))].join(", ");
      failAction(`the TXT records at ${names} did not show at every nameserver within ${DNS_MS / 60_000} minutes${reason}`);
    }
    await sleep(DNS_PAUSE);
  }
}

export interface Issued extends Certificate { key: string; names: string[] }

/**
 * Orders a certificate for `names` with a new key. Whatever happens, the TXT
 * records are removed, or stay on `list` for the next run.
 */
export async function issueCertificate(
  client: AcmeClient, names: string[], dns: ChallengeDns, list: CleanupList, replaces?: string,
): Promise<Issued> {
  const wanted = certificateNames(names);
  await removeLeftovers(dns, list);
  const order = await client.order(wanted, replaces);
  const challenges = await client.challenges(order, wanted);
  try {
    if (challenges.length) {
      const records = challenges.map(({ name, value }) => ({ name, value }));
      // Noted first, so that a run that dies from here on leaves nothing behind unnoticed.
      list.save([...list.load(), ...records]);
      await dns.write(records);
      await untilVisible(dns, records, client.clock);
      await client.prove(challenges);
    }
    const key = newKey();
    const chain = await client.finalize(order, signingRequest(key, wanted));
    return { ...readChain(chain, key, wanted), key: keyPem(key), names: wanted };
  } finally {
    // A failure here must neither hide the order's own nor lose its certificate.
    await removeLeftovers(dns, list).catch(() => {});
  }
}
