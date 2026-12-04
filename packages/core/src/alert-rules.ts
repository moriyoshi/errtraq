import type { AlertRule, AlertTrigger, EventLevel } from "./domain.js";

/**
 * The alert rule limits and the rule validator. This module has no dependencies (in particular
 * no zod) so the deployed API bundle can validate rule writes without the stack schema's
 * validation library; `alerts.ts` holds the zod schema of the stack's `alerts` section and the
 * evaluator, and re-exports everything here.
 */
export const ALERT_LIMITS = {
  /** Rules per project. */
  maxRules: 20,
  /** Serialized JSON size of `alertRules`, in bytes. */
  maxRulesBytes: 16 * 1024,
  maxChannelsPerRule: 8,
  maxNameLength: 100,
  maxFilterValues: 20,
  maxTags: 10,
  minThrottleSec: 60,
  /** 30 days, as Sentry's longest per-issue throttle. */
  maxThrottleSec: 30 * 86_400,
  maxFrequencyEvents: 1_000_000,
  minWindowSec: 60,
  maxWindowSec: 86_400,
  maxIssueAgeSec: 365 * 86_400,
  /** Channels a stack may define. */
  maxChannels: 32,
} as const;

export const ALERT_CHANNEL_TYPES = [
  "webhook",
  "slack",
  "discord",
  "teams",
] as const;
export type AlertChannelType = (typeof ALERT_CHANNEL_TYPES)[number];
/**
 * A destination defined in the stack. The URL and the signing secret are `SecretSource`
 * identifiers (never values and never URLs): Slack revokes a leaked webhook URL, and a URL in
 * the stack file would reach Terraform state and the repository.
 */
export interface AlertChannelConfig {
  type: AlertChannelType;
  urlRef: string;
  /** Webhook channels only: signs the body (`Sentry-Hook-Signature`, HMAC-SHA256). */
  signingSecretRef?: string;
}
/**
 * Where the last-fired time of a rule (`alert:last:<ruleId>`, durable KV group) is kept when the
 * durable KV is reachable only from inside a VPC. `when-reachable` (the default) leaves the
 * notifier out of the VPC, so it holds no KV grant and the rules API shows `lastTriggered: null`;
 * `always` grants it, and the notifier then joins the VPC, so its webhooks need a NAT gateway.
 */
export const ALERT_LAST_TRIGGERED_MODES = ["when-reachable", "always"] as const;
export type AlertLastTriggeredMode =
  (typeof ALERT_LAST_TRIGGERED_MODES)[number];
export interface AlertsStackConfig {
  channels: Record<string, AlertChannelConfig>;
  lastTriggered?: AlertLastTriggeredMode;
  /**
   * Derived, never written in a stack: whether the roles of this stack hold the durable KV grants
   * for `alert:last:<ruleId>` (the plan carries it to the runtime). `false` means the notifier
   * writes nothing and the API reads nothing; absent means yes.
   */
  lastFired?: boolean;
}

/** C0 control characters and DEL. */
export const hasControl = (value: string): boolean => {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
};
export const CHANNEL_NAME = /^[a-z][a-z0-9_-]{0,31}$/;
const RULE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const LEVELS: readonly EventLevel[] = [
  "fatal",
  "error",
  "warning",
  "info",
  "debug",
];
const TRIGGERS: readonly AlertTrigger[] = [
  "new-issue",
  "regression",
  "resolved",
  "frequency",
];

export class AlertRuleError extends RangeError {
  override name = "AlertRuleError";
}

