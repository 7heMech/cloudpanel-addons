/**
 * One certificate from Let's Encrypt by DNS-01, from the order to the key and
 * chain. How records are written and looked up is the caller's, and so is
 * installing what comes back.
 */
import { createPrivateKey } from "node:crypto";
import { failAction } from "../../lib/action";
import { acquireFileLock } from "../../lib/file-lock";
import { readState, writeState } from "../../lib/root-state";
import { AcmeClient, AcmeError, type Challenge, type ClientOptions, type Clock, CLOCK, unlessStopped } from "./acme";
import { type Certificate, certificateNames, keyPem, newKey, readChain, signingRequest } from "./acme-certificate";

/** One value of a TXT record set, which can hold others that are not ours. */
export interface ChallengeTxt { name: string; value: string }

/** Each has to stop, and write nothing more, once `signal` aborts. */
export interface ChallengeDns {
  /** Adds the values beside what is at their names, which can be one name for two of them. */
  write(records: ChallengeTxt[], signal: AbortSignal): Promise<void>;
  /** Removes these values alone. One that is not there is no error, but a zone that cannot be reached is. */
  remove(records: ChallengeTxt[], signal: AbortSignal): Promise<void>;
  /**
   * Null once each of the zone's authoritative nameservers answers with all of
   * them, else what is still missing, for the error if it stays so. Throws only
   * for what waiting does not change, which ends the order.
   */
  missing(records: ChallengeTxt[], signal: AbortSignal): Promise<string | null>;
}

interface Noted extends ChallengeTxt { at: number }

/** What may still be in DNS. It has to outlive the process. */
export interface CleanupList {
  /** Changes the list, without another process changing it meanwhile, and returns it. */
  update(change: (records: Noted[]) => Noted[]): Promise<Noted[]>;
}

/** A damaged file counts as empty, so it stops no certificate; one that root should not trust is refused. */
export function cleanupFile(path: string, uid: number, lockFile: string): CleanupList {
  return {
    async update(change) {
      const lock = await acquireFileLock(lockFile, 10, "another certificate order keeps the list of TXT records busy");
      try {
        const saved = readState<unknown>(path, uid, () => [], () => []);
        const records = change(Array.isArray(saved) ? saved.filter((entry) => typeof entry?.name === "string" && typeof entry.value === "string") : []);
        writeState(path, records, uid);
        return records;
      } finally {
        lock.release();
      }
    },
  };
}

/** For a whole order, whatever it waits for. */
const ORDER_MS = 15 * 60_000;
/** For removing records, which also happens after an order was stopped. */
const CLEANUP_MS = 60_000;

const isIn = (records: ChallengeTxt[]) => ({ name, value }: ChallengeTxt) => records.some((record) => record.name === name && record.value === value);

/** Removes records and takes them off the list. Returns those that could not be removed, which stay on it. */
async function removeRecords(records: ChallengeTxt[], dns: ChallengeDns, cleanup: CleanupList, clock: Clock): Promise<ChallengeTxt[]> {
  const signal = clock.limit(CLEANUP_MS);
  const names = [...new Set(records.map(({ name }) => name))];
  const failed = (await Promise.all(names.map(async (name) => {
    const here = records.filter((record) => record.name === name);
    return unlessStopped(signal, () => dns.remove(here, signal)).then(() => [], () => here);
  }))).flat();
  await cleanup.update((noted) => noted.filter((record) => !isIn(records)(record) || isIn(failed)(record)));
  return failed;
}

/**
 * Removes what runs that died left in DNS. Orders under way keep theirs: none
 * lasts as long as what this takes away is old. Returns what could not be removed.
 */
export async function removeLeftovers(dns: ChallengeDns, cleanup: CleanupList, clock: Clock = CLOCK): Promise<ChallengeTxt[]> {
  const noted = await cleanup.update((records) => records);
  const old = noted.filter(({ at }) => !(Math.abs(clock.now() - at) < ORDER_MS + CLEANUP_MS));
  return old.length ? removeRecords(old.map(({ name, value }) => ({ name, value })), dns, cleanup, clock) : [];
}

/** What gets the certificate of an order that was finalized, should the run end before it is installed. */
export interface Unfinished { key: string; order: string }

