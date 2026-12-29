// Which release of the addons administrators are told of, once, and in which words.
import { isPrerelease } from "../../lib/semver";
import { isNewerVersion, type CliUpdateInfo } from "../../lib/update-check";
import type { Fact, Notice, Recipient } from "./account-changes";

export interface Release { version: string; urgent: boolean }

/** The finished release that is out and was not told yet, or was told before it was marked urgent. */
export function untoldRelease(update: CliUpdateInfo | null, told: Release | undefined): Release | null {
  if (!update?.hasUpdate || isPrerelease(update.latest)) return null;
  const release = { version: update.latest, urgent: update.urgent === true };
  const news = !told || isNewerVersion(release.version, told.version) || (release.version === told.version && release.urgent && !told.urgent);
  return news ? release : null;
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
