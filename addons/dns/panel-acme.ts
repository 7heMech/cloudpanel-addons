/**
 * The two Cloudflare rules that let Let's Encrypt's HTTP-01 check of the panel
 * hostname through the proxy, whatever the zone's SSL mode: Full SSL, which
 * accepts CloudPanel's own certificate, and a redirect to HTTPS at the edge, so
 * port 80 can stay closed. Each is for that one name, and no other rule of the
 * zone is changed.
 */
import type { CfRule, CfRuleset, RuleWrite } from "../../lib/cloudflare/api";
import { ACME_EXPRESSION, CONFIG_PHASE, laterSslRules, normalizeExpression, PANEL_ACME_REF, panelAcmeExpressions, sameEdgeRule } from "../../lib/cloudflare/edge";
import { PERMISSIONS } from "../../lib/cloudflare/tokens";
import { jsonHash } from "../../lib/cloudflare/store";
import { ProviderError } from "../../lib/provider-http";
import type { CloudflareEdgeClient } from "./provider";

type RulePermission = "configRules" | "redirects";

interface PanelRule {
  phase: string;
  permission: RulePermission;
  subject: string;
  detail: string;
  wanted: RuleWrite;
}

export interface PanelRuleOp extends PanelRule {
  action: "create" | "update";
  ruleId?: string;
}

/** A rule as DNS wrote it, to recognise it once the hostname is gone, and where: what has the name then can be in another zone. */
export interface TrackedRule {
  phase: string;
  rule: CfRule;
  connectionId: string;
  zoneId: string;
}

/** What comes of a tracked rule's removal: it can go, from its ruleset, or it `stays`, as the token may not touch it. */
export type RuleRemoval = TrackedRule & ({ rulesetId: string; stays?: undefined } | { stays: string });

/** Why a phase's rule cannot be made, by phase. */
export type Refusals = Record<string, string>;

/** The order they are written in: the first is what the proxy depends on. */
function panelRules(host: string): [ssl: PanelRule, https: PanelRule] {
  const rule = { ref: PANEL_ACME_REF + jsonHash(host).slice(0, 16), enabled: true, description: `CloudPanel DNS: Let's Encrypt for ${host}` };
  const [all, http] = panelAcmeExpressions(host);
  return [
    {
      phase: CONFIG_PHASE, permission: "configRules", subject: "Config rule", detail: `Full SSL for Let's Encrypt at ${host}`,
      wanted: { ...rule, action: "set_config", expression: all, action_parameters: { ssl: "full" } },
    },
    {
      phase: "http_request_dynamic_redirect", permission: "redirects", subject: "Redirect rule", detail: `HTTPS for Let's Encrypt at ${host}`,
      wanted: {
        ...rule, action: "redirect", expression: http,
        action_parameters: { from_value: { status_code: 302, target_url: { expression: 'concat("https://", http.host, http.request.uri.path)' } } },
      },
    },
  ];
}

export function describePanelRule(host: string, phase: string): { subject: string; detail: string } {
  const { subject, detail } = panelRules(host).find((rule) => rule.phase === phase)!;
  return { subject, detail };
}

/** Whether `current` has all that `wanted` says; Cloudflare may add defaults of its own. */
function has(current: unknown, wanted: unknown): boolean {
  if (!wanted || typeof wanted !== "object") return current === wanted;
  return Boolean(current) && Object.entries(wanted).every(([key, value]) => has((current as Record<string, unknown>)[key], value));
}

/** Whether a rule for every host already gives the check Full SSL, and no later one takes it back. */
function zoneWide(rules: CfRule[]): boolean {
  return rules.some((rule) => rule.enabled && normalizeExpression(rule.expression) === ACME_EXPRESSION && has(rule.action_parameters, { ssl: "full" })
    && !laterSslRules(rules, rule, "acme").length);
}

/** What to write for one rule in its phase; null when nothing is missing. */
function ruleOp(wantedRule: PanelRule, rules: CfRule[]): PanelRuleOp | null {
  const { phase, wanted } = wantedRule;
  const own = rules.find((rule) => rule.ref === wanted.ref);
  if (!own) return phase === CONFIG_PHASE && zoneWide(rules) ? null : { ...wantedRule, action: "create" };
  // The last matching config rule wins, so ours has to stand after any that sets another mode.
  const last = phase !== CONFIG_PHASE || !laterSslRules(rules, own, "acme").length;
  return last && has(own, wanted) ? null : { ...wantedRule, action: "update", ruleId: own.id };
}

const refusedWith = (error: unknown, ...statuses: number[]): error is ProviderError => error instanceof ProviderError && statuses.includes(error.status);

const lacks = (permission: RulePermission) => `the Cloudflare token lacks ${PERMISSIONS[permission].label}`;

/** The panel hostname's two rules in one zone: what is there, what is to be written, and what cannot be. */
export class PanelAcmeRules {
  private readonly rulesets = new Map<string, CfRuleset | null>();
  private readonly rules: [PanelRule, PanelRule];
  /** What Cloudflare answered this run's writes with, by phase. */
  private readonly written = new Map<string, CfRule>();
  /** What kept the rules from being read, such as a timeout. */
  error: unknown = null;

  constructor(
    host: string,
    private readonly zoneId: string,
    private readonly edge: CloudflareEdgeClient,
    /** Whether the token's own policies hold a permission; null when not known. */
    private readonly holds: (permission: RulePermission) => boolean | null,
    readonly refused: Refusals,
  ) {
    this.rules = panelRules(host);
  }

  async read(): Promise<void> {
    await Promise.all(this.rules.map(async (rule) => {
      try {
        this.rulesets.set(rule.phase, await this.edge.entrypoint(this.zoneId, rule.phase));
      } catch (error) {
        if (!this.refuses(rule, error)) this.error = error;
      }
    }));
  }

