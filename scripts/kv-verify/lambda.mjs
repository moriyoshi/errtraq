import { formatReport, runProbe } from "./probe.mjs";

/**
 * Lambda entry of the KV probe (ElastiCache, MemoryDB). Deploy it in the stack's KV subnets and
 * function security group, with the role's env bindings (`ERRTRAQ_KV_REDIS_*`) and an execution
 * role that holds the module's connect policy for the user under test. The event is the probe
 * config (`target`, `region`, optional `user`, `capabilities`, `keyPrefix`, `wrongUser`, `steps`).
 */
export async function handler(event) {
  const report = await runProbe(event ?? {});
  for (const line of formatReport(report)) console.log(line);
  return report;
}
