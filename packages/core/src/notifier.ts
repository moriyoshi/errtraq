import {
  type AlertFailureReason,
  type AlertSenderOptions,
  type AlertSendOutcome,
  renderAlert,
  sendAlert,
} from "./alert-channels.js";
import {
  ALERT_LAST_TTL_SEC,
  type AlertChannelConfig,
  type AlertNotification,
  alertLastKey,
  NOTIFICATIONS_TOPIC,
} from "./alerts.js";
import type { AlertRule, Project } from "./domain.js";
import type {
  ActiveStore,
  BatchHandler,
  BatchResult,
  Delivery,
  KV,
  Logger,
  SecretSource,
} from "./ports.js";

export interface NotifierOptions {
  /** Read access to projects (and their org), issues and events. */
  store: Pick<ActiveStore, "projects" | "issues" | "events">;
  secrets: SecretSource;
  /**
   * Where the last-fired time of a rule is recorded (`alert:last:<ruleId>`, the durable KV group,
   * `write` only). Absent (the stack left the grant out, see `alerts.lastTriggered`), nothing is
   * recorded; a failed write is logged and never fails or retries the notification.
   */
  kv?: Pick<KV, "put">;
  /** The stack's `alerts.channels`. */
  channels: Readonly<Record<string, AlertChannelConfig>>;
  logger: Logger;
  /** The deployment's public origin, for links in the rendering. */
  publicUrl?: string;
  /**
   * Whether the queue can delay a retry (`capabilities.delay`). Without it a 429 retries by queue
   * policy and `Retry-After` is not used.
   */
  retryDelay?: boolean;
  /** Sender settings; `allowInsecureLoopback` is test-only and no stack schema exposes it. */
  sender?: AlertSenderOptions;
}

const isNotification = (body: unknown): body is AlertNotification => {
  if (!body || typeof body !== "object") return false;
  const value = body as Partial<AlertNotification>;
  return (
    value.version === 1 &&
    typeof value.ruleId === "string" &&
    typeof value.projectId === "string" &&
    typeof value.issueId === "string" &&
    typeof value.trigger === "string" &&
    typeof value.firedAt === "string" &&
    (value.eventId === undefined || typeof value.eventId === "string")
  );
};

type ChannelResult = (
  | { action: "ack" }
  | { action: "retry"; delaySec?: number }
) & { delivered?: true };

/**
 * The `notifier` role: consumes `notifications`, loads the project, rule, issue (and event),
 * renders one body per channel of the rule, sends it and classifies the outcome.
 *
 * - A message whose rule was deleted or disabled since, or whose project or issue is gone, is
 *   acknowledged (debug log): nothing to say any more. A malformed body is acknowledged with a
 *   warning (a retry cannot fix it).
 * - Delivery is at least once. A rule with several channels sends to each; when one of them must
 *   be retried the whole message is retried, so the channels that already accepted it see a
 *   duplicate carrying the same `X-Errtraq-Delivery` key.
 * - 2xx acknowledges; 429 retries with the `Retry-After` delay when the queue can delay; 5xx,
 *   timeouts and network errors retry by the queue policy (the DLQ holds the exhausted ones); a
 *   3xx, any other 4xx and a policy refusal are acknowledged and logged.
 * - After at least one channel accepted the message (a 2xx) the rule's last-fired time (the
 *   notification's `firedAt`, so a redelivery writes the same value) goes to `alert:last:<ruleId>`
 *   with a 90 day TTL. The write is best effort: a KV failure is logged and changes nothing.
 * - Logs carry the rule, project and channel name and the failure class, never a URL or secret.
 *   Secret reads are cached for one invocation.
 */
export class NotifierService {
  constructor(private readonly options: NotifierOptions) {}

  readonly handle: BatchHandler = async (batch) => {
    const secrets = new Map<string, Promise<string>>();
    const read = (identifier: string): Promise<string> => {
      let value = secrets.get(identifier);
      if (!value) {
        value = this.options.secrets.read(identifier);
        secrets.set(identifier, value);
        // A failed read is not cached: another delivery of the batch may succeed.
        value.catch(() => secrets.delete(identifier));
      }
      return value;
    };
    return Promise.all(
      batch.map(async (delivery): Promise<BatchResult[number]> => {
        try {
          const result = await this.deliver(delivery, read);
          return result.action === "ack"
            ? { deliveryId: delivery.id, action: "ack" }
            : {
                deliveryId: delivery.id,
                action: "retry",
                ...(result.delaySec === undefined
                  ? {}
                  : { delaySec: result.delaySec }),
              };
        } catch (error) {
          this.options.logger.error("Alert delivery failed", {
            error: error instanceof Error ? error.name : "unknown",
            // SecretReadError messages are built from fixed phrases and never carry a value.
            ...(error instanceof Error && error.name === "SecretReadError"
              ? { reason: error.message }
              : {}),
          });
          return { deliveryId: delivery.id, action: "retry" };
        }
      }),
    );
  };

