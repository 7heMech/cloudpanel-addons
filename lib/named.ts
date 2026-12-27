const SHOWN = 3;

/** "a, b, c and 4 more": the first few by name, so one line fits any number. */
export const named = (names: readonly string[]): string => names.length > SHOWN ? `${names.slice(0, SHOWN).join(", ")} and ${names.length - SHOWN} more`
  : names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0] ?? "";
