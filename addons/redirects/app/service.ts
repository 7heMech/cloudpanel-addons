import { createAddonAction } from "../../../lib/gateway-client";
import type { RedirectsVerbResults } from "../verbs";

export type RedirectsChangeVerb =
  | "check" | "set-automatic" | "save-redirect" | "delete-redirect" | "review-redirect"
  | "confirm" | "find-redirects" | "take-over" | "choose-zone" | "save-connection" | "remove-connection";

const run = createAddonAction<"redirects", RedirectsVerbResults>("redirects", {
  timeouts: {
    "set-automatic": 120_000,
    "choose-zone": 120_000,
    check: 300_000,
    confirm: 300_000,
    "save-redirect": 300_000,
    "delete-redirect": 300_000,
    "review-redirect": 300_000,
    "find-redirects": 300_000,
    "take-over": 300_000,
    "save-connection": 300_000,
    "remove-connection": 300_000,
  },
});

export const redirectsService = {
  state: () => run("list"),
  createSiteHelper: () => run("create-site-helper"),
  change: (verb: RedirectsChangeVerb, body: unknown) => run(verb, [], JSON.stringify(body)),
};
