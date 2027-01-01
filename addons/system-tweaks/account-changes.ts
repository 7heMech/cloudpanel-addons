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
  /** A new release of the addons, to administrators. */
  updates: boolean;
}

export const ACCOUNT_MAIL_SWITCHES = ["password", "twoFactor", "admins", "signIns", "updates"] as const satisfies readonly (keyof AccountMailSwitches)[];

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

/** new: changed just now. same: as before. gone: switched off or removed just now. none: was not there before either. */
export type Fact = [state: "new" | "same" | "gone" | "none", words: string];

/** Where, and what to do there; `press` is the button's name within `text`, and `command` is typed as it is. */
export type Way = { where: string } & ({ text: string; press: string } | { command: string });

/** What an email says; the same words to everyone it goes to. */
export interface Words {
  /** The subject, around the panel's name: "Your password on <panel> was changed". */
  subject: [before: string, after: string];
  heading: string;
  /** The line under the heading, such as "anna, changed by leo"; empty for none. The panel stands beside the logo. */
  about: string;
  facts: Fact[];
  /** What to do when it should not have happened. */
  help?: { ask: string; steps: string[]; aside?: string };
  /** Why somebody gets it who would not expect to. */
  note?: string;
  /** In place of the facts and the help: one version and the next, and the ways to get there. */
  release?: { from: string; to: string; urgent: boolean; ways: Way[] };
}

