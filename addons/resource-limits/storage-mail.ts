// The one email about a site near its storage. It goes the way account emails
// do, and not at all while those are not set up.
import { tellAdministrators } from "../system-tweaks/action";
import type { NearSite } from "./storage";
import { FULL, gigabytes, usedText } from "./storage-rules";
import type { Words } from "../system-tweaks/account-changes";

const MAX_NAMED = 12;

export function nearSitesNotice(sites: NearSite[]): Words & { title: string } {
  const [first] = sites;
  const share = ({ used, limit }: NearSite) => used >= limit * FULL ? "is full" : `is at ${Math.floor(used / limit * 100)}% of its storage`;
  const one = sites.length === 1;
  const heading = one ? `${first!.domain} ${share(first!)}` : `${sites.length} sites are near or over their storage`;
  const facts: Words["facts"] = one
    ? [["new", `${usedText(first!.used, first!.limit)} used`], ["same", `${gigabytes(first!.databases)} of it in databases`]]
    : sites.slice(0, MAX_NAMED).map((site): Words["facts"][number] => ["new", `${site.domain}: ${usedText(site.used, site.limit)}`]);
  if (sites.length > MAX_NAMED) facts.push(["new", `${sites.length - MAX_NAMED} more`]);
  return {
    title: "Storage nearly full", subject: ["Storage is running out on", ""], heading, about: ["", ""], facts,
    help: {
      ask: "What happens next?",
      steps: ["At 100% no new files can be saved. At 110% nothing can be added to the databases either.", "Delete files or rows, or give more storage under Resource Limits."],
    },
  };
}

/** Returns whether it is on its way. */
export const mailNearSites = (sites: NearSite[]): boolean => tellAdministrators(nearSitesNotice(sites));
