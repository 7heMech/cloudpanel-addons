import { isIP } from "node:net";

/** One spelling per address: compressed lowercase IPv6, and IPv4 for a mapped one. */
export function canonicalIp(address: string): string {
  const plain = normalizeMappedIpv4(address);
  if (isIP(plain) !== 6) return plain;
  try {
    return new URL(`http://[${plain}]/`).hostname.slice(1, -1);
  } catch {
    return plain.toLowerCase();
  }
}

export function normalizeMappedIpv4(address: string): string {
  if (isIP(address) !== 6) return address;
  let host: string;
  try {
    host = new URL(`http://[${address}]/`).hostname;
  } catch {
    return address;
  }
  const mapped = /^\[::ffff:([0-9a-f]+):([0-9a-f]+)\]$/.exec(host);
  if (!mapped) return address;
  const high = Number.parseInt(mapped[1]!, 16);
  const low = Number.parseInt(mapped[2]!, 16);
  return [high >> 8, high & 255, low >> 8, low & 255].join(".");
}