export interface Notice extends Words {
  /** Its name in the list on the page. */
  title: string;
  at: number;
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

export const ADMIN_HELP = { ask: "Not planned?", steps: ["Set new passwords for the administrators.", "Check the users in the Admin Area."] };
const NEW_ADMIN_HELP = { ask: "Not planned?", steps: ["Delete the account in the Admin Area, under Users.", "Set new passwords for the other administrators."] };
const FORMER_NOTE = "This account had this address until recently.";
const MAX_NAMED = 3;

function ownerHelp(admin: boolean, changes: readonly Change[]): Words["help"] {
  if (!admin) return { ask: "Not you?", steps: ["Tell your administrator now."] };
  return {
    ask: "Not you?",
    steps: [
      "Set a new password.",
      ...changes.includes("email") ? ["Change the email address back."] : [],
      changes.includes("2fa-off") ? "Turn 2FA on again and check your passkeys." : "Check your 2FA and passkeys.",
      "Check the users in the Admin Area.",
    ],
    aside: "No access? As root, run clpctl user:reset:password.",
  };
}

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

/** Where one had an address that another has now, it counts as the other's. */
function unique(list: Recipient[]): Recipient[] {
  const current = new Set(list.filter(({ former }) => !former).map(({ address }) => address.toLowerCase()));
  return [...new Map(list.filter(({ address, former }) => !former || !current.has(address.toLowerCase())).map((recipient) => [recipient.address.toLowerCase(), recipient])).values()];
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

/** The account after `told`: what changed, and what did not. Left out are a change that is not told, as its switch is off, and passkeys that were not `read`. */
function factsOf(told: readonly Change[], all: readonly Change[], before: KnownAccount, now: PanelAccount, passkeys: Passkey[], read: boolean): Fact[] {
  const quiet = (...changes: Change[]) => changes.some((change) => all.includes(change) && !told.includes(change));
  const names = (list: Passkey[]) => list.map((key) => key.name).join(", ");
  const kept = passkeys.length - missing(before.passkeys, passkeys).length;
  return [
    ...told.includes("password") ? [["new", "New password"] as Fact] : quiet("password") ? [] : [["same", "Same password"] as Fact],
    ...told.includes("email") ? [["new", `New address, ${now.email}`] as Fact] : [],
    ...told.includes("2fa-on") ? [["new", "2FA on"] as Fact] : told.includes("2fa-new") ? [["new", "2FA set up again"] as Fact]
      : told.includes("2fa-off") ? [["gone", "2FA off"] as Fact] : quiet("2fa-on", "2fa-new", "2fa-off") ? []
        : [now.twoFactor === null ? ["none", "No 2FA"] as Fact : ["same", "2FA still on"] as Fact],
    ...told.includes("passkey") ? [["new", `New passkey, ${names(missing(before.passkeys, passkeys))}`] as Fact] : [],
    ...told.includes("passkey-gone") ? [["gone", `Passkey removed, ${names(missing(passkeys, before.passkeys))}`] as Fact] : [],
    // Not "still works": Security Keys can be off, or refuse one.
    ...kept && read && !quiet("passkey", "passkey-gone") ? [["same", `${kept} passkey${kept === 1 ? "" : "s"} as before`] as Fact] : [],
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
  const unread = new Set<string>();
  for (const account of look.accounts) {
    const id = String(account.id);
    const passkeys = look.passkeys(account);
    if (!passkeys) unread.add(id);
    keys.set(id, passkeys ?? known?.[id]?.passkeys ?? []);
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
    const by = (user: string, name: string): string =>
      look.events.findLast((candidate) => candidate.name === name && candidate.about === user && candidate.by !== user)?.by ?? "";
    const line = (done: string, who: string): string => who && `${done} by ${who}`;
    const others = (what: string, except?: string): Fact => {
      const names = look.accounts.filter((account) => isAdmin(account) && String(account.id) !== except).map(({ user }) => user);
      return ["same", `${names.length} ${what}${names.length === 1 ? "" : "s"}${names.length && names.length <= MAX_NAMED ? `: ${names.join(", ")}` : ""}`];
    };
    for (const account of look.accounts) {
      const id = String(account.id);
      const before = known[id];
      const { user } = account;
      if (isAdmin(account) && !before?.admin) {
        if (on.admins) notices.push({
          title: `New administrator: ${user}`, subject: ["New administrator on", ""], heading: `${user} is now an administrator`,
          about: before ? line("Changed", by(user, "ADMIN_USER_UPDATE")) : line("Added", by(user, "ADMIN_USER_ADD")), facts: [["new", account.email], others("other administrator", id)],
          help: NEW_ADMIN_HELP, at: at(account), to: told(id),
        });
      }
      if (!before) continue;
      if (before.admin && !isAdmin(account)) {
        notices.push(...removed(id, before, account.active ? "Has another role now" : "Switched off", at(account), line("Changed", by(user, "ADMIN_USER_UPDATE"))));
      }
      const changes = changesOf(before, account, keys.get(id)!);
      const words = (list: Change[], whose: string): Omit<Notice, "at" | "to"> => {
        const one = list.length === 1 ? CHANGES[list[0]!] : null;
        const several = `${list.length} changes to ${whose === "Your" ? "your" : whose} account`;
        const who = by(user, "ADMIN_USER_UPDATE");
        return {
          title: `${one ? one.short : `${list.length} changes`}: ${user}`,
          subject: one ? [`${whose} ${one.what} on`, one.happened] : [`${several} on`, ""], heading: one ? `${whose} ${one.what} ${one.happened}` : several,
          about: who ? `${user}, changed by ${who}` : user,
          facts: factsOf(list, changes, before, account, keys.get(id)!, !unread.has(id)),
        };
      };
      const own = changes.filter((change) => on[CHANGES[change].of]);
      if (own.length) {
        const to = addressesOf(next[id]!, now);
        const base = { ...words(own, "Your"), help: ownerHelp(before.admin, own), at: at(account) };
        notices.push({ ...base, to: to.filter((each) => !each.former) });
        const former = to.filter((each) => each.former);
        // Told of the change itself even when the list of former addresses is full.
        if (own.includes("email") && before.email && !to.some((each) => same(each.address, before.email))) former.push({ address: before.email, timezone: account.timezone, former: true });
        if (former.length) notices.push({ ...base, note: FORMER_NOTE, to: former });
      }
      if (changes.length && before.admin && on.admins) {
        notices.push({ ...words(changes, `${user}'s`), help: ADMIN_HELP, at: at(account), to: told(id) });
      }
    }
    for (const [id, before] of Object.entries(known)) {
      if (!next[id] && before.admin) notices.push(...removed(id, before, "Deleted", now, line("Deleted", by(before.user, "ADMIN_USER_DELETE"))));
    }
    function removed(id: string, before: KnownAccount, how: string, when: number, about: string): Notice[] {
      if (!on.admins) return [];
      const base = { title: `Administrator removed: ${before.user}`, about, at: when };
      const gone: Fact = ["gone", how];
      return [
        { ...base, subject: ["Administrator removed on", ""], heading: `${before.user} is no longer an administrator`, facts: [gone, others("administrator")], help: ADMIN_HELP, to: told(id) },
        {
          ...base, subject: ["You are no longer an administrator of", ""], heading: "You are no longer an administrator", facts: [gone],
          help: { ask: "Not expected?", steps: ["Ask the other administrators now."] }, to: addressesOf(next[id] ?? before, now),
        },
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
      about: account.user,
      facts: [
        ["new", telling(event.address) ? `${browser}, ${event.address}` : browser],
        ...account.twoFactor ? [["none", "2FA code not entered yet"] as Fact] : [],
      ],
      help: { ask: "Not you?", steps: ["Someone knows your password. Set a new one now."] }, at: event.at || now, to: addressesOf(account, now),
    });
  }
  return notices;
}