export interface IssueOptions extends Omit<ClientOptions, "signal"> {
  names: string[];
  dns: ChallengeDns;
  cleanup: CleanupList;
  /** Keeps an order with its private key, for root alone, until its certificate is installed. */
  save(unfinished: Unfinished): void | Promise<void>;
  /** What `save` was given by an earlier run for the same names. An order that came to nothing is made anew. */
  resume?: Unfinished;
  /** The `id` of the certificate this one renews. */
  replaces?: string;
  signal?: AbortSignal;
  /** Called with what is waited for. */
  onStep?: (step: string) => void;
}

export interface Issued extends Certificate {
  key: string;
  names: string[];
  /** Records that could not be removed, and wait for `removeLeftovers`. */
  left: ChallengeTxt[];
}

/** One run: its client, and what ends it. */
interface Run { client: AcmeClient; signal: AbortSignal; clock: Clock; step: (step: string) => void }

/**
 * Gets a certificate for `names` with a new key, within a quarter of an hour.
 * Whatever happens, its TXT records are removed, or stay on the list.
 */
export async function issueCertificate(options: IssueOptions): Promise<Issued> {
  const { clock = CLOCK, onStep, signal: stop } = options;
  const names = certificateNames(options.names);
  const limit = clock.limit(ORDER_MS);
  const signal = stop ? AbortSignal.any([stop, limit]) : limit;
  let current = "";
  const step = (next: string) => {
    current = next;
    onStep?.(next);
  };
  try {
    return await issue({ client: new AcmeClient({ ...options, signal }), signal, clock, step }, names, options);
  } catch (error) {
    const timedOut = (limit.aborted && error === limit.reason) || (stop?.aborted && error === stop.reason && stop.reason?.name === "TimeoutError");
    if (!timedOut) throw error;
    failAction(`${current} did not finish in time`);
  }
}

async function issue(run: Run, names: string[], { dns, cleanup, save, resume, replaces }: IssueOptions): Promise<Issued> {
  const resumed = resume && await finish(run, names, resume).catch((error) => {
    // What may work in a moment is not given up for a new order, which would count against the limits.
    if (run.signal.aborted || (error instanceof AcmeError && error.passing)) throw error;
  });
  if (resumed) return { ...resumed, left: [] };
  run.step("the order");
  const order = await run.client.order(names, replaces);
  const challenges = await run.client.challenges(order, names);
  const left = challenges.length ? await prove(run, challenges, dns, cleanup) : [];
  const unfinished = { key: keyPem(newKey()), order: order.url };
  await save(unfinished);
  return { ...await finish(run, names, unfinished), left };
}

async function finish({ client, step }: Run, names: string[], { key: pem, order }: Unfinished): Promise<Omit<Issued, "left">> {
  step("the certificate");
  const key = createPrivateKey(pem);
  return { ...readChain(await client.certificate(order, signingRequest(key, names)), key, names), key: pem, names };
}

async function prove(run: Run, challenges: Challenge[], dns: ChallengeDns, cleanup: CleanupList): Promise<ChallengeTxt[]> {
  const { client, clock, signal, step } = run;
  const records = challenges.map(({ domain, value }) => ({ name: `_acme-challenge.${domain}`, value }));
  let left = records;
  // Noted first, so that a run that dies from here on leaves nothing behind unnoticed.
  await cleanup.update((noted) => [...noted.filter((record) => !isIn(records)(record)), ...records.map((record) => ({ ...record, at: clock.now() }))]);
  try {
    step("writing the TXT records");
    await unlessStopped(signal, () => dns.write(records, signal));
    await untilVisible(run, records, dns);
    for (const challenge of challenges) {
      step(`the check of ${challenge.domain}`);
      await client.prove(challenge);
    }
  } finally {
    // A failure here must neither hide the order's own nor lose its certificate.
    left = await removeRecords(records, dns, cleanup, clock).catch(() => records);
  }
  return left;
}

async function untilVisible({ clock, signal, step }: Run, records: ChallengeTxt[], dns: ChallengeDns): Promise<void> {
  const names = [...new Set(records.map(({ name }) => name))].join(", ");
  step(`the wait for ${names} at every nameserver`);
  for (let pause = 2_000; ; pause = Math.min(pause * 2, 30_000)) {
    const missing = await unlessStopped(signal, () => dns.missing(records, signal));
    if (missing === null) return;
    step(`the wait for ${names} at every nameserver (${missing})`);
    await unlessStopped(signal, () => clock.sleep(pause));
  }
}
