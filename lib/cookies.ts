const PERCENT_RUN = /(?:%[0-9a-f]{2})+/gi;

function trimBlanks(text: string): string {
  return text.replace(/^[ \t]+|[ \t]+$/g, "");
}

/** Escapes that are not hex stay as written, so a value never fails to decode. */
function percentDecode(value: string): string {
  return value.replace(PERCENT_RUN, (run) => Buffer.from(run.replaceAll("%", ""), "hex").toString("utf-8"));
}

/** The first cookie called `name` that the request carries, as RFC 6265 splits them, or null. */
export function requestCookie(req: Request, name: string): string | null {
  for (const pair of (req.headers.get("cookie") ?? "").split(";")) {
    const equals = pair.indexOf("=");
    if (equals > 0 && trimBlanks(pair.slice(0, equals)) === name) return percentDecode(trimBlanks(pair.slice(equals + 1)));
  }
  return null;
}
