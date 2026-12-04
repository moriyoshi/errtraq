import type { KV } from "./ports.js";

/**
 * The two groups every KV key family belongs to (KV_MANAGED_PLAN section 16). The durable group
 * holds data that must not reset: the erasure suppression list and drain markers and the project id
 * counter. The volatile group holds throttles, window counters, idempotency markers and caches,
 * which are bounded by a window or recomputed. The durable group is served by the stack's
 * `durableKv` slot when it has one, else by the active store's own KV facet (`store.kv`, every
 * active store is persistent); `kv` serves the volatile group only.
 */
export type KvGroup = "durable" | "volatile";

export interface KvKeyFamily {
  /** The literal key prefix every key of the family starts with. */
  prefix: string;
  group: KvGroup;
  /** What the family holds and what losing it costs. */
  description: string;
}

/**
 * Every KV key family core and the platforms write, classified. A new family must be added here
 * (`kv-groups.test.ts` pins the table), so its group is a decision, not an accident.
 */
export const KV_KEY_FAMILIES: readonly KvKeyFamily[] = [
  {
    prefix: "erasure-suppress/",
    group: "durable",
    description:
      "erasure suppression list; losing it re-indexes an erased subject's queued deliveries",
  },
  {
    prefix: "erasure-drain/",
    group: "durable",
    description:
      "erasure drain markers; losing them lets a late delivery escape the purge",
  },
  {
    prefix: "bootstrap:project-id",
    group: "durable",
    description:
      "monotonic project id counter; losing it restarts allocation (the allocator probes, so it self-heals)",
  },
  {
    prefix: "bootstrap/",
    group: "durable",
    description:
      "DSN document of the Kubernetes and Cloudflare bootstrap vault; re-created by the next run",
  },
  {
    prefix: "alert:last:",
    group: "durable",
    description:
      "last-fired time of each alert rule (a TTL'd, best-effort display value; the rules API shows null without it)",
  },
  {
    prefix: "ingest-rate:",
    group: "volatile",
    description: "ingest fixed-window counter per DSN key",
  },
  {
    prefix: "rate:",
    group: "volatile",
    description:
      "issue-rate window counters, dropped counts, charge markers and cached outcomes",
  },
  {
    prefix: "alert:sent:",
    group: "volatile",
    description: "alert throttle markers",
  },
  {
    prefix: "alert:freq:",
    group: "volatile",
    description: "alert frequency window counters",
  },

  {
    prefix: "errtraq/ready",
    group: "volatile",
    description: "readiness probe key (read only)",
  },
];

/** The group of a KV key; throws for a key no family claims, so a new family cannot go unclassified. */
export function kvGroupOf(key: string): KvGroup {
  const family = KV_KEY_FAMILIES.find((item) => key.startsWith(item.prefix));
  if (!family) throw new Error(`Unclassified KV key: ${key}`);
  return family.group;
}

/**
 * The KV that serves the durable group of a function: its `durableKv` selection when the stack
 * has one, else the active store's KV facet (`store.kv`). The volatile `kv` never serves it.
 */
export function durableKvOf(adapters: {
  durableKv?: KV;
  store?: { kv: KV };
}): KV | undefined {
  return adapters.durableKv ?? adapters.store?.kv;
}

/**
 * The KV that holds `alert:last:<ruleId>` (a durable-group key): the function's durable KV, unless
 * the stack left the grants out (`alerts.lastFired === false`, the default of a durable KV that is
 * reachable only from a VPC), in which case nothing is written or read.
 */
export function alertLastKvOf(
  adapters: { durableKv?: KV; store?: { kv: KV } },
  alerts?: { lastFired?: boolean },
): KV | undefined {
  return alerts?.lastFired === false ? undefined : durableKvOf(adapters);
}
