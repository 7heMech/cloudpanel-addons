// What changed about CloudPanel's accounts between two looks, and who is told.
// Pure, so every case is a test; see docs/decisions/system-tweaks.md#account-emails.
import type { PanelAccount, PanelEvent } from "./panel-accounts";

export interface AccountMailSwitches {
  /** Passwords and email addresses, to the account's owner. */
  password: boolean;
  /** 2FA and passkeys, to the account's owner. */
  twoFactor: boolean;
  /** Administrators, to the other administrators. */
  admins: boolean;
  /** Sign-ins from a new browser, to the account's owner. */
  signIns: boolean;
}

export const ACCOUNT_MAIL_SWITCHES = ["password", "twoFactor", "admins", "signIns"] as const satisfies readonly (keyof AccountMailSwitches)[];

export interface Passkey { pin: string; name: string }

/** One account as the last look left it. */
export interface KnownAccount {
  user: string;
  email: string;
  admin: boolean;
  password: string;
  twoFactor: string | null;
  timezone: string;
  passkeys: Passkey[];
  /** Addresses it had, which still get its mail until then. */
  former: { address: string; until: number }[];
  /** Browsers it signed in with, and when last. */
  browsers: Record<string, number>;
}
export type KnownAccounts = Record<string, KnownAccount>;

export interface Recipient { address: string; timezone: string; former?: true }

/** An email to write: the same words to everyone it goes to. */
export interface Notice {
  /** Its name in the list on the page. */
  title: string;
  /** The subject, around the panel's name: "Your password on <panel> was changed". */
  subject: [before: string, after: string];
  heading: string;
  rows: [label: string, value: string][];
  at: number;
  advice: string;
  /** Why they get it, before the panel's name. */
  why: string;
  to: Recipient[];
}

const FORMER_MS = 7 * 24 * 3600_000;
const MAX_FORMER = 10;
const MAX_BROWSERS = 50;
const BROWSER_MS = 180 * 24 * 3600_000;

type Change = "password" | "email" | "2fa-on" | "2fa-off" | "2fa-new" | "passkey" | "passkey-gone";
const CHANGES: Record<Change, { of: "password" | "twoFactor"; what: string; happened: string; short: string }> = {
  password: { of: "password", what: "password", happened: "was changed", short: "Password changed" },
  email: { of: "password", what: "email address", happened: "was changed", short: "Email address changed" },
  "2fa-on": { of: "twoFactor", what: "2FA", happened: "was turned on", short: "2FA turned on" },
  "2fa-off": { of: "twoFactor", what: "2FA", happened: "was turned off", short: "2FA turned off" },
  "2fa-new": { of: "twoFactor", what: "2FA", happened: "was set up again", short: "2FA set up again" },
  passkey: { of: "twoFactor", what: "account", happened: "got a new passkey", short: "New passkey" },
  "passkey-gone": { of: "twoFactor", what: "account", happened: "had a passkey removed", short: "Passkey removed" },
};

export const OWNER_ADVICE = "If this was not you, tell your administrator now.";
const ADMIN_OWNER_ADVICE = "If this was not you, set a new password, then check your 2FA, your passkeys and the users in the Admin Area. If you cannot sign in, root can set a password with clpctl user:reset:password.";
const ADMIN_ADVICE = "If nobody you know did this, set new passwords for the administrators and check the users in the Admin Area.";
const NEW_ADMIN_ADVICE = "If nobody you know did this, delete the account in CloudPanel under Admin Area, Users, and set new passwords for the other administrators.";
export const WHY_ADMIN = "You get this because you are an administrator of";
const WHY_OWNER = "You get this because you have an account on";
const WHY_WAS_ADMIN = "You get this because you were an administrator of";
const WHY_FORMER = "You get this because this was the address of an account until a few days ago on";

const isAdmin = (account: PanelAccount) => account.active && account.role === "ROLE_ADMIN";
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** A browser and system without versions, so an update is not a new one. */
export function browserName(agent: string): string {
  const browser = [["Edg", "Edge"], ["OPR/", "Opera"], ["SamsungBrowser/", "Samsung Internet"], ["Firefox/", "Firefox"], ["FxiOS/", "Firefox"],
    ["Chrome/", "Chrome"], ["CriOS/", "Chrome"], ["Safari/", "Safari"]].find(([mark]) => agent.includes(mark!))?.[1] ?? "An unknown browser";
  const system = [["iPhone", "iPhone"], ["iPad", "iPad"], ["Android", "Android"], ["Windows", "Windows"], ["CrOS", "ChromeOS"],
    ["Mac OS X", "macOS"], ["Linux", "Linux"]].find(([mark]) => agent.includes(mark!))?.[1];
  return system ? `${browser} on ${system}` : browser;
}

/** An address that says where a sign-in came from; behind a tunnel or proxy CloudPanel records its own. */
const telling = (address: string) => /^[0-9a-f.:]{3,45}$/i.test(address)
  && !/^(?:127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|::1$|::ffff:|f[cd]|fe80:)/i.test(address);

