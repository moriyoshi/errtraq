import {
  type ActiveStore,
  ALERT_LIMITS,
  type AlertChannelType,
  type AlertFilters,
  type AlertRule,
  AlertRuleError,
  alertLastKey,
  type EventLevel,
  type IdGen,
  type KV,
  type Logger,
  type Project,
  VersionConflictError,
  validateAlertRules,
} from "@moriyoshi/errtraq-core/runtime";
import type { Context, Hono } from "hono";
import type { ApiEnv } from "./api-env.js";

/**
 * The issue alert rules API (M7c): a Sentry-shaped subset of the legacy project rules endpoints.
 *
 * Sentry removed these endpoints on 2026-09-24 (getsentry/sentry#121879, replaced by the
 * Workflow Engine's detector and workflow APIs), and its public OpenAPI schema never carried
 * them (`publish_status = PRIVATE`). The shape here follows the last revision of the endpoint
 * source and its examples (getsentry/sentry at 2ba4f6996b17, `src/sentry/api/endpoints/
 * project_rules.py`, `project_rule_details.py`, `src/sentry/apidocs/examples/
 * issue_alert_examples.py`), which is the shape existing clients (the Terraform provider, scripts)
 * still send.
 *
 * Rules are `Project.alertRules`; `alertRulesVersion` is the optimistic-concurrency counter. The
 * client presents it as the `ETag` of every rules response and sends it back as `If-Match` on
 * every write: it is the standard HTTP mechanism, leaves Sentry's body shape untouched, and
 * covers the list and the item alike (the version belongs to the project's whole rule set, since
 * a write replaces the whole array). The write is `ProjectRepo.put(project, { expectedVersion })`,
 * a compare-and-set in the store: of two writers from the same version one gets the 409.
 */

const COND_NEW =
  "sentry.rules.conditions.first_seen_event.FirstSeenEventCondition";
const COND_REGRESSION =
  "sentry.rules.conditions.regression_event.RegressionEventCondition";
const COND_FREQUENCY =
  "sentry.rules.conditions.event_frequency.EventFrequencyCondition";
/** errtraq's own id: Sentry has no condition for a resolved issue. */
const COND_RESOLVED =
  "errtraq.rules.conditions.resolved.ResolvedIssueCondition";
const FILTER_AGE = "sentry.rules.filters.age_comparison.AgeComparisonFilter";
const FILTER_LEVEL = "sentry.rules.filters.level.LevelFilter";
const FILTER_TAG = "sentry.rules.filters.tagged_event.TaggedEventFilter";
/** errtraq's own ids for the list-valued filters Sentry has no filter for. */
const FILTER_LEVELS = "errtraq.rules.filters.levels.LevelsFilter";
const FILTER_ENVIRONMENTS =
  "errtraq.rules.filters.environments.EnvironmentsFilter";
const FILTER_RELEASES = "errtraq.rules.filters.releases.ReleasesFilter";
/** Sentry's "send a notification to a service" action; `service` names a stack channel. */
const ACTION_NOTIFY =
  "sentry.rules.actions.notify_event_service.NotifyEventServiceAction";

const CONDITIONS: Record<string, string> = {
  [COND_NEW]: "A new issue is created",
  [COND_REGRESSION]: "The issue changes state from resolved to unresolved",
  [COND_FREQUENCY]: "The issue is seen more than `value` times in `interval`",
  [COND_RESOLVED]: "The issue is resolved",
};
const FILTERS: Record<string, string> = {
  [FILTER_AGE]: "The issue is older than `value` `time`",
  [FILTER_LEVEL]: "The event's level matches `level` (`match`: eq, gte, lte)",
  [FILTER_TAG]: "The event's tag `key` equals `value` (`match`: eq)",
  [FILTER_LEVELS]: "The event's level is one of `levels`",
  [FILTER_ENVIRONMENTS]: "The event's environment is one of `environments`",
  [FILTER_RELEASES]: "The event's release is one of `releases`",
};
const NOTE_ENV = "`environment` (one environment) is a top-level field";