/** A refusal at a path inside one rule; `validateAlertRules` prefixes the rule index. */
class Refusal extends Error {
  constructor(
    readonly path: (string | number)[],
    message: string,
  ) {
    super(message);
  }
}
const refuse = (path: (string | number)[], message: string): never => {
  throw new Refusal(path, message);
};
type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
function strict(value: unknown, keys: readonly string[], path: string[]): Json {
  if (!isObject(value)) return refuse(path, "Invalid input: expected object");
  for (const key of Object.keys(value))
    if (!keys.includes(key))
      refuse(path, `Unrecognized key: ${JSON.stringify(key)}`);
  return value;
}
function integer(
  value: unknown,
  path: string[],
  min: number,
  max: number,
): number {
  if (typeof value !== "number" || !Number.isInteger(value))
    return refuse(path, "Invalid input: expected an integer");
  if (value < min) return refuse(path, `Too small: expected >=${min}`);
  if (value > max) return refuse(path, `Too big: expected <=${max}`);
  return value;
}
function printable(value: unknown, path: string[], max: number): string {
  if (typeof value !== "string")
    return refuse(path, "Invalid input: expected string");
  if (value.length < 1)
    return refuse(path, "Too small: expected >=1 characters");
  if (value.length > max)
    return refuse(path, `Too big: expected <=${max} characters`);
  if (hasControl(value))
    return refuse(path, "must not contain control characters");
  return value;
}
function list<T>(
  value: unknown,
  path: string[],
  max: number,
  item: (entry: unknown, at: string[]) => T,
  min = 1,
): T[] {
  if (!Array.isArray(value))
    return refuse(path, "Invalid input: expected array");
  if (value.length < min)
    return refuse(path, `Too small: expected >=${min} items`);
  if (value.length > max)
    return refuse(path, `Too big: expected <=${max} items`);
  return value.map((entry, index) => item(entry, [...path, String(index)]));
}

function parseFilters(value: unknown, path: string[]): AlertRule["filters"] {
  const input = strict(
    value,
    ["levels", "environments", "releases", "tags", "minIssueAgeSec"],
    path,
  );
  const filters: AlertRule["filters"] = {};
  const at = (key: string) => [...path, key];
  if (input.levels !== undefined)
    filters.levels = list(
      input.levels,
      at("levels"),
      ALERT_LIMITS.maxFilterValues,
      (entry, where) =>
        LEVELS.includes(entry as EventLevel)
          ? (entry as EventLevel)
          : refuse(where, "Invalid option: expected one of the event levels"),
    );
  if (input.environments !== undefined)
    filters.environments = list(
      input.environments,
      at("environments"),
      ALERT_LIMITS.maxFilterValues,
      (entry, where) => printable(entry, where, 64),
    );
  if (input.releases !== undefined)
    filters.releases = list(
      input.releases,
      at("releases"),
      ALERT_LIMITS.maxFilterValues,
      (entry, where) => printable(entry, where, 200),
    );
  if (input.tags !== undefined) {
    if (!isObject(input.tags))
      refuse(at("tags"), "Invalid input: expected object");
    const raw = input.tags as Json;
    // `JSON.parse` makes `__proto__` an own key; a copy through an object literal would drop it.
    const keys = Object.keys(raw);
    const tags: Record<string, string> = {};
    for (const key of keys) {
      if (key === "__proto__") refuse(at("tags"), "Reserved tag key");
      printable(key, at("tags"), 64);
      tags[key] = printable(raw[key], [...at("tags"), key], 200);
    }
    if (keys.length > ALERT_LIMITS.maxTags)
      refuse(at("tags"), `At most ${ALERT_LIMITS.maxTags} tags`);
    filters.tags = tags;
  }
  if (input.minIssueAgeSec !== undefined)
    filters.minIssueAgeSec = integer(
      input.minIssueAgeSec,
      at("minIssueAgeSec"),
      1,
      ALERT_LIMITS.maxIssueAgeSec,
    );
  return filters;
}