export function addressesOf(account: KnownAccount, now: number): Recipient[] {
  const { timezone } = account;
  return [
    { address: account.email, timezone },
    ...account.former.filter(({ address, until }) => until > now && !same(address, account.email)).map(({ address }) => ({ address, timezone, former: true as const })),
  ];
}

/** Every administrator of `known` but the ones named, each address once. */
export function administrators(known: KnownAccounts, now: number, except: ReadonlySet<string> = new Set()): Recipient[] {
  return unique(Object.entries(known).flatMap(([id, account]) => account.admin && !except.has(id) ? addressesOf(account, now) : []));
}

function unique(list: Recipient[]): Recipient[] {
  return [...new Map(list.map((recipient) => [recipient.address.toLowerCase(), recipient])).values()];
}

/** What the next look compares with. */
function remember(account: PanelAccount, before: KnownAccount | undefined, passkeys: Passkey[], now: number): KnownAccount {
  const moved = before && before.email && !same(before.email, account.email);
  // One entry an address, or it would get every email twice.
  const former = new Map<string, { address: string; until: number }>();
  for (const each of [...before?.former ?? [], ...moved ? [{ address: before.email, until: now + FORMER_MS }] : []]) former.set(each.address.toLowerCase(), each);
  return {
    user: account.user, email: account.email, admin: isAdmin(account), password: account.password, twoFactor: account.twoFactor,
    timezone: account.timezone,
    passkeys: passkeys.map(({ pin, name }) => ({ pin, name })),
    // The oldest stay: changing the address again and again must not push out the owner's.
    former: [...former.values()].filter(({ until }) => until > now).slice(0, MAX_FORMER),
    browsers: before?.browsers ?? {},
  };
}

const missing = (from: readonly Passkey[], others: readonly Passkey[]) => others.filter((key) => !from.some(({ pin }) => pin === key.pin));

function changesOf(before: KnownAccount, now: PanelAccount, passkeys: Passkey[]): Change[] {
  return [
    ...before.password !== now.password ? ["password" as const] : [],
    ...!same(before.email, now.email) ? ["email" as const] : [],
    ...before.twoFactor === now.twoFactor ? [] : [now.twoFactor === null ? "2fa-off" as const : before.twoFactor === null ? "2fa-on" as const : "2fa-new" as const],
    ...missing(before.passkeys, passkeys).length ? ["passkey" as const] : [],
    ...missing(passkeys, before.passkeys).length ? ["passkey-gone" as const] : [],
  ];
}

export interface Look {
  accounts: PanelAccount[];
  events: PanelEvent[];
  /** The account's passkeys now, or null when they cannot be read, which is no change. */
  passkeys(account: PanelAccount): Passkey[] | null;
  now: number;
}