  /** Notes a refusal, which trying again will not change; anything else, such as a timeout, is not one. */
  private refuses({ phase, permission, subject }: PanelRule, error: unknown): boolean {
    if (!refusedWith(error, 400, 403)) return false;
    this.refused[phase] = error.status === 403 ? lacks(permission)
      : `Cloudflare refused the ${subject.toLowerCase()} (${error.message.replace(/^Cloudflare: /, "")})`;
    return true;
  }

  private opFor(rule: PanelRule): PanelRuleOp | null {
    return this.rulesets.has(rule.phase) ? ruleOp(rule, this.rulesets.get(rule.phase)?.rules ?? []) : null;
  }

  private blocked(rule: PanelRule): string | null {
    return this.refused[rule.phase] ?? (this.opFor(rule) && this.holds(rule.permission) === false ? lacks(rule.permission) : null);
  }

  /** What to write, and why the SSL exception or the redirect cannot be made. Without the first, the second has no use. */
  plan(): { ops: PanelRuleOp[]; ssl: string | null; https: string | null } {
    const [ssl, https] = this.rules.map((rule) => this.blocked(rule)) as [string | null, string | null];
    const possible = ssl ? [] : https ? [this.rules[0]] : this.rules;
    return { ops: possible.flatMap((rule) => this.opFor(rule) ?? []), ssl, https };
  }

  /** Writes what is missing. What Cloudflare refuses only now, as at its limit of rules, is in the next plan. */
  async write(onWritten: (op: PanelRuleOp) => void): Promise<void> {
    for (const rule of this.rules) {
      if (!this.plan().ops.some(({ phase }) => phase === rule.phase)) continue;
      try {
        const op = await this.make(rule);
        if (op) onWritten(op);
      } catch (error) {
        if (!this.refuses(rule, error)) throw error;
      }
    }
  }

  private async make(rule: PanelRule): Promise<PanelRuleOp | null> {
    const op = this.opFor(rule);
    if (!op) return null;
    const before = this.rulesets.get(rule.phase) ?? null;
    try {
      const after = await this.writeOne(op, before);
      this.rulesets.set(rule.phase, after);
      this.written.set(rule.phase, after.rules.find(({ ref }) => ref === rule.wanted.ref)!);
      return op;
    } catch (error) {
      // Someone else can have made the phase's ruleset since it was read, which then takes the rule.
      const now = !before && refusedWith(error, 400) ? await this.edge.entrypoint(this.zoneId, rule.phase) : null;
      if (!now) throw error;
      this.rulesets.set(rule.phase, now);
      return this.make(rule);
    }
  }

  private writeOne({ phase, ruleId, wanted }: PanelRuleOp, ruleset: CfRuleset | null): Promise<CfRuleset> {
    if (!ruleset) return this.edge.createEntrypoint(this.zoneId, phase, [wanted]);
    // An empty `after` is the end of the list, where a new rule goes too.
    return ruleId ? this.edge.updateRule(this.zoneId, phase, ruleset.id, ruleId, { ...wanted, position: { after: "" } })
      : this.edge.addRule(this.zoneId, phase, ruleset.id, wanted);
  }

  /** DNS's own rules that are as wanted, each as it was written; of a phase that was not read, those of `earlier`. */
  tracked(earlier: TrackedRule[]): Pick<TrackedRule, "phase" | "rule">[] {
    return this.rules.flatMap(({ phase, wanted }) => {
      const known = earlier.filter((entry) => entry.phase === phase);
      if (!this.rulesets.has(phase)) return known;
      const own = this.rulesets.get(phase)?.rules.find(({ ref }) => ref === wanted.ref);
      if (!own || !has(own, wanted)) return [];
      // Someone can have added to it since, which makes it theirs to remove.
      return [{ phase, rule: this.written.get(phase) ?? known.find(({ rule }) => rule.id === own.id)?.rule ?? own }];
    });
  }
}

/** Whether a tracked rule can be removed; null when it is gone or was changed. */
export async function ruleRemoval(edge: CloudflareEdgeClient, tracked: TrackedRule, holds: (permission: RulePermission) => boolean | null): Promise<RuleRemoval | null> {
  const { phase, rule, zoneId } = tracked;
  const permission: RulePermission = phase === CONFIG_PHASE ? "configRules" : "redirects";
  try {
    const ruleset = await edge.entrypoint(zoneId, phase);
    const current = ruleset?.rules.find(({ id }) => id === rule.id);
    // Another name or ref is how someone makes it theirs.
    if (!ruleset || !current || current.ref !== rule.ref || current.description !== rule.description || !sameEdgeRule(current, rule)) return null;
    return holds(permission) === false ? { ...tracked, stays: lacks(permission) } : { ...tracked, rulesetId: ruleset.id };
  } catch (error) {
    if (!refusedWith(error, 403)) throw error;
    return { ...tracked, stays: lacks(permission) };
  }
}

/** Deletes a rule, unless the token may not. */
export async function deleteRule(edge: CloudflareEdgeClient, { zoneId, phase, rule }: TrackedRule, rulesetId: string): Promise<boolean> {
  try {
    await edge.deleteRule(zoneId, phase, rulesetId, rule.id);
    return true;
  } catch (error) {
    if (!refusedWith(error, 403)) throw error;
    return false;
  }
}

/** "2 records and 2 rules", without a kind there are none of. */
export function recordsAndRules(records: number, rules = 0): string {
  const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
  if (!rules) return count(records, "record");
  return records ? `${count(records, "record")} and ${count(rules, "rule")}` : count(rules, "rule");
}
