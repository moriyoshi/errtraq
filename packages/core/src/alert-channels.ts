import type { AlertChannelType } from "./alerts.js";
import type { AlertTrigger, Issue, StoredEvent } from "./domain.js";

/**
 * Alert channel senders (M7b): the URL policy, the per-channel payloads and the HTTPS call with
 * its outcome classification. Web-standard APIs only (fetch, WebCrypto, TextEncoder, URL), so it
 * bundles for Workers. The destination URL and the signing secret are inputs the notifier reads
 * from a `SecretSource` per send; nothing here logs, stores or returns them.
 */
export const ALERT_SENDER_LIMITS = {
  /** Total time from the request to the response headers. */
  timeoutMs: 5_000,
  /** The request body, for every channel. */
  maxBodyBytes: 64 * 1024,
  /** Teams Workflows webhook message size. */
  teamsMaxBytes: 28 * 1024,
  /** Discord `content`, in characters. */
  discordMaxChars: 2_000,
  /** Largest delay a 429 `Retry-After` is honoured for (the SQS maximum). */
  maxRetryDelaySec: 900,
} as const;

/** A destination the policy refuses. The message never names the URL. */
export class AlertUrlError extends Error {
  override name = "AlertUrlError";
}

const BLOCKED_HOSTS = new Set([
  "localhost",
  "metadata",
  "metadata.google.internal",
  "instance-data",
  "instance-data.ec2.internal",
  "metadata.azure.com",
]);
const BLOCKED_SUFFIXES = [
  ".localhost",
  ".local",
  ".localdomain",
  ".internal",
  ".intranet",
  ".home.arpa",
];
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const isLoopbackLiteral = (host: string): boolean =>
  /^127(?:\.\d{1,3}){3}$/.test(host) || host === "[::1]";

/**
 * The URL policy of a channel destination: https only, no credentials, no IP literal (the WHATWG
 * parser has already normalised the decimal, octal and hex spellings), no `localhost` or
 * metadata hostname, no single-label host. Redirects are refused by the sender, not here.
 *
 * `allowInsecureLoopback` is test-only: it additionally lets `http` and a loopback host
 * (`localhost`, `127.0.0.0/8`, `[::1]`) through, and nothing else. No stack schema exposes it.
 * Throws `AlertUrlError`; returns the parsed URL.
 */
export function checkAlertUrl(
  value: string,
  options: { allowInsecureLoopback?: boolean } = {},
): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new AlertUrlError("The destination is not a valid URL");
  }
  const host = url.hostname.toLowerCase().replace(/\.+$/, "");
  if (url.username || url.password)
    throw new AlertUrlError("The destination URL must not carry credentials");
  if (options.allowInsecureLoopback === true) {
    if (url.protocol !== "https:" && url.protocol !== "http:")
      throw new AlertUrlError("The destination must use http or https");
    if (host === "localhost" || isLoopbackLiteral(host)) return url;
  }
  if (url.protocol !== "https:")
    throw new AlertUrlError("The destination must use https");
  if (host.startsWith("[") || host.includes(":") || IPV4.test(host))
    throw new AlertUrlError("The destination must not be an IP literal");
  if (BLOCKED_HOSTS.has(host) || BLOCKED_SUFFIXES.some((s) => host.endsWith(s)))
    throw new AlertUrlError("The destination host is not allowed");
  if (!host.includes("."))
    throw new AlertUrlError("The destination host must be a qualified name");
  return url;
}

const encoder = new TextEncoder();
const bytesOf = (text: string): number => encoder.encode(text).length;

