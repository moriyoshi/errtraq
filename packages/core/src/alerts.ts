import { z } from "zod";
import type {
  AlertRule,
  AlertTrigger,
  EventId,
  EventLevel,
  Issue,
  IssueId,
  Project,
  ProjectId,
  StoredEvent,
  Timestamp,
} from "./domain.js";
import type {
  Clock,
  KV,
  Logger,
  Message,
  ProjectRepo,
  QueueProducer,
  RecordResult,
} from "./ports.js";

/**
 * Alerts (M7a). Rules live on `Project.alertRules`; channels (the destinations) are defined by
 * the operator in the stack (`alerts.channels`) and rules name them. The role that learns a
 * transition (the direct consumer after `recordEvent`, the record handler after `recordEvents`,
 * and the API on a status change to `resolved`) evaluates the rules in memory, takes KV markers,
 * and publishes one small message per fired rule on the `notifications` topic. The notifier
 * (`NotifierService`, M7b) consumes it.
 *
 * Guarantee: notifications are at least once from the trigger the evaluating role observed. A
 * crash (or a failed publish) after the store commit and before the publish loses that alert,
 * because a redelivery finds the event already stored (`inserted: false`) and sees no transition.
 * Closing that window needs a transactional outbox inside `recordEvent` in every store; it is
 * not part of M7. A duplicate notification is possible (a crash after the publish, redelivery of
 * the notification), so the message key is the receiver's dedupe handle.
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
export interface AlertsStackConfig {
  channels: Record<string, AlertChannelConfig>;
}

/** C0 control characters and DEL. */
const hasControl = (value: string): boolean => {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
};
const CHANNEL_NAME = /^[a-z][a-z0-9_-]{0,31}$/;
const RULE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SECRET_REF = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => !/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(value), {
    message:
      "must be a secret identifier, not a URL: the destination URL is a secret and is never written in the stack",
  })
  .refine((value) => !hasControl(value) && !/\s/.test(value), {
    message: "must not contain whitespace or control characters",
  });
const channelSchema = z
  .strictObject({
    type: z.enum(ALERT_CHANNEL_TYPES),
    urlRef: SECRET_REF,
    signingSecretRef: SECRET_REF.optional(),
  })
  .refine(
    (channel) =>
      channel.signingSecretRef === undefined || channel.type === "webhook",
    {
      path: ["signingSecretRef"],
      message: "Only a webhook channel can sign its body",
    },
  );
/** The stack's `alerts` section: at least one channel, names fixed, secret references only. */
export const alertsStackSchema: z.ZodType<AlertsStackConfig> = z.strictObject({
  channels: z
    .record(
      z.string().regex(CHANNEL_NAME, "Invalid channel name"),
      channelSchema,
    )
    .refine((channels) => Object.keys(channels).length >= 1, {
      message: "alerts needs at least one channel",
    })
    .refine(
      (channels) => Object.keys(channels).length <= ALERT_LIMITS.maxChannels,
      { message: `At most ${ALERT_LIMITS.maxChannels} channels` },
    ),
});

const LEVELS = ["fatal", "error", "warning", "info", "debug"] as const;
const printable = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((value) => !hasControl(value), {
      message: "must not contain control characters",
    });
const valueList = <T extends z.ZodType>(item: T) =>
  z.array(item).min(1).max(ALERT_LIMITS.maxFilterValues);
