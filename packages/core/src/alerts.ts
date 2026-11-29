import { z } from "zod";
import {
  ALERT_CHANNEL_TYPES,
  ALERT_LIMITS,
  type AlertsStackConfig,
  CHANNEL_NAME,
  hasControl,
} from "./alert-rules.js";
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
export {
  ALERT_CHANNEL_TYPES,
  ALERT_LIMITS,
  type AlertChannelConfig,
  type AlertChannelType,
  AlertRuleError,
  type AlertsStackConfig,
  validateAlertRules,
} from "./alert-rules.js";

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
