// The logo at the top of an account email. It travels inside the message, as
// mail programs block pictures from elsewhere, and they show no SVG.
import { readFileSync } from "node:fs";
import { errorMessage } from "../../lib/errors";
import { log } from "../../lib/log";
import { ownHeaderLogos } from "../panel-tweaks/action";
import DARK_PATH from "./mail-logo-dark.png" with { type: "file" };
import LIGHT_PATH from "./mail-logo-light.png" with { type: "file" };

export interface MailImage { bytes: Buffer; width: number; height: number }
export interface MailLogos {
  light: MailImage;
  /** For a dark ground; absent when the light one does for both. */
  dark?: MailImage;
  /** Empty space around the picture, which the layout takes back. */
  inset: number;
  alt: string;
}

const MAX_WIDTH = 150;
const MAX_HEIGHT = 31;
/** Every recipient gets a copy. */
const MAX_BYTES = 100 * 1024;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function picture(bytes: Buffer | null): MailImage | null {
  if (!bytes || bytes.length > MAX_BYTES || bytes.length < 24 || !bytes.subarray(0, 8).equals(PNG) || bytes.toString("latin1", 12, 16) !== "IHDR") return null;
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (!width || !height) return null;
  const scale = Math.min(1, MAX_WIDTH / width, MAX_HEIGHT / height);
  return { bytes, width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/**
 * CloudPanel's logo, or the owner's from Theme & Branding. Null when theirs is
 * not a PNG: the email then has the panel's name, never CloudPanel's logo.
 */
export function mailLogos(own: typeof ownHeaderLogos = ownHeaderLogos): MailLogos | null {
  let logos: ReturnType<typeof ownHeaderLogos>;
  try {
    logos = own();
  } catch (error) {
    log.warn(`account emails go out without a logo: ${errorMessage(error)}`);
    return null;
  }
  if (!logos) {
    // The light one is on a white plate of its own: Gmail can darken an email but not the pictures in it.
    const size = { width: 160, height: 45 };
    return { light: { bytes: readFileSync(LIGHT_PATH), ...size }, dark: { bytes: readFileSync(DARK_PATH), ...size }, inset: 8, alt: "CloudPanel" };
  }
  const [light, dark] = logos.map(picture);
  if (!light || !dark) return null;
  return { light, ...dark.bytes.equals(light.bytes) ? {} : { dark }, inset: 0, alt: "" };
}