/** Sentry's numeric levels (`LevelFilter.level`), ascending. */
const LEVEL_NUMBER: Record<EventLevel, number> = {
  debug: 10,
  info: 20,
  warning: 30,
  error: 40,
  fatal: 50,
};
const LEVELS_ASCENDING = Object.keys(LEVEL_NUMBER) as EventLevel[];
const TIME_UNIT_SEC = { minute: 60, hour: 3600, day: 86_400, week: 604_800 };
const INTERVAL_UNIT_SEC = { m: 60, h: 3600, d: 86_400 };
/** Read-only fields of Sentry's response that a client may send back on a PUT. */
const IGNORED_FIELDS = new Set([
  "id",
  "dateCreated",
  "createdBy",
  "projects",
  "snooze",
  "lastTriggered",
  "errtraq",
]);
const BODY_FIELDS = new Set([
  "name",
  "status",
  "frequency",
  "actionMatch",
  "filterMatch",
  "conditions",
  "filters",
  "actions",
  "environment",
  "owner",
]);
const MAX_BODY_BYTES = 64 * 1024;
/** Sentry's `frequency` is minutes; errtraq accepts one minute up to the 30 day throttle limit. */
const MAX_FREQUENCY_MIN = ALERT_LIMITS.maxThrottleSec / 60;

/** A request the API refuses (400). */
class Bad extends Error {}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const list = (values: Iterable<string>) => [...values].join(", ");

function strictKeys(node: Json, allowed: string[], what: string): void {
  for (const key of Object.keys(node))
    if (!allowed.includes(key))
      throw new Bad(`Unsupported field ${key} in ${what}`);
}
function nodeId(node: unknown, kind: string, supported: Iterable<string>) {
  if (!isObject(node) || typeof node.id !== "string")
    throw new Bad(`Each ${kind} needs an id`);
  if (!new Set(supported).has(node.id))
    throw new Bad(
      `Unsupported ${kind} id ${node.id}; supported ${kind} ids: ${list(supported)}`,
    );
  return { node, id: node.id };
}
function int(value: unknown, what: string, min: number, max: number): number {
  if (
    !Number.isInteger(value) ||
    (value as number) < min ||
    (value as number) > max
  )
    throw new Bad(`${what} must be an integer from ${min} to ${max}`);
  return value as number;
}
function text(value: unknown, what: string, max = 200): string {
  if (typeof value !== "string" || value === "" || value.length > max)
    throw new Bad(
      `${what} must be a non-empty string of at most ${max} characters`,
    );
  return value;
}
function levelOfNumber(value: unknown): EventLevel {
  const found = LEVELS_ASCENDING.find(
    (level) => String(LEVEL_NUMBER[level]) === String(value),
  );
  if (!found)
    throw new Bad(
      `LevelFilter level must be one of ${LEVELS_ASCENDING.map((l) => LEVEL_NUMBER[l]).join(", ")}`,
    );
  return found;
}
function windowSeconds(interval: unknown): number {
  const match =
    typeof interval === "string" ? /^([1-9]\d*)([mhd])$/.exec(interval) : null;
  if (!match)
    throw new Bad(
      "interval must be a number of m, h or d, for example 15m, 1h or 1d",
    );
  const seconds =
    Number(match[1]) * INTERVAL_UNIT_SEC[match[2] as "m" | "h" | "d"];
  if (
    seconds < ALERT_LIMITS.minWindowSec ||
    seconds > ALERT_LIMITS.maxWindowSec
  )
    throw new Bad("interval must be from 1m to 1d");
  return seconds;
}
function intervalOf(windowSec: number): string {
  if (windowSec % 86_400 === 0) return `${windowSec / 86_400}d`;
  if (windowSec % 3600 === 0) return `${windowSec / 3600}h`;
  return `${Math.max(1, Math.floor(windowSec / 60))}m`;
}