/** Truncate to at most `max` UTF-16 units without splitting a surrogate pair. */
export function truncateText(value: string, max: number): string {
  if (value.length <= max) return value;
  let end = Math.max(0, max - 1);
  const code = value.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${value.slice(0, end)}…`;
}

/** What a rendering needs; the notifier loads all of it from the store. */
export interface AlertRenderInput {
  /** The message key: `X-Errtraq-Delivery`. */
  key: string;
  trigger: AlertTrigger;
  firedAt: string;
  rule: { id: string; name: string };
  project: { id: string; slug: string; name: string; orgSlug?: string };
  issue: Issue;
  /** Absent for a `resolved` trigger or when the event no longer exists (erasure, retention). */
  event?: StoredEvent | null;
  /** The deployment's public origin, when known; no links without it. */
  publicUrl?: string;
}
export interface RenderedAlert {
  body: string;
  contentType: "application/json";
}

const TRIGGER_LABEL: Record<AlertTrigger, string> = {
  "new-issue": "New issue",
  regression: "Regression",
  resolved: "Issue resolved",
  frequency: "Frequency threshold reached",
};
const TITLE_MAX = 300;
const FIELD_MAX = 200;
const TAG_LIMIT = 50;

function links(input: AlertRenderInput): { web?: string; api?: string } {
  if (!input.publicUrl) return {};
  const origin = input.publicUrl.replace(/\/+$/, "");
  return {
    api: `${origin}/api/0/issues/${encodeURIComponent(input.issue.id)}/`,
    ...(input.project.orgSlug
      ? {
          web: `${origin}/${encodeURIComponent(input.project.orgSlug)}/${encodeURIComponent(input.project.slug)}/issues/${encodeURIComponent(input.issue.id)}`,
        }
      : {}),
  };
}
const platformOf = (event?: StoredEvent | null): string | undefined =>
  typeof event?.payload.platform === "string"
    ? truncateText(event.payload.platform, 64)
    : undefined;

/** The one-line summary the chat channels show. */
function summary(input: AlertRenderInput): string[] {
  const { issue } = input;
  const lines = [
    `${TRIGGER_LABEL[input.trigger]} in ${truncateText(input.project.name, FIELD_MAX)}: ${truncateText(issue.title, TITLE_MAX)}`,
    `Level: ${issue.level}, rule: ${truncateText(input.rule.name, FIELD_MAX)}`,
  ];
  if (issue.culprit)
    lines.push(`Culprit: ${truncateText(issue.culprit, FIELD_MAX)}`);
  const env = input.event?.environment;
  if (env) lines.push(`Environment: ${truncateText(env, FIELD_MAX)}`);
  const release = input.event?.release;
  if (release) lines.push(`Release: ${truncateText(release, FIELD_MAX)}`);
  lines.push(`Events: ${issue.count}`);
  const { web } = links(input);
  if (web) lines.push(web);
  return lines;
}

/**
 * The webhook body, shaped after Sentry's issue-alert webhook (`action`, `data.event`,
 * `data.triggered_rule`, `data.issue_alert`) so consumers of Sentry's payload parse it, plus an
 * `errtraq` block with what Sentry's does not carry.
 */
function webhookPayload(input: AlertRenderInput): unknown {
  const { issue, event } = input;
  const { web, api } = links(input);
  const tags = event
    ? Object.entries(event.tags)
        .slice(0, TAG_LIMIT)
        .map(([key, value]) => [
          truncateText(key, 64),
          truncateText(value, FIELD_MAX),
        ])
    : [];
  return {
    action: "triggered",
    data: {
      event: {
        ...(event ? { event_id: event.eventId } : {}),
        issue_id: issue.id,
        project: input.project.id,
        project_slug: truncateText(input.project.slug, 64),
        title: truncateText(issue.title, TITLE_MAX),
        culprit: truncateText(issue.culprit, TITLE_MAX),
        level: issue.level,
        ...(platformOf(event) ? { platform: platformOf(event) } : {}),
        ...(event
          ? {
              ...(event.environment
                ? { environment: truncateText(event.environment, FIELD_MAX) }
                : {}),
              ...(event.release
                ? { release: truncateText(event.release, FIELD_MAX) }
                : {}),
              timestamp: event.timestamp,
              tags,
            }
          : {}),
        ...(api ? { issue_url: api, url: api } : {}),
        ...(web ? { web_url: web } : {}),
      },
      triggered_rule: truncateText(input.rule.name, FIELD_MAX),
      issue_alert: {
        id: input.rule.id,
        title: truncateText(input.rule.name, FIELD_MAX),
      },
    },
    actor: { type: "application", id: "errtraq", name: "errtraq" },
    errtraq: {
      version: 1,
      trigger: input.trigger,
      firedAt: input.firedAt,
      deliveryId: input.key,
      issue: {
        id: issue.id,
        status: issue.status,
        count: issue.count,
        firstSeen: issue.firstSeen,
        lastSeen: issue.lastSeen,
      },
    },
  };
}

/** Slack mrkdwn control characters. */
const slackEscape = (text: string): string =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

function teamsPayload(input: AlertRenderInput): unknown {
  const [headline = "", ...rest] = summary(input);
  return {
    type: "message",
    attachments: [
      {
        contentType: "application/vnd.microsoft.card.adaptive",
        contentUrl: null,
        content: {
          $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
          type: "AdaptiveCard",
          version: "1.4",
          body: [
            { type: "TextBlock", text: headline, weight: "Bolder", wrap: true },
            ...rest.map((text) => ({ type: "TextBlock", text, wrap: true })),
          ],
        },
      },
    ],
  };
}

/** Render the body of one channel type. The size caps of the channel are enforced here. */
export function renderAlert(
  type: AlertChannelType,
  input: AlertRenderInput,
): RenderedAlert {
  let payload: unknown;
  switch (type) {
    case "webhook":
      payload = webhookPayload(input);
      break;
    case "slack":
      payload = { text: slackEscape(summary(input).join("\n")) };
      break;
    case "discord":
      payload = {
        content: truncateText(
          summary(input).join("\n"),
          ALERT_SENDER_LIMITS.discordMaxChars,
        ),
        // A title or tag value must never ping @everyone or a role.
        allowed_mentions: { parse: [] },
      };
      break;
    case "teams":
      payload = teamsPayload(input);
      break;
  }
  return { body: JSON.stringify(payload), contentType: "application/json" };
}

/** Hex HMAC-SHA256 of `body` (the `Sentry-Hook-Signature` value). */
export async function signAlertBody(
  secret: string,
  body: string,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, encoder.encode(body)),
  );
  return Array.from(mac, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export interface AlertSendRequest {
  type: AlertChannelType;
  /** The destination URL read from the secret store; never logged. */
  url: string;
  body: string;
  /** The message key, sent as `X-Errtraq-Delivery`. */
  deliveryKey: string;
  /** Webhook channels: signs the body. */
  signingSecret?: string;
}
export interface AlertSenderOptions {
  /** Test-only; see `checkAlertUrl`. */
  allowInsecureLoopback?: boolean;
  timeoutMs?: number;
  /** Largest honoured `Retry-After`; `0` ignores the header (the queue cannot delay). */
  maxRetryDelaySec?: number;
  fetch?: typeof fetch;
  /** Clock for an HTTP-date `Retry-After`. */
  now?: () => number;
}
export type AlertFailureReason =
  | "policy"
  | "too-large"
  | "redirect"
  | "client-error"
  | "unexpected-status"
  | "rate-limited"
  | "server-error"
  | "timeout"
  | "network";
/**
 * `delivered`: a 2xx. `retry`: transient (429, 5xx, timeout, network); `delaySec` carries a
 * `Retry-After`. `failed`: permanent (policy, redirect, other 4xx): acknowledge and log.
 */
export type AlertSendOutcome =
  | { status: "delivered"; httpStatus: number }
  | {
      status: "retry";
      reason: AlertFailureReason;
      httpStatus?: number;
      delaySec?: number;
    }
  | { status: "failed"; reason: AlertFailureReason; httpStatus?: number };

/** `Retry-After`: delta seconds or an HTTP date; clamped to `[1, max]`. */
export function parseRetryAfter(
  value: string | null,
  max: number,
  now: number,
): number | undefined {
  if (value === null || max <= 0) return undefined;
  const text = value.trim();
  let seconds: number;
  if (/^\d+$/.test(text)) seconds = Number(text);
  else {
    const date = Date.parse(text);
    if (Number.isNaN(date)) return undefined;
    seconds = Math.ceil((date - now) / 1000);
  }
  if (!Number.isFinite(seconds)) return undefined;
  return Math.min(max, Math.max(1, seconds));
}

/**
 * Send one rendered alert. Never throws for a delivery problem (the outcome says what to do) and
 * never returns or logs the URL. The request is `POST` with `redirect: "manual"`, a 5 second
 * timeout and a body of at most 64 KiB; the response body is cancelled unread.
 */
export async function sendAlert(
  request: AlertSendRequest,
  options: AlertSenderOptions = {},
): Promise<AlertSendOutcome> {
  let url: URL;
  try {
    url = checkAlertUrl(request.url, {
      allowInsecureLoopback: options.allowInsecureLoopback === true,
    });
  } catch {
    return { status: "failed", reason: "policy" };
  }
  const size = bytesOf(request.body);
  const cap =
    request.type === "teams"
      ? ALERT_SENDER_LIMITS.teamsMaxBytes
      : ALERT_SENDER_LIMITS.maxBodyBytes;
  if (size > cap || size > ALERT_SENDER_LIMITS.maxBodyBytes)
    return { status: "failed", reason: "too-large" };
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "user-agent": "errtraq-alerts",
    "x-errtraq-delivery": request.deliveryKey,
  };
  if (request.type === "webhook") {
    headers["sentry-hook-resource"] = "event_alert";
    if (request.signingSecret)
      headers["sentry-hook-signature"] = await signAlertBody(
        request.signingSecret,
        request.body,
      );
  }
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    options.timeoutMs ?? ALERT_SENDER_LIMITS.timeoutMs,
  );
  let response: Response;
  try {
    response = await (options.fetch ?? fetch)(url.toString(), {
      method: "POST",
      headers,
      body: request.body,
      redirect: "manual",
      signal: controller.signal,
    });
  } catch {
    return {
      status: "retry",
      reason: controller.signal.aborted ? "timeout" : "network",
    };
  } finally {
    clearTimeout(timer);
  }
  // The body is never needed: release the connection without reading it.
  try {
    await response.body?.cancel();
  } catch {
    // Nothing to release.
  }
  const httpStatus = response.status;
  if (httpStatus >= 200 && httpStatus < 300)
    return { status: "delivered", httpStatus };
  // `opaqueredirect` (status 0) is what a browser-like runtime reports for `redirect: "manual"`.
  if (
    response.type === "opaqueredirect" ||
    (httpStatus >= 300 && httpStatus < 400)
  )
    return { status: "failed", reason: "redirect", httpStatus };
  if (httpStatus === 429) {
    const delaySec = parseRetryAfter(
      response.headers.get("retry-after"),
      options.maxRetryDelaySec ?? ALERT_SENDER_LIMITS.maxRetryDelaySec,
      (options.now ?? Date.now)(),
    );
    return {
      status: "retry",
      reason: "rate-limited",
      httpStatus,
      ...(delaySec === undefined ? {} : { delaySec }),
    };
  }
  if (httpStatus >= 500)
    return { status: "retry", reason: "server-error", httpStatus };
  if (httpStatus >= 400)
    return { status: "failed", reason: "client-error", httpStatus };
  return { status: "failed", reason: "unexpected-status", httpStatus };
}
