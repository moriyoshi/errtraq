import type { CfMessage, CfMessageBatch, CfQueueBinding } from "./runtime.js";

interface Stored {
  id: string;
  body: unknown;
  attempts: number;
  /** Earliest delivery in fake milliseconds. */
  due: number;
}
/**
 * An offline model of one Cloudflare queue and its consumer: at-least-once, per-message ack and
 * retry on the delivered batch, retry delay, `maxRetries` (a message is delivered at most
 * maxRetries + 1 times) and a dead-letter list. Ordering is deliberately not modelled.
 */
export class FakeCfQueue implements CfQueueBinding {
  now = 0;
  readonly pending: Stored[] = [];
  readonly dead: unknown[] = [];
  readonly sends: { size: number; options?: { delaySeconds?: number } }[] = [];
  /** Reject the Nth (0-based) sendBatch call. */
  failSendAt: number | undefined;
  private seq = 0;
  constructor(
    readonly name = "main",
    readonly maxRetries = 3,
  ) {}
  async send(
    body: unknown,
    options?: { delaySeconds?: number },
  ): Promise<void> {
    await this.sendBatch([{ body, ...options }]);
  }
  async sendBatch(
    messages: Iterable<{ body: unknown; delaySeconds?: number }>,
    options?: { delaySeconds?: number },
  ): Promise<void> {
    const list = [...messages];
    if (this.failSendAt === this.sends.length) {
      this.failSendAt = undefined;
      this.sends.push({ size: -1 });
      throw new Error("send failed");
    }
    this.sends.push({ size: list.length, options });
    for (const item of list)
      this.pending.push({
        id: `m${++this.seq}`,
        body: item.body,
        attempts: 1,
        due:
          this.now + (options?.delaySeconds ?? item.delaySeconds ?? 0) * 1000,
      });
  }
  advance(ms: number): void {
    this.now += ms;
  }
  /** The batch the platform would hand to `queue()`, or null when nothing is due. */
  take(): { batch: CfMessageBatch; calls: Call[] } | null {
    const due = this.pending.filter((item) => item.due <= this.now);
    if (!due.length) return null;
    const calls: Call[] = [];
    const messages: CfMessage[] = due.map((item) => ({
      id: item.id,
      body: item.body,
      attempts: item.attempts,
      ack: () => {
        calls.push({ id: item.id, action: "ack" });
        this.remove(item);
      },
      retry: (options) => {
        calls.push({
          id: item.id,
          action: "retry",
          delaySeconds: options?.delaySeconds,
        });
        this.remove(item);
        if (item.attempts > this.maxRetries) this.dead.push(item.body);
        else
          this.pending.push({
            ...item,
            attempts: item.attempts + 1,
            due: this.now + (options?.delaySeconds ?? 0) * 1000,
          });
      },
    }));
    return { batch: { queue: this.name, messages }, calls };
  }
  private remove(item: Stored): void {
    const index = this.pending.indexOf(item);
    if (index >= 0) this.pending.splice(index, 1);
  }
}
export interface Call {
  id: string;
  action: "ack" | "retry";
  delaySeconds?: number;
}