/** The request body to a rule without its id; every refusal is a `Bad`. */
function parseRule(
  body: unknown,
  channels: ReadonlySet<string>,
): Omit<AlertRule, "id"> {
  if (!isObject(body)) throw new Bad("The body must be a JSON object");
  for (const key of Object.keys(body))
    if (!BODY_FIELDS.has(key) && !IGNORED_FIELDS.has(key))
      throw new Bad(`Unsupported field ${key}`);
  const name = text(body.name, "name", ALERT_LIMITS.maxNameLength);
  let enabled = true;
  if (body.status !== undefined) {
    if (body.status !== "active" && body.status !== "disabled")
      throw new Bad("status must be active or disabled");
    enabled = body.status === "active";
  }
  if (body.owner !== undefined && body.owner !== null)
    throw new Bad("owner is not supported: rules have no owner");
  for (const key of ["actionMatch", "filterMatch"] as const) {
    const value = body[key];
    if (
      value !== undefined &&
      value !== "all" &&
      !(key === "actionMatch" && value === "any")
    )
      throw new Bad(
        key === "actionMatch"
          ? "actionMatch must be all or any (a rule has exactly one condition)"
          : "filterMatch must be all",
      );
  }
  const frequency = int(
    body.frequency,
    "frequency (minutes)",
    1,
    MAX_FREQUENCY_MIN,
  );

  // Exactly one condition: errtraq's trigger.
  if (!Array.isArray(body.conditions) || body.conditions.length !== 1)
    throw new Bad(
      `conditions must hold exactly one condition; supported condition ids: ${list(Object.keys(CONDITIONS))}`,
    );
  const { node: condition, id: conditionId } = nodeId(
    body.conditions[0],
    "condition",
    Object.keys(CONDITIONS),
  );
  let trigger: AlertRule["trigger"];
  let freq: AlertRule["frequency"];
  if (conditionId === COND_FREQUENCY) {
    strictKeys(
      condition,
      ["id", "value", "interval"],
      "the frequency condition",
    );
    trigger = "frequency";
    // Sentry fires when the count is more than `value`: the first crossing is `value + 1`.
    freq = {
      events:
        int(condition.value, "value", 0, ALERT_LIMITS.maxFrequencyEvents - 1) +
        1,
      windowSec: windowSeconds(condition.interval),
    };
  } else {
    strictKeys(condition, ["id"], "the condition");
    trigger =
      conditionId === COND_NEW
        ? "new-issue"
        : conditionId === COND_REGRESSION
          ? "regression"
          : "resolved";
  }

  const filters: AlertFilters = {};
  if (body.environment !== undefined && body.environment !== null)
    filters.environments = [text(body.environment, "environment", 64)];
  if (body.filters !== undefined && !Array.isArray(body.filters))
    throw new Bad("filters must be a list");
  const tags: Record<string, string> = {};
  const seen = new Set<string>();
  const once = (id: string) => {
    if (seen.has(id)) throw new Bad(`${id} may appear at most once`);
    seen.add(id);
  };
  for (const raw of (body.filters as unknown[] | undefined) ?? []) {
    const { node, id } = nodeId(raw, "filter", Object.keys(FILTERS));
    if (id === FILTER_TAG) {
      strictKeys(node, ["id", "key", "match", "value"], "TaggedEventFilter");
      if (node.match !== "eq")
        throw new Bad("TaggedEventFilter match must be eq");
      const key = text(node.key, "TaggedEventFilter key", 64);
      if (key in tags) throw new Bad(`Tag ${key} is filtered twice`);
      tags[key] = text(node.value, "TaggedEventFilter value");
      continue;
    }
    once(id);
    if (id === FILTER_AGE) {
      strictKeys(
        node,
        ["id", "comparison_type", "value", "time"],
        "AgeComparisonFilter",
      );
      if (node.comparison_type !== "older")
        throw new Bad("AgeComparisonFilter comparison_type must be older");
      const unit = TIME_UNIT_SEC[node.time as keyof typeof TIME_UNIT_SEC];
      if (!unit || !Object.hasOwn(TIME_UNIT_SEC, node.time as string))
        throw new Bad(
          "AgeComparisonFilter time must be minute, hour, day or week",
        );
      filters.minIssueAgeSec =
        int(
          node.value,
          "AgeComparisonFilter value",
          1,
          ALERT_LIMITS.maxIssueAgeSec,
        ) * unit;
    } else if (id === FILTER_LEVEL) {
      strictKeys(node, ["id", "match", "level"], "LevelFilter");
      const at = LEVELS_ASCENDING.indexOf(levelOfNumber(node.level));
      if (node.match === "eq")
        filters.levels = [LEVELS_ASCENDING[at] as EventLevel];
      else if (node.match === "gte")
        filters.levels = LEVELS_ASCENDING.slice(at);
      else if (node.match === "lte")
        filters.levels = LEVELS_ASCENDING.slice(0, at + 1);
      else throw new Bad("LevelFilter match must be eq, gte or lte");
    } else if (id === FILTER_LEVELS) {
      strictKeys(node, ["id", "levels"], "LevelsFilter");
      if (!Array.isArray(node.levels))
        throw new Bad("LevelsFilter levels must be a list");
      filters.levels = node.levels.map((level) => {
        if (!LEVELS_ASCENDING.includes(level as EventLevel))
          throw new Bad(
            `LevelsFilter levels: one of ${list(LEVELS_ASCENDING)}`,
          );
        return level as EventLevel;
      });
    } else if (id === FILTER_ENVIRONMENTS) {
      strictKeys(node, ["id", "environments"], "EnvironmentsFilter");
      if (filters.environments)
        throw new Bad(
          `Use either environment or EnvironmentsFilter; ${NOTE_ENV}`,
        );
      if (!Array.isArray(node.environments))
        throw new Bad("EnvironmentsFilter environments must be a list");
      filters.environments = node.environments.map((v) =>
        text(v, "environment", 64),
      );
    } else {
      strictKeys(node, ["id", "releases"], "ReleasesFilter");
      if (!Array.isArray(node.releases))
        throw new Bad("ReleasesFilter releases must be a list");
      filters.releases = node.releases.map((v) => text(v, "release"));
    }
  }
  if (Object.keys(tags).length > 0) filters.tags = tags;

  // Actions: one per channel, `service` is the channel name.
  if (!Array.isArray(body.actions) || body.actions.length === 0)
    throw new Bad(
      `actions must hold at least one action; supported action ids: ${ACTION_NOTIFY}`,
    );
  const named: string[] = [];
  for (const raw of body.actions) {
    const { node } = nodeId(raw, "action", [ACTION_NOTIFY]);
    strictKeys(node, ["id", "service"], "the action");
    const channel = text(node.service, "service (a channel name)", 64);
    if (!channels.has(channel))
      throw new Bad(
        `Unknown channel ${channel}; defined channels: ${list(channels)}`,
      );
    named.push(channel);
  }
  return {
    name,
    enabled,
    trigger,
    ...(freq ? { frequency: freq } : {}),
    filters,
    channels: named,
    throttleSec: frequency * 60,
  };
}

