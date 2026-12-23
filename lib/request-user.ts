import { AsyncLocalStorage } from "node:async_hooks";

/** The signed-in account behind the request being answered, which administrator pages name in their header. */
export const requestUser = new AsyncLocalStorage<string | undefined>();
