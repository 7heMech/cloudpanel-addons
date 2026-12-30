/** Who has which end of a TCP connection on this server, as /proc/net/tcp says. */
import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface Socket { local: string; remote: string; state: "listening" | "open" | "other"; uid: number; inode: string }

/** An IPv4 address and port as the kernel's table writes them. */
export function socketAddress(address: string, port: number): string {
  const hex = address.split(".").reverse().map((byte) => Number(byte).toString(16).padStart(2, "0")).join("");
  return `${hex}:${port.toString(16).padStart(4, "0")}`.toUpperCase();
}

export function sockets(table: string): Socket[] {
  return table.split("\n").flatMap((line) => {
    const [, local = "", remote = "", state, , , , uid = "", , inode = ""] = line.trim().split(/\s+/);
    return /^\d+$/.test(uid) ? [{ local, remote, state: state === "01" ? "open" : state === "0A" ? "listening" : "other", uid: Number(uid), inode } as const] : [];
  });
}

export function readSockets(procDir: string): Socket[] {
  return sockets(readFileSync(join(procDir, "net", "tcp"), "utf8"));
}