/** Compares a look with the last one. `known` null is the first: it only remembers, browsers from old sign-ins included. */
export function compareAccounts(known: KnownAccounts | null, look: Look, on: AccountMailSwitches): { known: KnownAccounts; notices: Notice[] } {
  const { now } = look;
  const next: KnownAccounts = {};
  const keys = new Map<string, Passkey[]>();
  for (const account of look.accounts) {
    const id = String(account.id);
    keys.set(id, look.passkeys(account) ?? known?.[id]?.passkeys ?? []);
    next[id] = remember(account, known?.[id], keys.get(id)!, now);
  }
  const notices: Notice[] = [];
  if (known) {
    // Those who were administrators at the last look, one removed since included, and never one just added.
    const told = (except: string) => {
      const list = Object.fromEntries(Object.entries(known).flatMap(([id, before]) => before.admin ? [[id, next[id] ? { ...next[id], admin: true } : before]] : []));
      return administrators(list, now, new Set([except]));
    };
    const at = (account: PanelAccount) => account.updatedAt > now - 3600_000 && account.updatedAt <= now ? account.updatedAt : now;
    const by = (user: string, name: string): [string, string][] => {
      const event = look.events.findLast((candidate) => candidate.name === name && candidate.about === user && candidate.by !== user);
      return event ? [[name === "ADMIN_USER_ADD" ? "Added by" : "Changed by", `${event.by}, in the Admin Area`]] : [];
    };
    for (const account of look.accounts) {
      const id = String(account.id);
      const before = known[id];
      const { user } = account;
      if (isAdmin(account) && !before?.admin) {
        if (on.admins) notices.push({
          title: `New administrator: ${user}`, subject: ["New administrator on", ""], heading: `${user} is now an administrator`,
          rows: [["Email address", account.email], ...by(user, before ? "ADMIN_USER_UPDATE" : "ADMIN_USER_ADD")],
          at: at(account), advice: NEW_ADMIN_ADVICE, why: WHY_ADMIN, to: told(id),
        });
      }
      if (!before) continue;
      if (before.admin && !isAdmin(account)) {
        notices.push(...removed(id, before, account.active ? "Has another role now" : "Switched off", at(account), by(user, "ADMIN_USER_UPDATE")));
      }
      const changes = changesOf(before, account, keys.get(id)!);
      const names = (list: Passkey[]) => list.map((key) => key.name).join(", ");
      const words = (list: Change[], whose: string, who: string): Pick<Notice, "title" | "subject" | "heading" | "rows"> => {
        const one = list.length === 1 ? CHANGES[list[0]!] : { what: "account", happened: "was changed", short: "Account changed" };
        return {
          title: `${one.short}: ${user}`, subject: [`${whose} ${one.what} on`, one.happened], heading: `${whose} ${one.what} ${one.happened}`,
          rows: [
            ...who ? [["Account", who] as [string, string]] : [],
            ...list.length > 1 ? [["Changed", list.map((change) => CHANGES[change].short).join(", ")] as [string, string]] : [],
            ...list.includes("email") ? [["New address", account.email] as [string, string]] : [],
            ...list.includes("passkey") ? [["Passkey", names(missing(before.passkeys, keys.get(id)!))] as [string, string]] : [],
            ...list.includes("passkey-gone") ? [["Removed passkey", names(missing(keys.get(id)!, before.passkeys))] as [string, string]] : [],
            ...by(user, "ADMIN_USER_UPDATE"),
          ],
        };
      };
      const own = changes.filter((change) => on[CHANGES[change].of]);
      if (own.length) {
        const to = addressesOf(next[id]!, now);
        const base = { ...words(own, "Your", user), at: at(account), advice: before.admin ? ADMIN_OWNER_ADVICE : OWNER_ADVICE };
        notices.push({ ...base, why: WHY_OWNER, to: to.filter((each) => !each.former) });
        const former = to.filter((each) => each.former);
        // Told of the change itself even when the list of former addresses is full.
        if (own.includes("email") && before.email && !to.some((each) => same(each.address, before.email))) former.push({ address: before.email, timezone: account.timezone, former: true });
        if (former.length) notices.push({ ...base, why: WHY_FORMER, to: former });
      }
      if (changes.length && before.admin && on.admins) {
        notices.push({ ...words(changes, `${user}'s`, ""), at: at(account), advice: ADMIN_ADVICE, why: WHY_ADMIN, to: told(id) });
      }
    }
    for (const [id, before] of Object.entries(known)) {
      if (!next[id] && before.admin) notices.push(...removed(id, before, "Deleted", now, by(before.user, "ADMIN_USER_DELETE")));
    }
    function removed(id: string, before: KnownAccount, how: string, when: number, who: [string, string][]): Notice[] {
      if (!on.admins) return [];
      const base = { title: `Administrator removed: ${before.user}`, rows: [["Account", how] as [string, string], ...who], at: when };
      return [
        { ...base, subject: ["Administrator removed on", ""], heading: `${before.user} is no longer an administrator`, advice: ADMIN_ADVICE, why: WHY_ADMIN, to: told(id) },
        { ...base, subject: ["You are no longer an administrator of", ""], heading: "You are no longer an administrator", advice: "If you did not expect this, ask the other administrators now.", why: WHY_WAS_ADMIN, to: addressesOf(next[id] ?? before, now) },
      ];
    }
  }
  notices.push(...signIns(known, next, look, on.signIns));
  return { known: next, notices: notices.filter((notice) => notice.to.length > 0) };
}

/** Remembers the browsers of the new sign-ins in `next`, and names those an account that has some had not used. */
function signIns(known: KnownAccounts | null, next: KnownAccounts, { events, now }: Look, on: boolean): Notice[] {
  const notices: Notice[] = [];
  const byUser = new Map(Object.entries(next).map(([id, account]) => [account.user.toLowerCase(), id]));
  for (const event of events) {
    const id = event.name === "LOGIN" ? byUser.get(event.by.toLowerCase()) : undefined;
    if (!id) continue;
    const account = next[id]!;
    const browser = browserName(event.agent);
    const seen = Object.entries(account.browsers).filter(([, last]) => last > now - BROWSER_MS);
    const isNew = !seen.some(([name]) => name === browser);
    account.browsers = Object.fromEntries([...seen.filter(([name]) => name !== browser), [browser, Math.max(event.at, account.browsers[browser] ?? 0)] as [string, number]].slice(-MAX_BROWSERS));
    if (!on || !known?.[id] || !seen.length || !isNew) continue;
    notices.push({
      title: `New browser: ${account.user}`, subject: ["Sign-in from a new browser on", ""], heading: "Sign-in from a new browser",
      rows: [
        ["Account", account.user], ["Browser", browser], ...telling(event.address) ? [["Address", event.address] as [string, string]] : [],
        ...account.twoFactor ? [["2FA", "Not entered yet when this was recorded"] as [string, string]] : [],
      ],
      at: event.at || now, advice: "If this was not you, someone knows your password. Set a new one now.", why: WHY_OWNER, to: addressesOf(account, now),
    });
  }
  return notices;
}
