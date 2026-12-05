import type { DataQuery, DataSourceJsonData } from "@grafana/data";

/** What one panel query asks Errtraq; the backend (`pkg/plugin`) reads the same keys. */
export type QueryType = "issues" | "events" | "eventCounts";

export interface ErrtraqQuery extends DataQuery {
  queryType?: QueryType;
  /** The numeric id of the one project the query reads; dashboard variables are allowed. */
  projectId?: string;
  /** `is:` and free text for issues, the events filter grammar for events, `issue:<id>` for counts. */
  query?: string;
  sort?: "date" | "new" | "freq";
  limit?: number;
  ignoreTimeRange?: boolean;
  fields?: string[];
  groupBy?: "issue" | "title";
  top?: number;
}

export const DEFAULT_QUERY: Partial<ErrtraqQuery> = {
  queryType: "issues",
  query: "is:unresolved",
  sort: "date",
};

/** The events table's columns when a query names none (the backend's default). */
export const DEFAULT_EVENT_FIELDS = [
  "timestamp",
  "title",
  "level",
  "environment",
  "release",
  "issue",
  "id",
];

export interface ErrtraqOptions extends DataSourceJsonData {
  url?: string;
  orgSlug?: string;
  /** Grafana's own "Forward OAuth Identity" key. */
  oauthPassThru?: boolean;
  /** Which forwarded token Errtraq trusts. */
  forwardedToken?: "access" | "id";
}

export interface ErrtraqSecureOptions {
  apiToken?: string;
}

export interface ProjectOption {
  id: string;
  slug: string;
  name: string;
}