const filtersSchema = z.strictObject({
  levels: valueList(z.enum(LEVELS)).optional(),
  environments: valueList(printable(64)).optional(),
  releases: valueList(printable(200)).optional(),
  tags: z
    .record(
      printable(64).refine((key) => key !== "__proto__", {
        message: "Reserved tag key",
      }),
      printable(200),
    )
    .refine((tags) => Object.keys(tags).length <= ALERT_LIMITS.maxTags, {
      message: `At most ${ALERT_LIMITS.maxTags} tags`,
    })
    .optional(),
  minIssueAgeSec: z
    .number()
    .int()
    .min(1)
    .max(ALERT_LIMITS.maxIssueAgeSec)
    .optional(),
});
const ruleSchema = z
  .strictObject({
    id: z.string().regex(RULE_ID, "Invalid rule id"),
    name: printable(ALERT_LIMITS.maxNameLength),
    enabled: z.boolean(),
    trigger: z.enum(["new-issue", "regression", "resolved", "frequency"]),
    frequency: z
      .strictObject({
        events: z.number().int().min(1).max(ALERT_LIMITS.maxFrequencyEvents),
        windowSec: z
          .number()
          .int()
          .min(ALERT_LIMITS.minWindowSec)
          .max(ALERT_LIMITS.maxWindowSec),
      })
      .optional(),
    filters: filtersSchema,
    channels: z
      .array(z.string().regex(CHANNEL_NAME, "Invalid channel name"))
      .min(1)
      .max(ALERT_LIMITS.maxChannelsPerRule),
    throttleSec: z
      .number()
      .int()
      .min(ALERT_LIMITS.minThrottleSec)
      .max(ALERT_LIMITS.maxThrottleSec),
  })
  .superRefine((rule, ctx) => {
    const issue = (path: (string | number)[], message: string) =>
      ctx.addIssue({ code: "custom", path, message });
    if (rule.trigger === "frequency" && !rule.frequency)
      issue(["frequency"], "The frequency trigger needs frequency");
    if (rule.trigger !== "frequency" && rule.frequency)
      issue(["frequency"], "Only the frequency trigger takes frequency");
    if (rule.trigger === "resolved")
      for (const key of ["environments", "releases", "tags"] as const)
        if (rule.filters[key] !== undefined)
          issue(
            ["filters", key],
            "A resolved rule has no event: only levels and minIssueAgeSec apply",
          );
    if (new Set(rule.channels).size !== rule.channels.length)
      issue(["channels"], "Duplicate channel");
  });

export class AlertRuleError extends RangeError {
  override name = "AlertRuleError";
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
  // The schema drops a `__proto__` key silently, which would widen the rule's tag filter.
  if (Array.isArray(input))
    for (const [index, item] of input.entries()) {
      const tags = (item as { filters?: { tags?: unknown } } | null)?.filters
        ?.tags;
      if (tags && typeof tags === "object" && Object.hasOwn(tags, "__proto__"))
        throw new AlertRuleError(
          `Invalid alert rules at ${index}.filters.tags: Reserved tag key`,
        );
    }
  const parsed = z
    .array(ruleSchema)
    .max(ALERT_LIMITS.maxRules, `At most ${ALERT_LIMITS.maxRules} rules`)
    .safeParse(input);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const path = first?.path.join(".");
    throw new AlertRuleError(
      `Invalid alert rules${path ? ` at ${path}` : ""}: ${first?.message ?? "invalid"}`,
    );
  }
  const rules = parsed.data as AlertRule[];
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

/** What the evaluating role observed. */
export type AlertTransition =
  | {
      kind: "event";
      issue: Issue;
      event: StoredEvent;
      /** The `RecordResult` of the store call that stored `event`. */
      inserted: boolean;
      isNew: boolean;
      isRegression: boolean;
    }
  | { kind: "resolved"; issue: Issue };

/** The body of a message on the `notifications` topic. */
export interface AlertNotification {
  version: 1;
  ruleId: string;
  projectId: ProjectId;
  issueId: IssueId;
  trigger: AlertTrigger;
  /** The event that fired the rule; absent for `resolved`. */
  eventId?: EventId;
  firedAt: Timestamp;
}
export const NOTIFICATIONS_TOPIC = "notifications";
/** The key a message carries: the receiver's dedupe handle (`X-Errtraq-Delivery`). */
export function alertMessageKey(notification: AlertNotification): string {
  return `alert/${notification.ruleId}/${notification.issueId}/${notification.trigger}/${notification.eventId ?? notification.firedAt}`;
}
/** KV key of the per-rule, per-issue throttle marker (`increment` returns 1 for one caller). */
export const alertSentKey = (ruleId: string, issueId: string): string =>
  `alert:sent:${ruleId}:${issueId}`;