function contiguous(levels: EventLevel[]): boolean {
  const at = levels
    .map((level) => LEVELS_ASCENDING.indexOf(level))
    .sort((a, b) => a - b);
  return at.every(
    (value, index) => index === 0 || value === (at[index - 1] ?? 0) + 1,
  );
}
function levelNode(levels: EventLevel[]): Json {
  const unique = [...new Set(levels)].sort(
    (a, b) => LEVEL_NUMBER[a] - LEVEL_NUMBER[b],
  );
  const first = unique[0] as EventLevel;
  const last = unique[unique.length - 1] as EventLevel;
  if (unique.length === 1)
    return {
      id: FILTER_LEVEL,
      match: "eq",
      level: String(LEVEL_NUMBER[first]),
    };
  if (contiguous(unique) && last === "fatal")
    return {
      id: FILTER_LEVEL,
      match: "gte",
      level: String(LEVEL_NUMBER[first]),
    };
  if (contiguous(unique) && first === "debug")
    return {
      id: FILTER_LEVEL,
      match: "lte",
      level: String(LEVEL_NUMBER[last]),
    };
  return { id: FILTER_LEVELS, levels: unique };
}

/**
 * The rule as the API shows it. `lastTriggered` is Sentry's field name for the time the rule last
 * fired: the ISO timestamp the notifier recorded after a delivery, or `null` (never delivered, or
 * the record expired or is unavailable).
 */
