import { useQuery } from "@tanstack/solid-query";
import type { Accessor } from "solid-js";
import { z } from "zod";
import { api } from "./instance";

/**
 * The alert rules API (M7c): a Sentry-shaped subset of the issue alert rules. The version of the
 * whole rule set travels as the response `ETag` and goes back as `If-Match` on every write; a 409
 * means somebody else wrote since this page read the rules.
 */

export const COND_NEW =
  "sentry.rules.conditions.first_seen_event.FirstSeenEventCondition";
export const COND_REGRESSION =
  "sentry.rules.conditions.regression_event.RegressionEventCondition";
export const COND_FREQUENCY =
  "sentry.rules.conditions.event_frequency.EventFrequencyCondition";
export const COND_RESOLVED =
  "errtraq.rules.conditions.resolved.ResolvedIssueCondition";
export const FILTER_LEVEL = "sentry.rules.filters.level.LevelFilter";
export const ACTION_NOTIFY =
  "sentry.rules.actions.notify_event_service.NotifyEventServiceAction";

const node = z.looseObject({ id: z.string() });
export const ruleSchema = z.looseObject({
  id: z.string(),
  name: z.string(),
  status: z.string().default("active"),
  conditions: z.array(node),
  filters: z.array(node).default([]),
  actions: z.array(node),
  frequency: z.number(),
  environment: z.string().nullish(),
  /** When the rule last fired (ISO 8601); null when it never did or the server did not record it. */
  lastTriggered: z.string().nullish(),
});
export type AlertRule = z.infer<typeof ruleSchema>;
export type RuleNode = z.infer<typeof node>;

export const configurationSchema = z.object({
  conditions: z.array(z.object({ id: z.string(), label: z.string() })),
  filters: z.array(z.object({ id: z.string(), label: z.string() })),
  actions: z.array(
    z.object({
      id: z.string(),
      services: z
        .array(
          z.object({ slug: z.string(), name: z.string(), type: z.string() }),
        )
        .default([]),
    }),
  ),
});

/** What the form edits; the rest of a rule is carried through untouched. */
export interface RuleDraft {
  name: string;
  enabled: boolean;
  /** One of the condition ids. */
  condition: string;
  /** The frequency condition: "more than `value` events in `interval`". */
  value: number;
  interval: string;
  /** Minutes between two notifications for one issue. */
  frequency: number;
  channels: string[];
  /** The minimum level (a `LevelFilter` with `gte`), or empty for any. */
  minLevel: string;
  environment: string;
  /** Filters the form cannot show (tags, age, releases, ...): kept as they are. */
  keptFilters: RuleNode[];
}

/** Sentry's numeric levels, ascending. */
export const LEVELS: [string, string][] = [
  ["debug", "10"],
  ["info", "20"],
  ["warning", "30"],
  ["error", "40"],
  ["fatal", "50"],
];
export const INTERVALS = ["1m", "5m", "15m", "1h", "1d"];

export function emptyDraft(channels: string[]): RuleDraft {
  return {
    name: "",
    enabled: true,
    condition: COND_NEW,
    value: 99,
    interval: "1h",
    frequency: 60,
    channels: channels.slice(0, 1),
    minLevel: "",
    environment: "",
    keptFilters: [],
  };
}

export function draftOf(rule: AlertRule): RuleDraft {
  const condition = rule.conditions[0] ?? { id: COND_NEW };
  let minLevel = "";
  const keptFilters: RuleNode[] = [];
  for (const filter of rule.filters) {
    const found =
      filter.id === FILTER_LEVEL && filter.match === "gte"
        ? LEVELS.find(([, n]) => n === String(filter.level))
        : undefined;
    if (found && minLevel === "") minLevel = found[0];
    else keptFilters.push(filter);
  }
  return {
    name: rule.name,
    enabled: rule.status !== "disabled",
    condition: condition.id,
    value: typeof condition.value === "number" ? condition.value : 99,
    interval:
      typeof condition.interval === "string" ? condition.interval : "1h",
    frequency: rule.frequency,
    channels: rule.actions
      .map((a) => a.service)
      .filter((s): s is string => typeof s === "string"),
    minLevel,
    environment: rule.environment ?? "",
    keptFilters,
  };
}

/** The request body for a draft. */
export function bodyOf(draft: RuleDraft): Record<string, unknown> {
  const level = LEVELS.find(([name]) => name === draft.minLevel);
  const filters: unknown[] = [
    ...(level ? [{ id: FILTER_LEVEL, match: "gte", level: level[1] }] : []),
    ...draft.keptFilters,
  ];
  return {
    name: draft.name.trim(),
    status: draft.enabled ? "active" : "disabled",
    actionMatch: "all",
    filterMatch: "all",
    frequency: draft.frequency,
    conditions: [
      draft.condition === COND_FREQUENCY
        ? {
            id: COND_FREQUENCY,
            value: draft.value,
            interval: draft.interval,
          }
        : { id: draft.condition },
    ],
    filters,
    actions: draft.channels.map((service) => ({ id: ACTION_NOTIFY, service })),
    environment: draft.environment.trim() || null,
  };
}

/** A line describing one filter the form cannot edit. */
export function describeFilter(filter: RuleNode): string {
  const name = filter.id.split(".").pop() ?? filter.id;
  const { id: _id, ...rest } = filter;
  return `${name} ${JSON.stringify(rest)}`;
}

const enc = encodeURIComponent;
const base = (org: string, project: string) =>
  `/api/0/projects/${enc(org)}/${enc(project)}/rules/`;

export const alertKeys = {
  rules: (org: string, project: string) =>
    ["alert-rules", org, project] as const,
  configuration: (org: string, project: string) =>
    ["alert-configuration", org, project] as const,
};

/** The rule list and its version tag. */
export function useAlertRules(
  org: Accessor<string>,
  project: Accessor<string>,
  enabled: Accessor<boolean>,
) {
  return useQuery(() => ({
    queryKey: alertKeys.rules(org(), project()),
    enabled: enabled(),
    retry: false,
    queryFn: async ({ signal }) => {
      const { data, etag } = await api.request(
        base(org(), project()),
        z.array(ruleSchema),
        { signal },
      );
      return { rules: data, etag };
    },
  }));
}

export function useAlertConfiguration(
  org: Accessor<string>,
  project: Accessor<string>,
  enabled: Accessor<boolean>,
) {
  return useQuery(() => ({
    queryKey: alertKeys.configuration(org(), project()),
    enabled: enabled(),
    retry: false,
    queryFn: ({ signal }) =>
      api.get(`${base(org(), project())}configuration/`, configurationSchema, {
        signal,
      }),
  }));
}

export function saveRule(
  org: string,
  project: string,
  etag: string | null,
  body: Record<string, unknown>,
  id?: string,
) {
  return api.request(
    id ? `${base(org, project)}${enc(id)}/` : base(org, project),
    ruleSchema,
    {
      method: id ? "PUT" : "POST",
      body,
      headers: etag ? { "If-Match": etag } : {},
    },
  );
}

export function deleteRule(
  org: string,
  project: string,
  etag: string | null,
  id: string,
) {
  return api.request(`${base(org, project)}${enc(id)}/`, z.null(), {
    method: "DELETE",
    headers: etag ? { "If-Match": etag } : {},
  });
}