/** KV key of the fixed-window event counter of a frequency rule. */
export const alertFrequencyKey = (
  ruleId: string,
  issueId: string,
  windowStart: number,
): string => `alert:freq:${ruleId}:${issueId}:${windowStart}`;

function triggerApplies(rule: AlertRule, transition: AlertTransition): boolean {
  switch (rule.trigger) {
    case "new-issue":
      return transition.kind === "event" && transition.isNew;
    case "regression":
      return transition.kind === "event" && transition.isRegression;
    case "resolved":
      return transition.kind === "resolved";
    case "frequency":
      return transition.kind === "event";
  }
}
function filtersMatch(
  rule: AlertRule,
  transition: AlertTransition,
  nowMs: number,
): boolean {
  const { filters } = rule;
  const level: EventLevel =
    transition.kind === "event"
      ? transition.event.level
      : transition.issue.level;
  if (filters.levels && !filters.levels.includes(level)) return false;
  if (
    filters.minIssueAgeSec !== undefined &&
    nowMs - Date.parse(transition.issue.firstSeen) <
      filters.minIssueAgeSec * 1000
  )
    return false;
  if (transition.kind === "resolved") return true;
  const { event } = transition;
  if (
    filters.environments &&
    (event.environment === undefined ||
      !filters.environments.includes(event.environment))
  )
    return false;
  if (
    filters.releases &&
    (event.release === undefined || !filters.releases.includes(event.release))
  )
    return false;
  if (filters.tags)
    for (const [key, value] of Object.entries(filters.tags))
      if (!Object.hasOwn(event.tags, key) || event.tags[key] !== value)
        return false;
  return true;
}

export interface AlertEvaluationOptions {
  project: Pick<Project, "id" | "alertRules">;
  transition: AlertTransition;
  kv: KV;
  clock: Clock;
  /** Publishes the fired notifications on `notifications`. */
  producer: QueueProducer;
}
/**
 * Evaluate a project's enabled rules against one transition and publish what fires.
 *
 * - A redelivered event (`inserted: false`) fires nothing and takes no KV operation; a project
 *   without enabled rules costs nothing.
 * - Frequency and regression rules do not fire (nor count) for an issue whose status is
 *   `ignored` at evaluation time.
 * - Triggers: `new-issue` on `isNew`, `regression` on `isRegression`, `resolved` on a status
 *   change, `frequency` on every inserted event.
 * - Frequency: one `increment` on `alert:freq:<rule>:<issue>:<windowStart>` per matching event;
 *   the rule fires only on the call that returns exactly `frequency.events` (one atomic first
 *   crossing per window, also under concurrent increments).
 * - Throttle: `increment` on `alert:sent:<rule>:<issue>` with `ttlSec = throttleSec`; only the
 *   call that returns 1 passes.
 * - A failed publish (or KV failure) releases the markers taken by this call and rethrows, so a
 *   later event is not suppressed by an alert that was never sent. The frequency counter is
 *   not rolled back.
 *
 * Returns the notifications published, in rule order.
 */