function parseRule(value: unknown, index: number): AlertRule {
  const base = [String(index)];
  const at = (key: string) => [...base, key];
  const input = strict(
    value,
    [
      "id",
      "name",
      "enabled",
      "trigger",
      "frequency",
      "filters",
      "channels",
      "throttleSec",
    ],
    base,
  );
  if (typeof input.id !== "string" || !RULE_ID.test(input.id))
    refuse(at("id"), "Invalid rule id");
  const name = printable(input.name, at("name"), ALERT_LIMITS.maxNameLength);
  if (typeof input.enabled !== "boolean")
    refuse(at("enabled"), "Invalid input: expected boolean");
  if (!TRIGGERS.includes(input.trigger as AlertTrigger))
    refuse(at("trigger"), "Invalid option: expected one of the triggers");
  const trigger = input.trigger as AlertTrigger;
  const channels = list(
    input.channels,
    at("channels"),
    ALERT_LIMITS.maxChannelsPerRule,
    (entry, where) =>
      typeof entry === "string" && CHANNEL_NAME.test(entry)
        ? entry
        : refuse(where, "Invalid channel name"),
  );
  const throttleSec = integer(
    input.throttleSec,
    at("throttleSec"),
    ALERT_LIMITS.minThrottleSec,
    ALERT_LIMITS.maxThrottleSec,
  );
  const filters = parseFilters(input.filters, at("filters"));
  let frequency: AlertRule["frequency"];
  if (input.frequency !== undefined) {
    const f = strict(input.frequency, ["events", "windowSec"], at("frequency"));
    frequency = {
      events: integer(
        f.events,
        [...at("frequency"), "events"],
        1,
        ALERT_LIMITS.maxFrequencyEvents,
      ),
      windowSec: integer(
        f.windowSec,
        [...at("frequency"), "windowSec"],
        ALERT_LIMITS.minWindowSec,
        ALERT_LIMITS.maxWindowSec,
      ),
    };
  }
  if (trigger === "frequency" && !frequency)
    refuse(at("frequency"), "The frequency trigger needs frequency");
  if (trigger !== "frequency" && frequency)
    refuse(at("frequency"), "Only the frequency trigger takes frequency");
  if (trigger === "resolved")
    for (const key of ["environments", "releases", "tags"] as const)
      if (filters[key] !== undefined)
        refuse(
          [...at("filters"), key],
          "A resolved rule has no event: only levels and minIssueAgeSec apply",
        );
  if (new Set(channels).size !== channels.length)
    refuse(at("channels"), "Duplicate channel");
  return {
    id: input.id as string,
    name,
    enabled: input.enabled as boolean,
    trigger,
    ...(frequency ? { frequency } : {}),
    filters,
    channels,
    throttleSec,
  };
}

/**
 * Validate (and normalize, by dropping nothing: unknown keys are rejected) a project's alert
 * rules. At most `ALERT_LIMITS.maxRules` rules and `maxRulesBytes` serialized; unique ids; a
 * frequency rule carries `frequency`; with `channels` given, every rule names a defined channel.
 * Throws `AlertRuleError` naming the first offending path.
 */
export function validateAlertRules(
  input: unknown,
  options: { channels?: Iterable<string> } = {},
): AlertRule[] {
  let rules: AlertRule[];
  try {
    if (!Array.isArray(input)) refuse([], "Invalid input: expected array");
    if ((input as unknown[]).length > ALERT_LIMITS.maxRules)
      refuse([], `At most ${ALERT_LIMITS.maxRules} rules`);
    rules = (input as unknown[]).map((rule, index) => parseRule(rule, index));
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    const path = error.path.join(".");
    throw new AlertRuleError(
      `Invalid alert rules${path ? ` at ${path}` : ""}: ${error.message}`,
    );
  }
  const ids = new Set<string>();
  for (const [index, rule] of rules.entries()) {
    if (ids.has(rule.id))
      throw new AlertRuleError(
        `Invalid alert rules at ${index}.id: Duplicate rule id`,
      );
    ids.add(rule.id);
  }
  if (
    new TextEncoder().encode(JSON.stringify(rules)).length >
    ALERT_LIMITS.maxRulesBytes
  )
    throw new AlertRuleError(
      `Alert rules exceed ${ALERT_LIMITS.maxRulesBytes} bytes serialized`,
    );
  if (options.channels) {
    const known = new Set(options.channels);
    for (const [index, rule] of rules.entries())
      for (const channel of rule.channels)
        if (!known.has(channel))
          throw new AlertRuleError(
            `Invalid alert rules at ${index}.channels: Unknown channel ${channel}`,
          );
  }
  return rules;
}
