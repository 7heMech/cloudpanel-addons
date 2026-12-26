/**
 * What a CloudPanel PHP file does, apart from how its obfuscator wrote it down.
 *
 * Every CloudPanel package is obfuscated on its own, so one release has other
 * bytes on each distro, and a rebuild has other bytes again. The obfuscator
 * shuffles the statements of a block and joins them with `goto`, names the
 * labels at random, and writes strings as random escapes. This undoes those
 * three and hashes the rest, so files that do the same have one fingerprint.
 *
 * It reads only the PHP those files use and throws on the rest. A file it
 * cannot read, or reads differently than it should, matches no known
 * fingerprint, so the change that depends on it stays off.
 */
import { sha256 } from "../../lib/baseline";

/** Marks a real jump or label, so no string that reads like one is taken for it; strings escape it. */
const MARK = "\x01";

const ESCAPES: Record<string, string> = { n: "\n", r: "\r", t: "\t", v: "\v", e: "\x1b", f: "\f", "\\": "\\", $: "$", '"': '"' };

function unescape(sequence: string): string {
  if (/^x[0-9a-f]/i.test(sequence)) return String.fromCharCode(parseInt(sequence.slice(1), 16));
  if (/^[0-7]/.test(sequence)) return String.fromCharCode(parseInt(sequence, 8) & 0xff);
  if (sequence === "u") throw new Error("not PHP this can read");
  return ESCAPES[sequence] ?? `\\${sequence}`;
}

/** What PHP takes for space; `\s` would also take a byte that belongs to a name. */
const SPACE = /[ \t\r\n]+/y;
const COMMENT = /\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/y;
const SINGLE = /'((?:[^'\\]|\\[\s\S])*)'/y;
const DOUBLE = /"((?:[^"\\$]|\\[\s\S])*)"/y;
const TOKEN = /\$?[A-Za-z_\\][\w\\]*|\d[\w.]*|<=>|===|!==|\?\?=|\?->|\.\.\.|->|::|=>|==|!=|<=|>=|&&|\|\||\?\?|\+\+|--|\*\*|[.+*/-]=|[-+*/%=<>!.,;:?&|^~@$()[\]{}]/y;

/** Words this reads by their lowercase form, though PHP takes any. */
const KEYWORD = /^(?:goto|case|default|else)$/i;
const CAST = /^(?:int|integer|bool|boolean|float|double|real|string|binary|array|object|unset)$/i;

