import {
  RedisReplyError,
  type RedisTransport,
  RedisTransportError,
} from "./kv.js";

export interface RestTransportOptions {
  endpoint: string;
  /** Resolved on use, so a secret store is read on the first command and not on a cold start. */
  token: () => Promise<string>;
  fetch?: typeof fetch;
  timeoutMs?: number;
}
/**
 * The Upstash REST API: a command is a POST of a JSON array to the base URL, answered with
 * `{"result": ...}` or `{"error": ...}`. Each command is one request and no request is retried (an
 * `INCRBY` retried after an unseen success would count twice); atomicity of `increment` comes
 * from the single `EVAL`, not from `/multi-exec`.
 */
export class RestTransport implements RedisTransport {
  constructor(private readonly options: RestTransportOptions) {}
  async command(args: readonly (string | number)[]): Promise<unknown> {
    let token: string;
    try {
      token = await this.options.token();
    } catch (cause) {
      throw new RedisTransportError(
        "access-denied",
        "Redis token unavailable",
        undefined,
        { cause },
      );
    }
    const send = this.options.fetch ?? fetch;
    let response: Response;
    try {
      response = await send(this.options.endpoint, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(args),
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 5000),
      });
    } catch (cause) {
      throw new RedisTransportError(
        "unavailable",
        "Redis REST request failed",
        undefined,
        { cause },
      );
    }
    let body: { result?: unknown; error?: unknown } | undefined;
    try {
      body = (await response.json()) as typeof body;
    } catch {
      body = undefined;
    }
    const status = String(response.status);
    if (response.status === 401 || response.status === 403)
      throw new RedisTransportError(
        "access-denied",
        "Redis REST access denied",
        status,
      );
    if (response.status === 429)
      throw new RedisTransportError(
        "throttled",
        "Redis REST throttled",
        status,
      );
    if (response.status >= 500)
      throw new RedisTransportError(
        "unavailable",
        "Redis REST unavailable",
        status,
      );
    if (typeof body?.error === "string") throw new RedisReplyError(body.error);
    if (!response.ok || body === undefined || !("result" in body))
      throw new RedisTransportError(
        "other",
        "Unexpected Redis REST response",
        status,
      );
    return body.result;
  }
}
