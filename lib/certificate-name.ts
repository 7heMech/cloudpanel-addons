/**
 * What to call an imported certificate. CloudPanel records only that it was
 * imported, so the certificate it stored is read.
 */
import { X509Certificate } from "node:crypto";

/**
 * "CF Origin" comes first: a browser that reaches the origin directly rejects
 * one, as it does the panel's self-signed placeholder. An authority is named by
 * its organisation, which is shorter than the product in its common name. ""
 * for what cannot be read, which keeps the panel's own word.
 */
export function certificateName(pem: string): string {
  let cert: X509Certificate;
  // Of a chain this takes the first, the site's own.
  try { cert = new X509Certificate(pem); } catch { return ""; }
  const issuer = cert.issuer ?? "";
  if (/cloudflare origin/i.test(issuer)) return "CF Origin";
  const named = (key: string) => new RegExp(`(?:^|\\n| \\+ )${key}=(.*?)(?= \\+ |\\n|$)`).exec(issuer)?.[1]?.replace(/\\(.)/g, "$1").trim();
  return named("O") || named("CN") || "";
}
