/**
 * Locale-independent string comparisons, used in place of
 * `String.prototype.localeCompare` so compiled binaries can strip ICU/Intl
 * (`trim.remove: ["intl"]`) without aborting at runtime.
 */

/** Lexicographic UTF-16 code-unit order, identical across all locales. */
export function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

const isDigit = (code: number) => code >= 48 && code <= 57;

/**
 * Natural numeric order for short UI labels such as `"PHP 8.2"` vs `"PHP 8.10"`.
 * Compares digit runs by numeric value, non-digit runs case-insensitively, and
 * falls back to exact code-unit order for a deterministic tie-break.
 */
export function compareNatural(a: string, b: string): number {
  let i = 0;
  let j = 0;
  const al = a.length;
  const bl = b.length;
  while (i < al && j < bl) {
    const ac = a.charCodeAt(i);
    const bc = b.charCodeAt(j);
    if (isDigit(ac) && isDigit(bc)) {
      let iEnd = i;
      while (iEnd < al && isDigit(a.charCodeAt(iEnd))) iEnd++;
      let jEnd = j;
      while (jEnd < bl && isDigit(b.charCodeAt(jEnd))) jEnd++;
      let iStart = i;
      while (iStart < iEnd && a.charCodeAt(iStart) === 48) iStart++;
      let jStart = j;
      while (jStart < jEnd && b.charCodeAt(jStart) === 48) jStart++;
      const iLen = iEnd - iStart;
      const jLen = jEnd - jStart;
      if (iLen !== jLen) return iLen - jLen;
      for (let k = 0; k < iLen; k++) {
        const diff = a.charCodeAt(iStart + k) - b.charCodeAt(jStart + k);
        if (diff !== 0) return diff;
      }
      i = iEnd;
      j = jEnd;
      continue;
    }
    const alow = ac >= 65 && ac <= 90 ? ac + 32 : ac;
    const blow = bc >= 65 && bc <= 90 ? bc + 32 : bc;
    if (alow !== blow) return alow - blow;
    i++;
    j++;
  }
  if (i !== al || j !== bl) return i === al ? -1 : 1;
  return compareAscii(a, b);
}
