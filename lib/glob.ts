// Shell wildcards as glob(3) reads them: `*` and `?` stop at a slash and never
// match a name's leading dot, and `[...]` is a character class. No braces, no
// `**`, no extglobs.

type CharClass = { negated: boolean; ranges: [number, number][] };
/** A wildcard, a class, or one character itself, by its code point. */
type Token = "*" | "?" | CharClass | number;

const code = (char: string) => char.codePointAt(0)!;
const DOT = code(".");

/** Null for a class this cannot read, such as `[[:alpha:]]`. */
function parseSegment(pattern: string): Token[] | null {
  const chars = [...pattern];
  const tokens: Token[] = [];
  for (let i = 0; i < chars.length; i++) {
    const char = chars[i]!;
    if (char === "*" || char === "?") {
      if (char === "?" || tokens.at(-1) !== "*") tokens.push(char);
    } else if (char === "\\" && i + 1 < chars.length) {
      tokens.push(code(chars[++i]!));
    } else if (char === "[") {
      const parsed = parseClass(chars, i + 1);
      if (parsed === "unreadable") return null;
      if (parsed === "unclosed") {
        tokens.push(code(char));
        continue;
      }
      tokens.push(parsed.token);
      i = parsed.end;
    } else {
      tokens.push(code(char));
    }
  }
  return tokens;
}

/** The class whose `[` is just before `start`; a `]` right after it, or after its negation, is a member. */
function parseClass(chars: string[], start: number): { token: CharClass; end: number } | "unclosed" | "unreadable" {
  let i = start;
  const negated = chars[i] === "!" || chars[i] === "^";
  if (negated) i++;
  const ranges: [number, number][] = [];
  const member = () => {
    if (chars[i] === "\\" && i + 1 < chars.length) i++;
    return code(chars[i++]!);
  };
  for (let first = true; i < chars.length; first = false) {
    if (chars[i] === "]" && !first) return { token: { negated, ranges }, end: i };
    if (chars[i] === "[" && /^[:.=]$/.test(chars[i + 1] ?? "")) return "unreadable";
    const from = member();
    let to = from;
    if (chars[i] === "-" && i + 1 < chars.length && chars[i + 1] !== "]") {
      i++;
      to = member();
    }
    ranges.push([from, to]);
  }
  return "unclosed";
}

function takes(token: Token, char: number): boolean {
  if (token === "*") return false;
  if (token === "?") return true;
  if (typeof token === "number") return token === char;
  return token.ranges.some(([from, to]) => from <= char && char <= to) !== token.negated;
}

function matchTokens(name: string, tokens: Token[]): boolean {
  if (name === "") return tokens.length === 0;
  const chars = Array.from(name, code);
  if (chars[0] === DOT && tokens[0] !== DOT) return false;
  // On a mismatch only the last star has to take one more character, so the work stays linear in each.
  let at = 0;
  let token = 0;
  let star = -1;
  let starAt = 0;
  while (at < chars.length) {
    if (tokens[token] === "*") {
      star = token++;
      starAt = at;
    } else if (token < tokens.length && takes(tokens[token]!, chars[at]!)) {
      token++;
      at++;
    } else if (star >= 0) {
      token = star + 1;
      at = ++starAt;
    } else {
      return false;
    }
  }
  while (tokens[token] === "*") token++;
  return token === tokens.length;
}

/** Nginx runs in the C locale, where a character is a byte. */
const byteString = (text: string) => Buffer.from(text, "utf8").toString("latin1");

/** Whether glob(3), which Nginx's `include` uses, would list `path` for `pattern`. */
export function matchesGlob(path: string, pattern: string): boolean {
  const names = byteString(path).split("/");
  const patterns = byteString(pattern).split("/");
  return names.length === patterns.length && names.every((name, i) => {
    const tokens = parseSegment(patterns[i]!);
    return tokens !== null && matchTokens(name, tokens);
  });
}

/** Braces, extglobs, and the leading `!` and `#` that minimatch gives a meaning to. */
const UNSUPPORTED_TARGET_PATTERN = /[{}]|[?*+@!]\(|^[!#]/;

/** As minimatch has it, a class of one character is that character, so `[.]` matches a leading dot. */
function plainClass(token: Token): Token {
  if (typeof token !== "object" || token.negated || token.ranges.length !== 1) return token;
  const [from, to] = token.ranges[0]!;
  return from === to ? from : token;
}

/**
 * One segment of a TUF delegation's path pattern, in place of minimatch. A
 * pattern this does not read throws: calling it unmatched would hand the target
 * to a less trusted role further down.
 */
export function matchesTargetSegment(segment: string, pattern: string): boolean {
  const tokens = UNSUPPORTED_TARGET_PATTERN.test(pattern) ? null : parseSegment(pattern)?.map(plainClass);
  if (!tokens) throw new Error(`unsupported TUF path pattern: ${pattern}`);
  // `.` and `..` are only ever themselves.
  if (/^\.\.?$/.test(segment) && tokens.some((token) => token !== DOT)) return false;
  return matchTokens(segment, tokens);
}
