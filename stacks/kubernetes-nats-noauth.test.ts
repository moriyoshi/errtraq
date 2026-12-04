import {
  resolveStack,
  type StackConfig,
  validateStack,
} from "@moriyoshi/errtraq-core";
import { natsKv } from "@moriyoshi/errtraq-kv-nats/stack";
import { natsQueue } from "@moriyoshi/errtraq-queue-nats/stack";
import { describe, expect, it } from "vitest";
import { kubernetesValues } from "../packages/platforms/kubernetes/src/values.js";
import shared from "./kubernetes-shared.js";

// The chart's quick-start NATS can run without authentication (nats.auth.enabled=false, development
// only; scripts/helm-check.mjs renders that). The stack side of it: queue-nats and kv-nats with
// `auth: "none"` give no pod a NATS credential and the operator no Secret key to create.
const servers = ["nats://errtraq-nats:4222"];
const stack = {
  ...Object.fromEntries(Object.entries(shared)),
  queue: natsQueue({ servers }),
  kv: natsKv({ servers }),
} as StackConfig;

describe("the kubernetes platform with an unauthenticated NATS server", () => {
  it("validates", () => {
    expect(
      validateStack(stack).map((issue) => `${issue.path}: ${issue.message}`),
    ).toEqual([]);
  });
  it("lists no NATS Secret key and delivers no NATS credential to any workload", () => {
    const { values, secrets } = kubernetesValues(resolveStack(stack));
    expect(secrets.map((item) => item.name).join()).not.toMatch(/NATS/);
    const workloads = values.workloads as Record<
      string,
      { secrets: string[]; env: Record<string, string> }
    >;
    expect(Object.keys(workloads).length).toBeGreaterThan(0);
    for (const [name, workload] of Object.entries(workloads)) {
      expect(workload.secrets.join(), name).not.toMatch(/NATS/);
      expect(Object.keys(workload.env).join(), name).not.toMatch(
        /NATS_(CREDENTIALS|TOKEN)/,
      );
    }
    // The queue is still wired: the stream binding proves the role's use of it.
    expect(Object.keys(workloads.shared?.env ?? {})).toContain(
      "ERRTRAQ_QUEUE_SHARED_NATS_STREAM",
    );
  });
});