function ruleJson(
  rule: AlertRule,
  projectSlug: string,
  lastTriggered: string | null,
): Json {
  const conditions: Json[] = [
    rule.trigger === "frequency" && rule.frequency
      ? {
          id: COND_FREQUENCY,
          value: rule.frequency.events - 1,
          interval: intervalOf(rule.frequency.windowSec),
        }
      : {
          id:
            rule.trigger === "new-issue"
              ? COND_NEW
              : rule.trigger === "regression"
                ? COND_REGRESSION
                : COND_RESOLVED,
        },
  ];
  const filters: Json[] = [];
  const f = rule.filters;
  if (f.levels && f.levels.length > 0) filters.push(levelNode(f.levels));
  if (f.minIssueAgeSec !== undefined) {
    const unit = (["week", "day", "hour", "minute"] as const).find(
      (u) =>
        f.minIssueAgeSec !== undefined &&
        f.minIssueAgeSec % TIME_UNIT_SEC[u] === 0,
    );
    filters.push({
      id: FILTER_AGE,
      comparison_type: "older",
      value: unit
        ? f.minIssueAgeSec / TIME_UNIT_SEC[unit]
        : Math.ceil(f.minIssueAgeSec / 60),
      time: unit ?? "minute",
    });
  }
  for (const [key, value] of Object.entries(f.tags ?? {}))
    filters.push({ id: FILTER_TAG, key, match: "eq", value });
  if (f.releases && f.releases.length > 0)
    filters.push({ id: FILTER_RELEASES, releases: f.releases });
  const environments = f.environments ?? [];
  if (environments.length > 1)
    filters.push({ id: FILTER_ENVIRONMENTS, environments });
  return {
    id: rule.id,
    name: rule.name,
    status: rule.enabled ? "active" : "disabled",
    conditions,
    filters,
    actions: rule.channels.map((service) => ({ id: ACTION_NOTIFY, service })),
    actionMatch: "all",
    filterMatch: "all",
    frequency: Math.ceil(rule.throttleSec / 60),
    environment: environments.length === 1 ? (environments[0] as string) : null,
    owner: null,
    projects: [projectSlug],
    createdBy: null,
    snooze: false,
    lastTriggered,
  };
}

