interface NginxDirective {
  words: string[];
  start: number;
  end: number;
}
export interface NginxBlock {
  words: string[];
  open: number;
  directives: NginxDirective[];
  end: number;
  children: NginxBlock[];
}

function isWhitespace(ch: number): boolean {
  return ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 11 || ch === 12
    || (ch >= 160 && /\s/.test(String.fromCharCode(ch)));
}

function isLineTerminator(ch: number): boolean {
  return ch === 10 || ch === 13 || ch === 0x2028 || ch === 0x2029;
}

export function nginxServers(content: string): NginxBlock[] {
  const len = content.length;
  const stack: NginxBlock[] = [];
  const result: NginxBlock[] = [];
  let words: string[] = [];
  let start = 0;
  let i = 0;

  while (i < len) {
    const ch = content.charCodeAt(i);

    // Whitespace
    if (isWhitespace(ch)) {
      i++;
      while (i < len && isWhitespace(content.charCodeAt(i))) i++;
      continue;
    }

    // Comment: #[^\n]*
    if (ch === 35) {
      const nl = content.indexOf("\n", i + 1);
      i = nl === -1 ? len : nl;
      continue;
    }

    const tokStart = i;

    // Template placeholder: \{\{[^}]*\}\}
    if (ch === 123 && i + 1 < len && content.charCodeAt(i + 1) === 123) {
      const close = content.indexOf("}", i + 2);
      if (close !== -1 && close + 1 < len && content.charCodeAt(close + 1) === 125) {
        i = close + 2;
        const value = content.slice(tokStart, i);
        if (words.length === 0) {
          if (value === "{{server_name}}" && stack.length > 0) {
            stack[stack.length - 1]!.directives.push({ words: ["server_name", value], start: tokStart, end: i });
          }
          continue;
        }
        words.push(value);
        continue;
      }
    }

    // Quoted string: "(?:\\.|[^"\\])*" or '(?:\\.|[^'\\])*'
    if (ch === 34 || ch === 39) {
      let j = i + 1;
      let closed = false;
      while (j < len) {
        const c = content.charCodeAt(j);
        if (c === 92) {
          if (j + 1 >= len || isLineTerminator(content.charCodeAt(j + 1))) break;
          j += 2;
        } else if (c === ch) {
          closed = true;
          break;
        } else {
          j++;
        }
      }
      if (!closed) throw new Error("could not parse Nginx vhost");
      if (words.length === 0) start = tokStart;
      words.push(content.slice(tokStart + 1, j));
      i = j + 1;
      continue;
    }

    // Punctuation: { } ;
    if (ch === 123) {
      const block: NginxBlock = { words, open: tokStart + 1, end: len, directives: [], children: [] };
      if (stack.length > 0) stack[stack.length - 1]!.children.push(block);
      stack.push(block);
      words = [];
      i++;
      continue;
    }
    if (ch === 125) {
      const block = stack.pop();
      if (!block) throw new Error("unbalanced Nginx vhost");
      i++;
      block.end = i;
      if (stack.length === 0 && block.words.length === 1 && block.words[0] === "server") result.push(block);
      words = [];
      continue;
    }
    if (ch === 59) {
      i++;
      if (stack.length > 0) stack[stack.length - 1]!.directives.push({ words, start, end: i });
      words = [];
      continue;
    }

    // Unquoted word: (?:\$\{[^}]+\}|\\.|[^\s{};#"'\\])+
    while (i < len) {
      const c = content.charCodeAt(i);
      if (c === 36 && i + 1 < len && content.charCodeAt(i + 1) === 123) {
        const close = content.indexOf("}", i + 2);
        if (close > i + 2) {
          i = close + 1;
          continue;
        }
        i++;
        continue;
      }
      if (c === 92) {
        if (i + 1 >= len || isLineTerminator(content.charCodeAt(i + 1))) break;
        i += 2;
        continue;
      }
      if (c === 123 || c === 125 || c === 59 || c === 35 || c === 34 || c === 39 || isWhitespace(c)) break;
      i++;
    }
    if (i === tokStart) throw new Error("could not parse Nginx vhost");
    if (words.length === 0) start = tokStart;
    words.push(content.slice(tokStart, i));
  }

  if (stack.length || words.length) throw new Error("incomplete Nginx vhost");
  return result;
}