  private async deliver(
    delivery: Delivery,
    read: (identifier: string) => Promise<string>,
  ): Promise<ChannelResult> {
    const { logger, store } = this.options;
    if (
      delivery.topic !== NOTIFICATIONS_TOPIC ||
      !isNotification(delivery.message.body)
    ) {
      logger.warn("Dropped a malformed notification", {
        topic: delivery.topic,
      });
      return { action: "ack" };
    }
    const notification = delivery.message.body;
    const { ruleId, projectId } = notification;
    const project = await store.projects.get(notification.projectId);
    const rule: AlertRule | undefined = project?.alertRules?.find(
      (item) => item.id === ruleId,
    );
    if (!project || !rule?.enabled) {
      logger.debug("Skipped a notification: rule deleted or disabled", {
        ruleId,
        projectId,
      });
      return { action: "ack" };
    }
    const issue = await store.issues.get(projectId, notification.issueId);
    if (!issue) {
      logger.debug("Skipped a notification: issue gone", { ruleId, projectId });
      return { action: "ack" };
    }
    const event = notification.eventId
      ? await store.events.get(projectId, notification.eventId)
      : null;
    const org = this.options.publicUrl
      ? await store.projects.getOrg(project.orgId)
      : null;
    const input = {
      key: delivery.message.key,
      trigger: notification.trigger,
      firedAt: notification.firedAt,
      rule: { id: rule.id, name: rule.name },
      project: {
        id: project.id,
        slug: project.slug,
        name: project.name,
        ...(org ? { orgSlug: org.slug } : {}),
      },
      issue,
      event,
      ...(this.options.publicUrl ? { publicUrl: this.options.publicUrl } : {}),
    };
    const results = await Promise.all(
      rule.channels.map((name) =>
        this.sendToChannel(name, rule, project, input, read),
      ),
    );
    if (results.some((result) => result.delivered))
      await this.recordLastFired(rule.id, project.id, notification.firedAt);
    const retries = results.filter((result) => result.action === "retry");
    if (!retries.length) return { action: "ack" };
    const delays = retries.flatMap((result) =>
      result.action === "retry" && result.delaySec !== undefined
        ? [result.delaySec]
        : [],
    );
    return {
      action: "retry",
      ...(delays.length ? { delaySec: Math.max(...delays) } : {}),
    };
  }

  private async recordLastFired(
    ruleId: string,
    projectId: string,
    firedAt: string,
  ): Promise<void> {
    const { kv, logger } = this.options;
    if (!kv) return;
    try {
      await kv.put(alertLastKey(ruleId), firedAt, {
        ttlSec: ALERT_LAST_TTL_SEC,
      });
    } catch (error) {
      logger.warn("Alert last-fired time could not be recorded", {
        ruleId,
        projectId,
        error: error instanceof Error ? error.name : "unknown",
      });
    }
  }

  private async sendToChannel(
    name: string,
    rule: AlertRule,
    project: Project,
    input: Parameters<typeof renderAlert>[1],
    read: (identifier: string) => Promise<string>,
  ): Promise<ChannelResult> {
    const { logger } = this.options;
    const fields = { ruleId: rule.id, projectId: project.id, channel: name };
    const channel = this.options.channels[name];
    if (!channel) {
      logger.warn("Alert channel is not defined in the stack", fields);
      return { action: "ack" };
    }
    let outcome: AlertSendOutcome;
    try {
      const url = (await read(channel.urlRef)).trim();
      const signingSecret = channel.signingSecretRef
        ? await read(channel.signingSecretRef)
        : undefined;
      const { body } = renderAlert(channel.type, input);
      outcome = await sendAlert(
        {
          type: channel.type,
          url,
          body,
          deliveryKey: input.key,
          ...(signingSecret ? { signingSecret } : {}),
        },
        {
          ...this.options.sender,
          ...(this.options.retryDelay === false ? { maxRetryDelaySec: 0 } : {}),
        },
      );
    } catch (error) {
      // The secret store failed or has no such secret: transient as far as we can tell.
      logger.warn("Alert secret could not be read", {
        ...fields,
        error: error instanceof Error ? error.name : "unknown",
      });
      return { action: "retry" };
    }
    if (outcome.status === "delivered") {
      logger.info("Alert delivered", {
        ...fields,
        httpStatus: outcome.httpStatus,
      });
      return { action: "ack", delivered: true };
    }
    const detail = {
      ...fields,
      reason: outcome.reason satisfies AlertFailureReason,
      ...(outcome.httpStatus === undefined
        ? {}
        : { httpStatus: outcome.httpStatus }),
    };
    if (outcome.status === "retry") {
      logger.warn("Alert delivery will be retried", detail);
      return {
        action: "retry",
        ...(outcome.delaySec === undefined
          ? {}
          : { delaySec: outcome.delaySec }),
      };
    }
    logger.error("Alert delivery failed permanently", detail);
    return { action: "ack" };
  }
}