/** The version a client presents: a strong entity tag of the project's whole rule set. */
const etagOf = (project: Project) => `"${project.alertRulesVersion ?? 0}"`;
function ifMatchOk(header: string | undefined, project: Project): boolean {
  if (header === undefined) return false;
  const current = etagOf(project);
  return header
    .split(",")
    .map((tag) => tag.trim().replace(/^W\//, ""))
    .some((tag) => tag === "*" || tag === current);
}

export interface AlertRoutesOptions {
  store: ActiveStore;
  ids: IdGen;
  /**
   * The stack's channels: name and type only, never a reference. Absent, every rules route
   * answers 501 (after the scope and project checks).
   */
  channels?: Readonly<Record<string, { type: AlertChannelType }>>;
  /**
   * Where the notifier records the last-fired time of each rule (`alert:last:<ruleId>`); read
   * only, for `lastTriggered`. Absent, or when a read fails, `lastTriggered` is `null`.
   */
  kv?: Pick<KV, "get">;
  logger?: Partial<Pick<Logger, "warn">>;
  /** The project of the request when it belongs to the principal's organization. */
  project(c: Context<ApiEnv>): Promise<Project | null>;
}

/** Registers `/api/0/projects/:org/:project/rules` and its children; scopes are checked here. */
export function addAlertRoutes(app: Hono<ApiEnv>, options: AlertRoutesOptions) {
  const { store, ids } = options;
  const base = "/api/0/projects/:org/:project/rules";
  const channelNames = new Set(Object.keys(options.channels ?? {}));
  const denied = (c: Context<ApiEnv>, scope: "alerts:read" | "alerts:write") =>
    c.get("token").scopes.includes(scope)
      ? null
      : c.json({ detail: "Insufficient scope" }, 403);
  /** Scope, then project, then the stack gate: the shared prefix of every route. */
  async function open(
    c: Context<ApiEnv>,
    scope: "alerts:read" | "alerts:write",
  ) {
    const refusal = denied(c, scope);
    if (refusal) return { response: refusal };
    const project = await options.project(c);
    if (!project) return { response: c.json({ detail: "Not found" }, 404) };
    if (!options.channels)
      return {
        response: c.json(
          {
            detail: "Alert rules are unavailable: the stack defines no alerts",
          },
          501,
        ),
      };
    return { project };
  }
  const rulesOf = (project: Project) => project.alertRules ?? [];
  /** The last-fired time of a rule; a KV failure or an unreadable value shows as `null`. */
  const lastTriggered = async (rule: AlertRule): Promise<string | null> => {
    if (!options.kv) return null;
    try {
      const value = await options.kv.get(alertLastKey(rule.id));
      return value !== null && Number.isFinite(Date.parse(value))
        ? value
        : null;
    } catch (error) {
      options.logger?.warn?.("Alert last-fired time could not be read", {
        ruleId: rule.id,
        error: error instanceof Error ? error.name : "unknown",
      });
      return null;
    }
  };
  const render = async (rule: AlertRule, project: Project): Promise<Json> =>
    ruleJson(rule, project.slug, await lastTriggered(rule));
  const reply = (
    c: Context<ApiEnv>,
    project: Project,
    body: unknown,
    status: 200 | 201,
  ) => {
    c.header("ETag", etagOf(project));
    return c.json(body, status);
  };
  const noQuery = (c: Context<ApiEnv>, allowed: string[] = []) => {
    const bad = Object.keys(c.req.query()).find(
      (key) => !allowed.includes(key),
    );
    return bad ? c.json({ detail: `Unsupported filter: ${bad}` }, 400) : null;
  };

  /** Write the whole rule set: the version check, the validation, the bump. */
  async function write(
    c: Context<ApiEnv>,
    project: Project,
    next: AlertRule[],
  ): Promise<{ project: Project } | { response: Response }> {
    const header = c.req.header("If-Match");
    if (header === undefined)
      return {
        response: c.json(
          {
            detail:
              "If-Match is required: send the ETag of your last read of the rules",
          },
          428,
        ),
      };
    // The early compare gives the common stale edit its 409 without a write; the conditional put
    // below is what closes the race between this read and the write.
    const fresh = await store.projects.get(project.id);
    if (!fresh) return { response: c.json({ detail: "Not found" }, 404) };
    if (!ifMatchOk(header, fresh))
      return {
        response: c.json(
          { detail: "The rules changed since you read them; reload and retry" },
          409,
        ),
      };
    let rules: AlertRule[];
    try {
      // Limits and ids over the whole list; channel names only for the rule being written
      // (`parseRule` did that), so a rule orphaned by a channel the stack dropped cannot block
      // writes to the others, and can still be edited, repaired or deleted.
      rules = validateAlertRules(next);
    } catch (error) {
      if (error instanceof AlertRuleError)
        return { response: c.json({ detail: error.message }, 400) };
      throw error;
    }
    const written: Project = {
      ...fresh,
      alertRules: rules,
      alertRulesVersion: (fresh.alertRulesVersion ?? 0) + 1,
    };
    try {
      await store.projects.put(written, {
        expectedVersion: fresh.alertRulesVersion ?? 0,
      });
    } catch (error) {
      if (error instanceof VersionConflictError)
        return {
          response: c.json(
            {
              detail: "The rules changed since you read them; reload and retry",
            },
            409,
          ),
        };
      throw error;
    }
    return { project: written };
  }
  async function readBody(c: Context<ApiEnv>): Promise<unknown | Response> {
    const raw = await c.req.text();
    if (new TextEncoder().encode(raw).length > MAX_BODY_BYTES)
      return c.json({ detail: "The body is too large" }, 413);
    try {
      return JSON.parse(raw);
    } catch {
      return c.json({ detail: "The body must be JSON" }, 400);
    }
  }
  const parsed = (c: Context<ApiEnv>, body: unknown) => {
    try {
      return { rule: parseRule(body, channelNames) };
    } catch (error) {
      if (error instanceof Bad)
        return { response: c.json({ detail: error.message }, 400) };
      throw error;
    }
  };

  // Registered before `/:id`, which would take `configuration` for an id.
  app.get(`${base}/configuration`, async (c) => {
    const opened = await open(c, "alerts:read");
    if ("response" in opened) return opened.response;
    return c.json({
      conditions: Object.entries(CONDITIONS).map(([id, label]) => ({
        id,
        label,
        enabled: true,
      })),
      filters: Object.entries(FILTERS).map(([id, label]) => ({
        id,
        label,
        enabled: true,
      })),
      actions: [
        {
          id: ACTION_NOTIFY,
          label: "Send a notification via a channel",
          enabled: true,
          // The stack's channels: names and types only.
          services: Object.entries(options.channels ?? {}).map(
            ([slug, { type }]) => ({
              slug,
              name: slug,
              type,
            }),
          ),
        },
      ],
      limits: {
        maxRules: ALERT_LIMITS.maxRules,
        maxChannelsPerRule: ALERT_LIMITS.maxChannelsPerRule,
      },
    });
  });
  app.get(base, async (c) => {
    const opened = await open(c, "alerts:read");
    if ("response" in opened) return opened.response;
    const refusal = noQuery(c, ["expand"]);
    if (refusal) return refusal;
    const { project } = opened;
    return reply(
      c,
      project,
      await Promise.all(rulesOf(project).map((rule) => render(rule, project))),
      200,
    );
  });
  app.get(`${base}/:id`, async (c) => {
    const opened = await open(c, "alerts:read");
    if ("response" in opened) return opened.response;
    const refusal = noQuery(c, ["expand"]);
    if (refusal) return refusal;
    const { project } = opened;
    const rule = rulesOf(project).find((r) => r.id === c.req.param("id"));
    return rule
      ? reply(c, project, await render(rule, project), 200)
      : c.json({ detail: "Not found" }, 404);
  });
  app.post(base, async (c) => {
    const opened = await open(c, "alerts:write");
    if ("response" in opened) return opened.response;
    const body = await readBody(c);
    if (body instanceof Response) return body;
    const result = parsed(c, body);
    if ("response" in result) return result.response;
    const existing = new Set(rulesOf(opened.project).map((r) => r.id));
    let id = ids.next();
    while (existing.has(id)) id = ids.next();
    const rule: AlertRule = { id, ...result.rule };
    const written = await write(c, opened.project, [
      ...rulesOf(opened.project),
      rule,
    ]);
    if ("response" in written) return written.response;
    return reply(c, written.project, await render(rule, written.project), 201);
  });
  app.put(`${base}/:id`, async (c) => {
    const opened = await open(c, "alerts:write");
    if ("response" in opened) return opened.response;
    const id = c.req.param("id");
    if (!rulesOf(opened.project).some((r) => r.id === id))
      return c.json({ detail: "Not found" }, 404);
    const body = await readBody(c);
    if (body instanceof Response) return body;
    const result = parsed(c, body);
    if ("response" in result) return result.response;
    const rule: AlertRule = { id, ...result.rule };
    const written = await write(
      c,
      opened.project,
      rulesOf(opened.project).map((r) => (r.id === id ? rule : r)),
    );
    if ("response" in written) return written.response;
    return reply(c, written.project, await render(rule, written.project), 200);
  });
  app.delete(`${base}/:id`, async (c) => {
    const opened = await open(c, "alerts:write");
    if ("response" in opened) return opened.response;
    const id = c.req.param("id");
    if (!rulesOf(opened.project).some((r) => r.id === id))
      return c.json({ detail: "Not found" }, 404);
    const written = await write(
      c,
      opened.project,
      rulesOf(opened.project).filter((r) => r.id !== id),
    );
    if ("response" in written) return written.response;
    c.header("ETag", etagOf(written.project));
    return c.body(null, 204);
  });
}
