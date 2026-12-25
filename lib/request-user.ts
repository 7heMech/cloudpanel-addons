import { AsyncLocalStorage } from "node:async_hooks";

/** The signed-in account behind the request being answered, which administrator pages name in their header. */
export const requestUser = new AsyncLocalStorage<string | undefined>();

/**
 * Whether an addon other panel users can be let into is on, which is what shows
 * administrators Access in the header's menu. The manager answers it from the catalog, which
 * lib/ does not import; without an answer the tab stays hidden.
 */
export const accessInUse = new AsyncLocalStorage<() => boolean>();
