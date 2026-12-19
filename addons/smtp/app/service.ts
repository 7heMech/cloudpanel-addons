import { createAddonAction } from "../../../lib/gateway-client";
import type { SmtpVerbResults } from "../verbs";

export type SmtpChangeVerb = "save-profile" | "delete-profile" | "assign" | "set-default" | "save-grants";

const run = createAddonAction<"smtp", SmtpVerbResults>("smtp");

export const smtpService = {
  state: () => run("list"),
  change: (verb: SmtpChangeVerb, body: unknown) => run(verb, [], JSON.stringify(body)),
  test: (body: unknown) => run("test", [], JSON.stringify(body)),
};
