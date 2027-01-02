/**
 * A certificate for a site an addon made. Where DNS writes the site's zone, it
 * has one that names no subdomain, so it is asked first, in a process of its
 * own as no addon needs DNS. What it does not answer for gets CloudPanel's own.
 */
import { existsSync } from "node:fs";
import { commandOutput, runCommandAsync } from "./command";
import { log } from "./log";
import { addonConfigFile, CLI_BIN } from "./paths";

/** "pending" is for DNS to go on with by itself: nobody is to ask for a certificate that names the site. */
export type SiteCertificateResult = "issued" | "failed" | "pending";

/** DNS's own waits, for its lock, the provider and the order, end well before. */
const DNS_MS = 12 * 60_000;

async function askDns(command: string, domain: string, hosts: string[], later: boolean): Promise<SiteCertificateResult | "own"> {
  const result = await runCommandAsync(command, ["action", "dns", "new-certificate", `--domain=${domain}`, `--hosts=${hosts.join(",")}`, ...later ? ["--later"] : []], DNS_MS);
  try {
    const { ok, data } = JSON.parse(result.stdout) as { ok: boolean; data?: SiteCertificateResult | "own" };
    if (ok && data) return data;
  } catch { /* said below */ }
  log.warn(`DNS gave no certificate for ${domain}: ${commandOutput(result, 1)}`);
  return "pending";
}

/** `own` asks by CloudPanel's own method. `hosts` is all the site serves. With `later`, DNS orders in its next check. */
export async function giveSiteCertificate(
  domain: string, own: () => boolean | Promise<boolean>, hosts = [domain], { later = false, configFile = addonConfigFile("dns"), command = CLI_BIN } = {},
): Promise<SiteCertificateResult> {
  const answer = existsSync(configFile) ? await askDns(command, domain, hosts, later) : "own";
  return answer !== "own" ? answer : await own() ? "issued" : "failed";
}

/** CloudPanel's own CLI, as root, with a deadline. */
export function clpctlIssue(clpctl: string) {
  return async (domain: string, alternativeNames: string[]): Promise<boolean> => {
    const process = Bun.spawn(
      [clpctl, "lets-encrypt:install:certificate", `--domainName=${domain}`, `--subjectAlternativeName=${alternativeNames.join(",")}`],
      { stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 180_000, env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin" } },
    );
    return await process.exited === 0;
  };
}