export async function evaluateAlerts(
  options: AlertEvaluationOptions,
): Promise<AlertNotification[]> {
  const rules = options.project.alertRules?.filter((rule) => rule.enabled);
  const { transition } = options;
  if (!rules?.length) return [];
  if (transition.kind === "event" && !transition.inserted) return [];
  const firedAt = options.clock.now();
  const nowMs = Date.parse(firedAt);
  const issueId = transition.issue.id;
  const claimed: string[] = [];
  const fired: AlertNotification[] = [];
  const release = async () => {
    for (const key of claimed)
      try {
        await options.kv.delete(key);
      } catch {
        // Best effort: the marker expires after the throttle window anyway.
      }
  };
  try {
    for (const rule of rules) {
      if (!triggerApplies(rule, transition)) continue;
      if (!filtersMatch(rule, transition, nowMs)) continue;
      // An ignored issue is muted for the noisy triggers (Sentry skips archived issues too):
      // no frequency count is taken and no throttle marker is claimed.
      if (
        transition.issue.status === "ignored" &&
        (rule.trigger === "frequency" || rule.trigger === "regression")
      )
        continue;
      if (rule.trigger === "frequency" && rule.frequency) {
        const windowMs = rule.frequency.windowSec * 1000;
        const count = await options.kv.increment(
          alertFrequencyKey(rule.id, issueId, Math.floor(nowMs / windowMs)),
          1,
          { ttlSec: rule.frequency.windowSec },
        );
        if (count !== rule.frequency.events) continue;
      }
      const marker = alertSentKey(rule.id, issueId);
      if (
        (await options.kv.increment(marker, 1, {
          ttlSec: rule.throttleSec,
        })) !== 1
      )
        continue;
      claimed.push(marker);
      fired.push({
        version: 1,
        ruleId: rule.id,
        projectId: options.project.id,
        issueId,
        trigger: rule.trigger,
        ...(transition.kind === "event"
          ? { eventId: transition.event.eventId }
          : {}),
        firedAt,
      });
    }
    if (fired.length)
      await options.producer.send(
        NOTIFICATIONS_TOPIC,
        fired.map(
          (notification): Message => ({
            key: alertMessageKey(notification),
            body: notification,
          }),
        ),
      );
  } catch (error) {
    await release();
    throw error;
  }
  return fired;
}

export interface AlertEmitterOptions {
  kv: KV;
  clock: Clock;
  producer: QueueProducer;
  /** Read-only project lookup (rules live on the project). */
  projects: Pick<ProjectRepo, "get">;
  logger: Logger;
}
/**
 * The producer-side adapter of the evaluator for the roles that record events. A session caches
 * project reads for one handler invocation. `observe` never throws: an evaluation or publish
 * failure is logged (rule and project only, never a destination) and the delivery is
 * acknowledged, because a retry would find the event stored and fire nothing (see the guarantee
 * above), while failing it would block ingestion on a notification outage.
 */
export class AlertEmitter {
  constructor(private readonly options: AlertEmitterOptions) {}
  /** A status change to `resolved` (the API's one hook); never throws. */
  resolved(issue: Issue): Promise<void> {
    return this.session().resolved(issue);
  }
  session(): {
    observe(event: StoredEvent, result: RecordResult): Promise<void>;
    resolved(issue: Issue): Promise<void>;
  } {
    const projects = new Map<ProjectId, Promise<Project | null>>();
    const project = (id: ProjectId) => {
      let value = projects.get(id);
      if (!value) {
        value = this.options.projects.get(id);
        projects.set(id, value);
      }
      return value;
    };
    const run = async (
      projectId: ProjectId,
      transition: (project: Project) => AlertTransition | undefined,
    ) => {
      try {
        const found = await project(projectId);
        if (!found?.alertRules?.length) return;
        const next = transition(found);
        if (!next) return;
        await evaluateAlerts({
          project: found,
          transition: next,
          kv: this.options.kv,
          clock: this.options.clock,
          producer: this.options.producer,
        });
      } catch (error) {
        // The project read is not cached on failure, so the next event retries it.
        projects.delete(projectId);
        this.options.logger.error("Alert evaluation failed", {
          projectId,
          error: error instanceof Error ? error.name : "unknown",
        });
      }
    };
    return {
      observe: (event, result) =>
        run(event.projectId, () => ({
          kind: "event",
          issue: result.issue,
          event,
          inserted: result.inserted,
          isNew: result.isNew,
          isRegression: result.isRegression,
        })),
      resolved: (issue) =>
        run(issue.projectId, () => ({ kind: "resolved", issue })),
    };
  }
}
