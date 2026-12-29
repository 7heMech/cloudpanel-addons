// Which release of the addons administrators are told of, once, and in which words.
import { isPrerelease } from "../../lib/semver";
import { isNewerVersion, type CliUpdateInfo } from "../../lib/update-check";
import type { Fact, Notice, Recipient } from "./account-changes";

export interface Release { version: string; urgent: boolean }

/**
 * The finished release to tell of, given those that were told or installed. An
 * urgent one is told whatever its number, as it can follow a release that was
 * held back again.
 */
export function untoldRelease(update: CliUpdateInfo, known: readonly Release[]): Release | null {
  if (!update.hasUpdate || isPrerelease(update.latest)) return null;
  const release = { version: update.latest, urgent: update.urgent === true };
  const news = release.urgent
    ? !known.some((each) => each.version === release.version && each.urgent)
    : known.every((each) => isNewerVersion(release.version, each.version));
  return news ? release : null;
}

const MAX_KNOWN = 10;
export function withRelease(known: readonly Release[], release: Release): Release[] {
  return [release, ...known.filter(({ version }) => version !== release.version)].slice(0, MAX_KNOWN);
}

export function releaseNotice({ version, urgent }: Release, current: string, to: Recipient[], at: number): Notice {
  return {
    title: `${urgent ? "Urgent update" : "New version"}: ${version}`,
    subject: [`${urgent ? "Urgent update" : "New version"} ${version} of the addons on`, ""],
    heading: urgent ? `Urgent update: CloudPanel Addons ${version}` : `CloudPanel Addons ${version} is out`,
    about: ["", ""],
    facts: [...urgent ? [["new", "Has an urgent fix"] as Fact] : [], ["same", `This server has ${current}`]],
    help: { ask: "How to update", steps: ["In CloudPanel, choose Update at the top. The changelog is next to it.", "Or as root, run clp-addons update."] },
    at,
    to,
  };
}
