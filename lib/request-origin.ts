// What a request shows of how it reached the panel; read by Setup and Firewall's Panel access.
const FQDN_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

/** A hostname `proxyHostFromRequest` could have returned, for the web server to hand root. */
export function validProxyHost(host: string): boolean {
  return FQDN_RE.test(host) && !/^\d+(?:\.\d+){3}$/.test(host) && host !== "localhost";
}

/**
 * Extracts a standard-port HTTPS hostname from a request arriving through an
 * external tunnel or reverse proxy (such as Cloudflare Tunnel). Direct access
 * on port 8443, IP literals, localhost and plain HTTP return null.
 */
export function proxyHostFromRequest(req: Request): string | null {
  const rawHost = (req.headers.get("x-forwarded-host") || req.headers.get("host") || "").split(",")[0]!.trim().toLowerCase();
  const host = rawHost.endsWith(":443") ? rawHost.slice(0, -4) : rawHost;
  if (!host || host.includes(":") || host === "localhost" || /^\d+(?:\.\d+){3}$/.test(host) || !FQDN_RE.test(host)) {
    return null;
  }
  const proto = (req.headers.get("x-forwarded-proto") || "").split(",")[0]!.trim().toLowerCase();
  if (proto && proto !== "https") return null;
  const cfVisitor = req.headers.get("cf-visitor") || "";
  const isHttps = proto === "https" || cfVisitor.includes('"https"') || Boolean(req.headers.get("cf-ray"));
  return isHttps ? host : null;
}
