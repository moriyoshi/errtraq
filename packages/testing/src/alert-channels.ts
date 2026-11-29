import {
  ALERT_SENDER_LIMITS,
  type AlertChannelType,
  type AlertRenderInput,
  type AlertSenderOptions,
  checkAlertUrl,
  type Issue,
  renderAlert,
  type StoredEvent,
  sendAlert,
  signAlertBody,
} from "@moriyoshi/errtraq-core";
import { describe, expect, it } from "vitest";

/** What a receiver saw. Header names are lower case. */
export interface ReceivedRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string;
}
/** How a receiver answers one request. */
export interface ReceiverAnswer {
  status: number;
  headers?: Record<string, string>;
  /** Wait this long before answering (to provoke the sender's timeout). */
  delayMs?: number;
  /** `"endless"` streams a body that never ends; the sender must cancel it, not read it. */
  body?: string | "endless";
}
export type ReceiverHandler = (request: ReceivedRequest) => ReceiverAnswer;

/** A destination the contract can drive: scripted answers, recorded requests. */
export interface AlertReceiver {
  /** The URL to send to (a path under it makes a distinct destination). */
  url(path?: string): string;
  /** Answer every following request with `handler`. */
  respond(handler: ReceiverHandler): void;
  readonly requests: ReceivedRequest[];
  /** True once an `"endless"` response body was cancelled by the sender (when observable). */
  bodyCancelled?(): Promise<boolean>;
}
export interface AlertChannelHarness {
  receiver: AlertReceiver;
  /** Sender options that reach the receiver (a fake `fetch`, or `allowInsecureLoopback`). */
  options: AlertSenderOptions;
  close?(): Promise<void>;
}

/**
 * An in-memory receiver behind a `fetch` stand-in: the same scripted answers as a real server,
 * with an https URL and no socket. `fetch` honours the abort signal the way a real one does.
 */
export function inMemoryReceiver(): AlertChannelHarness & {
  receiver: AlertReceiver;
  fetch: typeof fetch;
} {
  let handler: ReceiverHandler = () => ({ status: 200 });
  const requests: ReceivedRequest[] = [];
  let cancelled = false;
  const fakeFetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(
      (init?.headers ?? {}) as Record<string, string>,
    ))
      headers[key.toLowerCase()] = value;
    // A manual redirect is reported as the 3xx itself, as Node's fetch does.
    expect(init?.redirect).toBe("manual");
    const received: ReceivedRequest = {
      method: init?.method ?? "GET",
      path: url.pathname + url.search,
      headers,
      body: typeof init?.body === "string" ? init.body : "",
    };
    requests.push(received);
    const answer = handler(received);
    if (answer.delayMs) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, answer.delayMs);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new DOMException("Aborted", "AbortError"));
        });
      });
    }
    const body =
      answer.body === "endless"
        ? new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.enqueue(new Uint8Array(1024).fill(120));
            },
            cancel() {
              cancelled = true;
            },
          })
        : (answer.body ?? null);
    return new Response([204, 205, 304].includes(answer.status) ? null : body, {
      status: answer.status,
      ...(answer.headers ? { headers: answer.headers } : {}),
    });
  }) as typeof fetch;
  const receiver: AlertReceiver = {
    url: (path = "/hook") => `https://hooks.example.test${path}`,
    respond: (next) => {
      handler = next;
    },
    requests,
    bodyCancelled: async () => cancelled,
  };
  return { receiver, options: { fetch: fakeFetch }, fetch: fakeFetch };
}

const PROJECT = { id: "7", slug: "web", name: "Web", orgSlug: "acme" };
const issue = (overrides: Partial<Issue> = {}): Issue => ({
  id: "issue-1" as Issue["id"],
  projectId: "7" as Issue["projectId"],
  fingerprint: "fp",
  title: "TypeError: boom",
  culprit: "main.ts in run",
  level: "error",
  type: "TypeError",
  metadata: {},
  status: "unresolved",
  firstSeen: "2024-01-01T00:00:00.000Z" as Issue["firstSeen"],
  lastSeen: "2024-01-02T00:00:00.000Z" as Issue["lastSeen"],
  count: 3,
  lastEventId: "1".padStart(32, "0") as Issue["lastEventId"],
  lastEventReceivedAt:
    "2024-01-02T00:00:00.000Z" as Issue["lastEventReceivedAt"],
  ...overrides,
});
const event = (overrides: Partial<StoredEvent> = {}): StoredEvent => ({
  projectId: "7" as StoredEvent["projectId"],
  eventId: "1".padStart(32, "0") as StoredEvent["eventId"],
  issueId: "issue-1" as StoredEvent["issueId"],
  timestamp: "2024-01-02T00:00:00.000Z" as StoredEvent["timestamp"],
  receivedAt: "2024-01-02T00:00:00.000Z" as StoredEvent["receivedAt"],
  level: "error",
  environment: "production",
  release: "web@1.2.3",
  tags: { browser: "firefox" },
  payload: { platform: "javascript" },
  ...overrides,
});
export const sampleAlert = (
  overrides: Partial<AlertRenderInput> = {},
): AlertRenderInput => ({
  key: "alert/r1/issue-1/new-issue/evt",
  trigger: "new-issue",
  firedAt: "2024-01-02T00:00:00.000Z",
  rule: { id: "r1", name: "New issues" },
  project: PROJECT,
  issue: issue(),
  event: event(),
  publicUrl: "https://errtraq.example.test",
  ...overrides,
});