function tokens(source: string): string[] {
  if (!/^<\?php(?:[ \t\r\n]|$)/.test(source) || source.includes("?>") || source.includes("<<<")) throw new Error("not PHP this can read");
  // One character for one byte, so an escaped byte and the byte itself are the same.
  const php = Buffer.from(source, "utf8").toString("latin1");
  const found: string[] = [];
  let at = "<?php".length;
  const take = (pattern: RegExp) => {
    pattern.lastIndex = at;
    const match = pattern.exec(php);
    if (match) at = pattern.lastIndex;
    return match;
  };
  // Where a comment or a line break came before a token: PHP reads no cast across one.
  let broken = false;
  const breaks: boolean[] = [];
  while (at < php.length) {
    const space = take(SPACE);
    if (space || take(COMMENT)) { broken ||= !space || /[\r\n]/.test(space[0]); continue; }
    breaks[found.length] = broken;
    broken = false;
    const single = take(SINGLE);
    if (single) { found.push(JSON.stringify(single[1]!.replace(/\\([\\'])/g, "$1"))); continue; }
    const double = take(DOUBLE);
    if (double) { found.push(JSON.stringify(double[1]!.replace(/\\(x[0-9a-f]{1,2}|[0-7]{1,3}|[\s\S])/gi, (_all, sequence: string) => unescape(sequence)))); continue; }
    const token = take(TOKEN);
    if (!token || (KEYWORD.test(token[0]) && token[0] !== token[0].toLowerCase())) throw new Error("not PHP this can read");
    const last = found.length;
    if (token[0] === ")" && found[last - 2] === "(" && CAST.test(found[last - 1]!) && (breaks[last] || breaks[last - 1])) {
      throw new Error("not PHP this can read");
    }
    found.push(token[0]);
  }
  return found;
}

type Statement =
  | { kind: "label"; name: string }
  | { kind: "goto"; name: string }
  | { kind: "case"; text: string }
  /** Its text, with the blocks inside it in their place. */
  | { kind: "code"; parts: (string | Statement[])[] };

const NAME = /^[A-Za-z_]\w*$/;
/** What goes on with the statement whose block just closed. */
const CONTINUES = new Set(["else", "elseif", "catch", "finally"]);

function parse(all: string[]): Statement[] {
  let at = 0;
  const next = (): string => {
    const token = all[at++];
    if (token === undefined) throw new Error("PHP that ends too early");
    return token;
  };
  const block = (nested: boolean): Statement[] => {
    const statements: Statement[] = [];
    while (nested ? all[at] !== "}" : at < all.length) statements.push(statement());
    if (nested) next();
    return statements;
  };
  const statement = (): Statement => {
    const first = next();
    if (first === "}") throw new Error("PHP with an unmatched brace");
    if (first === "goto") {
      const name = next();
      if (!NAME.test(name) || next() !== ";") throw new Error("PHP with a goto this cannot read");
      return { kind: "goto", name };
    }
    if (first === "case" || (first === "default" && all[at] === ":")) {
      let text = first;
      for (let token = next(); token !== ":"; token = next()) {
        if (token === "?" || token === ";" || token === "{") throw new Error("PHP with a case this cannot read");
        text += ` ${token}`;
      }
      return { kind: "case", text };
    }
    if (first !== "else" && NAME.test(first) && all[at] === ":") { at++; return { kind: "label", name: first }; }

    const expression = first.startsWith("$") || first === "return";
    const parts: (string | Statement[])[] = [];
    let text: string[] = [];
    let depth = 0;
    for (let token = first; ; token = next()) {
      if (token === "{") {
        parts.push(text.join(" "), block(true));
        text = [];
        if (depth === 0 && !expression && !CONTINUES.has(all[at]!) && !(first === "do" && all[at] === "while")) break;
        continue;
      }
      if (token === "}") throw new Error("PHP with an unmatched brace");
      if (token === "goto" || (token === "else" && all[at] === ":")) throw new Error("PHP with a branch this cannot read");
      if (token === "(" || token === "[") depth++;
      if (token === ")" || token === "]") depth--;
      text.push(token);
      if (token === ";" && depth === 0) break;
    }
    if (text.length) parts.push(text.join(" "));
    return { kind: "code", parts };
  };
  return block(false);
}

/** The block in the order it runs, with only the jumps that branch left in it. */
function ordered(block: Statement[]): string[] {
  const labels = new Map(block.flatMap((item, index) => item.kind === "label" ? [[item.name, index] as const] : []));
  const seen = new Set<number>();
  const lines: string[] = [];
  const waiting: number[] = [];
  let lastCase = -1;
  const jump = (name: string) => `${MARK}goto ${name}`;

  const walk = (start: number) => {
    for (let at = start; ;) {
      const item: Statement | undefined = block[at];
      if (!item) { lines.push("end"); return; }
      if (item.kind === "goto") {
        const target = labels.get(item.name);
        // A block that jumps in a circle never ends; written as the jump it is.
        if (target === undefined || seen.has(at)) { lines.push(jump(item.name)); return; }
        seen.add(at);
        at = target;
        continue;
      }
      if (seen.has(at)) {
        if (item.kind === "code") throw new Error("PHP that runs in an order this cannot read");
        lines.push(item.kind === "label" ? jump(item.name) : `${MARK}into ${item.text}`);
        return;
      }
      seen.add(at);
      if (item.kind === "label") lines.push(`${MARK}label ${item.name}`);
      else if (item.kind === "case") {
        // PHP tries them in the order they are written.
        if (at < lastCase) throw new Error("PHP with cases in an order this cannot read");
        lastCase = at;
        lines.push(`${item.text}:`);
      }
      else {
        for (const part of item.parts) {
          if (typeof part === "string") { lines.push(part); continue; }
          const inner = ordered(part);
          for (const line of inner) {
            const target = line.startsWith(`${MARK}goto `) ? labels.get(line.slice(`${MARK}goto `.length)) : undefined;
            if (target !== undefined) waiting.push(target);
          }
          lines.push("{", ...inner, "}");
        }
        if (/^(?:return|throw|break|continue)\b/.test(String(item.parts[0]))) return;
      }
      at++;
    }
  };

  walk(0);
  block.forEach((item, index) => { if (item.kind === "case") waiting.push(index); });
  for (let index = 0; index < waiting.length; index++) {
    if (!seen.has(waiting[index]!)) { lines.push("then"); walk(waiting[index]!); }
  }
  // Code nothing leads to is not dropped: it means this read the file wrong, or the file is new.
  if (block.some((item, index) => item.kind === "code" && !seen.has(index))) throw new Error("PHP with code nothing leads to");
  return lines;
}

/** The file's code in the order it runs, with labels numbered as they come up. */
export function panelCode(source: string): string {
  const lines = ordered(parse(tokens(source)));
  const used = new Set(lines.flatMap((line) => line.startsWith(`${MARK}goto `) ? [line.slice(`${MARK}goto `.length)] : []));
  const numbers = new Map<string, number>();
  return lines.flatMap((line) => {
    const [, verb, name] = new RegExp(`^${MARK}(goto|label) (\\w+)$`).exec(line) ?? [];
    if (!verb || !name) return [line];
    if (!used.has(name)) return [];
    if (!numbers.has(name)) numbers.set(name, numbers.size + 1);
    return [`${MARK}${verb} ${numbers.get(name)}`];
  }).join("\n");
}

export const panelCodeFingerprint = (source: string): string => sha256(panelCode(source));
