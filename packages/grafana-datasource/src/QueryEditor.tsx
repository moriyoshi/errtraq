import type { QueryEditorProps, SelectableValue } from "@grafana/data";
import {
  InlineField,
  InlineFieldRow,
  InlineSwitch,
  Input,
  RadioButtonGroup,
  Select,
  TagsInput,
} from "@grafana/ui";
// biome-ignore lint/correctness/noUnusedImports: the classic JSX transform (vite.config.ts) needs React in scope
import React, { useEffect, useState } from "react";
import type { DataSource } from "./datasource";
import {
  DEFAULT_EVENT_FIELDS,
  type ErrtraqOptions,
  type ErrtraqQuery,
  type QueryType,
} from "./types";

type Props = QueryEditorProps<DataSource, ErrtraqQuery, ErrtraqOptions>;

const TYPES: SelectableValue<QueryType>[] = [
  { value: "issues", label: "Issues" },
  { value: "events", label: "Events" },
  { value: "eventCounts", label: "Event counts" },
];
const SORTS: SelectableValue<"date" | "new" | "freq">[] = [
  { value: "date", label: "Last seen" },
  { value: "new", label: "First seen" },
  { value: "freq", label: "Count" },
];
const GROUPS: SelectableValue<"issue" | "title">[] = [
  { value: "issue", label: "Issue id" },
  { value: "title", label: "Title" },
];
const PLACEHOLDER: Record<QueryType, string> = {
  issues: "is:unresolved, free text",
  events: "level:error environment:production issue:<id>",
  eventCounts: "issue:<id> (empty: the top issues)",
};

/** One panel query: the project, what to ask, and that query type's own settings. */
export function QueryEditor({
  datasource,
  query,
  onChange,
  onRunQuery,
}: Props) {
  const [projects, setProjects] = useState<SelectableValue<string>[]>([]);
  const [problem, setProblem] = useState<string>();
  useEffect(() => {
    datasource.projects().then(
      (list) =>
        setProjects(
          list.map((p) => ({
            value: p.id,
            label: p.name || p.slug,
            description: p.slug,
          })),
        ),
      (error: unknown) =>
        setProblem(
          (error as { data?: { message?: string } })?.data?.message ??
            "The projects could not be listed",
        ),
    );
  }, [datasource]);
  const type = query.queryType ?? "issues";
  const set = (patch: Partial<ErrtraqQuery>, run = true) => {
    onChange({ ...query, ...patch });
    if (run) onRunQuery();
  };
  // A variable such as `$project` is kept as typed.
  const projectValue =
    projects.find((p) => p.value === query.projectId) ??
    (query.projectId
      ? { value: query.projectId, label: query.projectId }
      : undefined);
  return (
    <>
      <InlineFieldRow>
        <InlineField
          label="Project"
          labelWidth={14}
          error={problem}
          invalid={!!problem}
        >
          <Select
            width={28}
            options={projects}
            value={projectValue}
            allowCustomValue
            placeholder="Choose a project"
            onChange={(v) => set({ projectId: v.value })}
          />
        </InlineField>
        <InlineField label="Query type" labelWidth={14}>
          <RadioButtonGroup
            options={TYPES}
            value={type}
            onChange={(value) => set({ queryType: value })}
          />
        </InlineField>
      </InlineFieldRow>
      <InlineFieldRow>
        <InlineField label="Query" labelWidth={14} grow>
          <Input
            value={query.query ?? ""}
            placeholder={PLACEHOLDER[type]}
            onChange={(e) => set({ query: e.currentTarget.value }, false)}
            onBlur={onRunQuery}
          />
        </InlineField>
      </InlineFieldRow>
      {type === "issues" && (
        <InlineFieldRow>
          <InlineField label="Sort" labelWidth={14}>
            <RadioButtonGroup
              options={SORTS}
              value={query.sort ?? "date"}
              onChange={(value) => set({ sort: value })}
            />
          </InlineField>
          <InlineField label="Limit" labelWidth={10} tooltip="At most 1000">
            <Input
              type="number"
              width={10}
              value={query.limit ?? 100}
              min={1}
              max={1000}
              onChange={(e) =>
                set({ limit: Number(e.currentTarget.value) }, false)
              }
              onBlur={onRunQuery}
            />
          </InlineField>
          <InlineField
            label="Any time"
            labelWidth={12}
            tooltip="List issues regardless of the dashboard's time range; otherwise those last seen in it"
          >
            <InlineSwitch
              value={query.ignoreTimeRange === true}
              onChange={(e) =>
                set({ ignoreTimeRange: e.currentTarget.checked })
              }
            />
          </InlineField>
        </InlineFieldRow>
      )}
      {type === "events" && (
        <InlineFieldRow>
          <InlineField
            label="Columns"
            labelWidth={14}
            tooltip="Event fields (timestamp, title, message, level, environment, release, issue, id, project, culprit, platform) or tag keys"
          >
            <TagsInput
              tags={query.fields ?? DEFAULT_EVENT_FIELDS}
              onChange={(fields) => set({ fields })}
            />
          </InlineField>
        </InlineFieldRow>
      )}
      {type === "eventCounts" && !query.query && (
        <InlineFieldRow>
          <InlineField label="Series by" labelWidth={14}>
            <RadioButtonGroup
              options={GROUPS}
              value={query.groupBy ?? "issue"}
              onChange={(value) => set({ groupBy: value })}
            />
          </InlineField>
          <InlineField label="Top issues" labelWidth={12} tooltip="1 to 10">
            <Input
              type="number"
              width={8}
              value={query.top ?? 5}
              min={1}
              max={10}
              onChange={(e) =>
                set({ top: Number(e.currentTarget.value) }, false)
              }
              onBlur={onRunQuery}
            />
          </InlineField>
        </InlineFieldRow>
      )}
    </>
  );
}