const TYPES: AlertChannelType[] = ["webhook", "slack", "discord", "teams"];
const DELIVERY = "alert/r1/issue-1/new-issue/evt";

/**
 * The channel senders against a receiver: payload shape per channel, the webhook signature, the
 * retry classification (2xx, 429 with `Retry-After`, 5xx, timeout, other 4xx), redirect and body
 * cap handling, and the URL policy. `create` builds a fresh harness per case.
 */
export function alertChannelContract(
  name: string,
  create: () => Promise<AlertChannelHarness>,
): void {
  describe(`${name} alert channels`, () => {
    const run = async <T>(
      body: (harness: AlertChannelHarness) => Promise<T>,
    ): Promise<T> => {
      const harness = await create();
      try {
        return await body(harness);
      } finally {
        await harness.close?.();
      }
    };
    const post = (
      harness: AlertChannelHarness,
      type: AlertChannelType,
      body: string,
      extra: Partial<Parameters<typeof sendAlert>[0]> = {},
      options: AlertSenderOptions = {},
    ) =>
      sendAlert(
        {
          type,
          url: harness.receiver.url(),
          body,
          deliveryKey: DELIVERY,
          ...extra,
        },
        { ...harness.options, ...options },
      );
    const sendRendered = (
      harness: AlertChannelHarness,
      type: AlertChannelType,
      input = sampleAlert(),
    ) => post(harness, type, renderAlert(type, input).body);

    it("posts a Sentry issue-alert shaped JSON body with the delivery key", () =>
      run(async (h) => {
        expect(await sendRendered(h, "webhook")).toMatchObject({
          status: "delivered",
          httpStatus: 200,
        });
        const [request] = h.receiver.requests;
        expect(request?.method).toBe("POST");
        expect(request?.headers["content-type"]).toBe("application/json");
        expect(request?.headers["x-errtraq-delivery"]).toBe(DELIVERY);
        expect(request?.headers["sentry-hook-signature"]).toBeUndefined();
        const body = JSON.parse(request?.body ?? "");
        expect(body).toMatchObject({
          action: "triggered",
          data: {
            event: {
              event_id: "1".padStart(32, "0"),
              issue_id: "issue-1",
              title: "TypeError: boom",
              level: "error",
              platform: "javascript",
              environment: "production",
              release: "web@1.2.3",
              tags: [["browser", "firefox"]],
              web_url: "https://errtraq.example.test/acme/web/issues/issue-1",
              issue_url: "https://errtraq.example.test/api/0/issues/issue-1/",
            },
            triggered_rule: "New issues",
            issue_alert: { id: "r1", title: "New issues" },
          },
          errtraq: { version: 1, trigger: "new-issue", deliveryId: DELIVERY },
        });
      }));

    it("renders a resolved alert without an event and without links when no public URL is known", () =>
      run(async (h) => {
        const { publicUrl: _unknown, ...withoutUrl } = sampleAlert();
        const body = JSON.parse(
          renderAlert("webhook", {
            ...withoutUrl,
            trigger: "resolved",
            event: null,
          }).body,
        );
        expect(body.data.event.event_id).toBeUndefined();
        expect(body.data.event.web_url).toBeUndefined();
        expect(body.errtraq.trigger).toBe("resolved");
        expect(h.receiver.requests).toEqual([]);
      }));

    it("signs the raw webhook body with HMAC-SHA256 when a secret is set, and only then", () =>
      run(async (h) => {
        // Known answer (RFC 4231 style vector, widely published).
        expect(
          await signAlertBody(
            "key",
            "The quick brown fox jumps over the lazy dog",
          ),
        ).toBe(
          "f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8",
        );
        const body = renderAlert("webhook", sampleAlert()).body;
        await post(h, "webhook", body, { signingSecret: "s3cret" });
        const [request] = h.receiver.requests;
        expect(request?.body).toBe(body);
        expect(request?.headers["sentry-hook-signature"]).toBe(
          await signAlertBody("s3cret", request?.body ?? ""),
        );
        expect(request?.headers["sentry-hook-signature"]).toMatch(
          /^[0-9a-f]{64}$/,
        );
        // Slack and the others never carry a signature, even if a secret were passed.
        await post(h, "slack", renderAlert("slack", sampleAlert()).body, {
          signingSecret: "s3cret",
        });
        expect(
          h.receiver.requests[1]?.headers["sentry-hook-signature"],
        ).toBeUndefined();
      }));

    it("sends Slack text with the control characters escaped", () =>
      run(async (h) => {
        await sendRendered(
          h,
          "slack",
          sampleAlert({ issue: issue({ title: "a <!channel> & b" }) }),
        );
        const body = JSON.parse(h.receiver.requests[0]?.body ?? "");
        expect(Object.keys(body)).toEqual(["text"]);
        expect(body.text).toContain("a &lt;!channel&gt; &amp; b");
        expect(body.text).toContain("New issue in Web");
        expect(body.text).toContain(
          "https://errtraq.example.test/acme/web/issues/issue-1",
        );
      }));

    it("sends Discord content of at most 2000 characters and mentions nobody", () =>
      run(async (h) => {
        await sendRendered(
          h,
          "discord",
          sampleAlert({
            issue: issue({
              title: "t".repeat(5000),
              culprit: "c".repeat(5000),
            }),
            rule: { id: "r1", name: "n".repeat(5000) },
          }),
        );
        const body = JSON.parse(h.receiver.requests[0]?.body ?? "");
        expect(body.content.length).toBeLessThanOrEqual(
          ALERT_SENDER_LIMITS.discordMaxChars,
        );
        expect(body.content).toContain("New issue in Web");
        expect(body.allowed_mentions).toEqual({ parse: [] });
        // Astral characters are never split at the cut.
        const astral = JSON.parse(
          renderAlert(
            "discord",
            sampleAlert({
              issue: issue({ title: "\u{1F600}".repeat(3000) }),
            }),
          ).body,
        ).content as string;
        expect(astral.length).toBeLessThanOrEqual(2000);
        expect(() => encodeURIComponent(astral)).not.toThrow();
      }));

    it("sends a Teams Workflows message with an adaptive card under 28 KB", () =>
      run(async (h) => {
        const input = sampleAlert({
          issue: issue({ title: "t".repeat(100_000) }),
        });
        expect(await sendRendered(h, "teams", input)).toMatchObject({
          status: "delivered",
        });
        const raw = h.receiver.requests[0]?.body ?? "";
        expect(new TextEncoder().encode(raw).length).toBeLessThanOrEqual(
          ALERT_SENDER_LIMITS.teamsMaxBytes,
        );
        const body = JSON.parse(raw);
        expect(body.type).toBe("message");
        expect(body.attachments[0].contentType).toBe(
          "application/vnd.microsoft.card.adaptive",
        );
        expect(body.attachments[0].content.type).toBe("AdaptiveCard");
        expect(JSON.stringify(body)).toContain("New issue in Web");
      }));

    it("acknowledges 2xx", () =>
      run(async (h) => {
        for (const status of [200, 202, 204]) {
          h.receiver.respond(() => ({ status }));
          expect(await sendRendered(h, "slack")).toEqual({
            status: "delivered",
            httpStatus: status,
          });
        }
      }));

    it("retries a 429 with its Retry-After (seconds or date), clamped, and without one by policy", () =>
      run(async (h) => {
        const answer = (headers?: Record<string, string>) => {
          h.receiver.respond(() => ({
            status: 429,
            ...(headers ? { headers } : {}),
          }));
        };
        answer({ "retry-after": "7" });
        expect(await sendRendered(h, "slack")).toEqual({
          status: "retry",
          reason: "rate-limited",
          httpStatus: 429,
          delaySec: 7,
        });
        answer({ "retry-after": "86400" });
        expect(await sendRendered(h, "slack")).toMatchObject({
          delaySec: ALERT_SENDER_LIMITS.maxRetryDelaySec,
        });
        answer({ "retry-after": "0" });
        expect(await sendRendered(h, "slack")).toMatchObject({ delaySec: 1 });
        const now = Date.parse("2024-01-01T00:00:00Z");
        answer({ "retry-after": "Mon, 01 Jan 2024 00:00:30 GMT" });
        expect(
          await post(h, "slack", "{}", {}, { now: () => now }),
        ).toMatchObject({ delaySec: 30 });
        answer({ "retry-after": "soon" });
        const garbled = await sendRendered(h, "slack");
        expect(garbled).toMatchObject({ status: "retry" });
        expect(garbled).not.toHaveProperty("delaySec");
        answer();
        expect(await sendRendered(h, "slack")).toEqual({
          status: "retry",
          reason: "rate-limited",
          httpStatus: 429,
        });
        // A queue that cannot delay asks to ignore the header.
        answer({ "retry-after": "7" });
        const undelayed = await post(
          h,
          "slack",
          "{}",
          {},
          { maxRetryDelaySec: 0 },
        );
        expect(undelayed).toMatchObject({ status: "retry" });
        expect(undelayed).not.toHaveProperty("delaySec");
      }));

    it("retries 5xx by queue policy and acknowledges other 4xx without retry", () =>
      run(async (h) => {
        for (const status of [500, 502, 503]) {
          h.receiver.respond(() => ({ status }));
          expect(await sendRendered(h, "discord")).toEqual({
            status: "retry",
            reason: "server-error",
            httpStatus: status,
          });
        }
        for (const status of [400, 401, 403, 404, 410]) {
          h.receiver.respond(() => ({ status }));
          expect(await sendRendered(h, "discord")).toEqual({
            status: "failed",
            reason: "client-error",
            httpStatus: status,
          });
        }
      }));

    it("times out and retries when the receiver is too slow", () =>
      run(async (h) => {
        h.receiver.respond(() => ({ status: 200, delayMs: 2_000 }));
        const started = Date.now();
        expect(await post(h, "webhook", "{}", {}, { timeoutMs: 50 })).toEqual({
          status: "retry",
          reason: "timeout",
        });
        expect(Date.now() - started).toBeLessThan(1_500);
      }));

    it("treats a connection failure as a retry", () =>
      run(async (h) => {
        const failing = await sendAlert(
          {
            type: "slack",
            url: h.receiver.url(),
            body: "{}",
            deliveryKey: DELIVERY,
          },
          {
            ...h.options,
            fetch: (async () => {
              throw new TypeError("fetch failed");
            }) as typeof fetch,
          },
        );
        expect(failing).toEqual({ status: "retry", reason: "network" });
      }));

    it("does not follow a redirect and does not retry it", () =>
      run(async (h) => {
        for (const status of [301, 302, 307, 308]) {
          h.receiver.requests.length = 0;
          h.receiver.respond((request) =>
            request.path.startsWith("/hook")
              ? { status, headers: { location: h.receiver.url("/elsewhere") } }
              : { status: 200 },
          );
          expect(await sendRendered(h, "webhook")).toEqual({
            status: "failed",
            reason: "redirect",
            httpStatus: status,
          });
          expect(h.receiver.requests.map((r) => r.path)).toEqual(["/hook"]);
        }
      }));

    it("cancels the response body instead of reading it", () =>
      run(async (h) => {
        h.receiver.respond(() => ({ status: 200, body: "endless" }));
        const started = Date.now();
        expect(await sendRendered(h, "slack")).toMatchObject({
          status: "delivered",
        });
        expect(Date.now() - started).toBeLessThan(2_000);
        if (h.receiver.bodyCancelled)
          expect(await h.receiver.bodyCancelled()).toBe(true);
      }));

    it("refuses a request body over 64 KiB (28 KB for Teams) without sending it", () =>
      run(async (h) => {
        const over = "x".repeat(ALERT_SENDER_LIMITS.maxBodyBytes + 1);
        expect(await post(h, "webhook", over)).toEqual({
          status: "failed",
          reason: "too-large",
        });
        expect(
          await post(
            h,
            "teams",
            "x".repeat(ALERT_SENDER_LIMITS.teamsMaxBytes + 1),
          ),
        ).toEqual({ status: "failed", reason: "too-large" });
        // Bytes, not characters: 32 K two-byte characters are 64 KiB.
        expect(await post(h, "webhook", "é".repeat(32 * 1024 + 1))).toEqual({
          status: "failed",
          reason: "too-large",
        });
        expect(h.receiver.requests).toEqual([]);
        expect(
          await post(
            h,
            "webhook",
            "x".repeat(ALERT_SENDER_LIMITS.maxBodyBytes),
          ),
        ).toMatchObject({ status: "delivered" });
      }));

    describe("URL policy", () => {
      const neverFetch = (() => {
        throw new Error("fetch must not be called");
      }) as unknown as typeof fetch;
      const refused = [
        ["plain http", "http://hooks.example.test/x"],
        ["an IPv4 literal", "https://93.184.216.34/x"],
        ["a loopback literal", "https://127.0.0.1/x"],
        ["a short loopback literal", "https://127.1/x"],
        ["a decimal IPv4 literal", "https://2130706433/x"],
        ["a hex IPv4 literal", "https://0x7f000001/x"],
        ["an IPv6 literal", "https://[2001:db8::1]/x"],
        ["the IPv6 loopback", "https://[::1]/x"],
        ["an IPv4-mapped IPv6 literal", "https://[::ffff:7f00:1]/x"],
        [
          "the AWS and GCP metadata address",
          "https://169.254.169.254/latest/meta-data",
        ],
        ["localhost", "https://localhost/x"],
        ["localhost with a trailing dot", "https://localhost./x"],
        ["a localhost subdomain", "https://app.localhost/x"],
        [
          "the GCP metadata host",
          "https://metadata.google.internal/computeMetadata/v1/",
        ],
        ["a short metadata host", "https://metadata/x"],
        ["an internal suffix", "https://db.internal/x"],
        ["a .local host", "https://printer.local/x"],
        ["a single-label host", "https://intranet/x"],
        ["embedded credentials", "https://user:pw@hooks.example.test/x"],
        ["another scheme", "ftp://hooks.example.test/x"],
        ["a non-URL", "not a url"],
        ["an empty string", ""],
      ] as const;
      it.each(refused)("refuses %s without a request", (_label, url) =>
        run(async (h) => {
          // The test-only option lets a loopback host through by design; everything else stays out.
          const loopback =
            /^https:\/\/(?:127|0x7f|2130706433|\[::1\]|localhost)/.test(url);
          for (const insecure of loopback ? [false] : [false, true]) {
            const outcome = await sendAlert(
              { type: "webhook", url, body: "{}", deliveryKey: DELIVERY },
              {
                ...h.options,
                allowInsecureLoopback: insecure,
                fetch: neverFetch,
              },
            );
            expect(outcome).toEqual({ status: "failed", reason: "policy" });
          }
          expect(h.receiver.requests).toEqual([]);
        }),
      );
      it("never puts the URL in the error it throws", () => {
        for (const [, url] of refused) {
          try {
            checkAlertUrl(url);
          } catch (error) {
            if (url.length > 3)
              expect(String((error as Error).message)).not.toContain(url);
          }
        }
      });
      it("accepts an ordinary public https host", () => {
        expect(
          checkAlertUrl("https://hooks.slack.com/services/T0/B0/xyz").host,
        ).toBe("hooks.slack.com");
        expect(
          checkAlertUrl("https://discord.com/api/webhooks/1/abc").host,
        ).toBe("discord.com");
        expect(checkAlertUrl("https://hooks.example.test:8443/a").port).toBe(
          "8443",
        );
      });
      it("allows loopback and plain http only behind the test-only option, and nothing else with it", () => {
        for (const url of [
          "http://127.0.0.1:9/x",
          "http://localhost:9/x",
          "http://[::1]:9/x",
          "https://127.0.0.1:9/x",
        ]) {
          expect(() => checkAlertUrl(url)).toThrow();
          expect(
            checkAlertUrl(url, { allowInsecureLoopback: true }).href,
          ).toBeTruthy();
        }
        for (const url of [
          "http://hooks.example.test/x",
          "http://93.184.216.34/x",
          "http://10.0.0.1/x",
          "https://169.254.169.254/x",
          "http://metadata.google.internal/x",
        ])
          expect(() =>
            checkAlertUrl(url, { allowInsecureLoopback: true }),
          ).toThrow();
      });
    });

    it.each(TYPES)(
      "renders a %s body well under the 64 KiB cap for a worst-case input",
      (type) => {
        const huge = "x".repeat(200_000);
        const tags = Object.fromEntries(
          Array.from({ length: 500 }, (_, i) => [`k${i}`, huge]),
        );
        const rendered = renderAlert(
          type,
          sampleAlert({
            issue: issue({ title: huge, culprit: huge }),
            event: event({ tags, release: huge, environment: huge }),
            rule: { id: "r1", name: huge },
            project: { ...PROJECT, name: huge },
          }),
        );
        const size = new TextEncoder().encode(rendered.body).length;
        expect(size).toBeLessThanOrEqual(
          type === "teams"
            ? ALERT_SENDER_LIMITS.teamsMaxBytes
            : ALERT_SENDER_LIMITS.maxBodyBytes,
        );
        expect(() => JSON.parse(rendered.body)).not.toThrow();
      },
    );
  });
}
