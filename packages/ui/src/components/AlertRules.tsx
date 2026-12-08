import { useQueryClient } from "@tanstack/solid-query";
import { createSignal, For, Show } from "solid-js";
import {
  ACTION_NOTIFY,
  type AlertRule,
  alertKeys,
  bodyOf,
  COND_FREQUENCY,
  COND_NEW,
  COND_REGRESSION,
  COND_RESOLVED,
  deleteRule,
  describeFilter,
  draftOf,
  emptyDraft,
  INTERVALS,
  LEVELS,
  type RuleDraft,
  saveRule,
  useAlertConfiguration,
  useAlertRules,
} from "../api/alerts";
import { isApiError } from "../api/errors";
import { usePermissions } from "../api/queries";
import { ErrorNotice, Loading, Section, Time } from "./common";

const TRIGGERS: [string, string][] = [
  [COND_NEW, "A new issue is created"],
  [COND_REGRESSION, "A resolved issue comes back"],
  [COND_RESOLVED, "An issue is resolved"],
  [COND_FREQUENCY, "An issue is seen more than N times in a window"],
];

/** One line for the rule list: what fires it and where it goes. */
function summary(rule: AlertRule): string {
  const condition = rule.conditions[0];
  const when =
    TRIGGERS.find(([id]) => id === condition?.id)?.[1] ?? condition?.id ?? "?";
  const detail =
    condition?.id === COND_FREQUENCY
      ? ` (more than ${String(condition.value)} in ${String(condition.interval)})`
      : "";
  return `${when}${detail}`;
}

function RuleForm(props: {
  initial: RuleDraft;
  channels: { slug: string; type: string }[];
  busy: boolean;
  error: string | null;
  onSave: (draft: RuleDraft) => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = createSignal(props.initial);
  const set = <K extends keyof RuleDraft>(key: K, value: RuleDraft[K]) =>
    setDraft((d) => ({ ...d, [key]: value }));
  const toggleChannel = (slug: string, on: boolean) =>
    set(
      "channels",
      on
        ? [...draft().channels, slug]
        : draft().channels.filter((c) => c !== slug),
    );
  return (
    <form
      class="rule-form"
      data-testid="rule-form"
      onSubmit={(event) => {
        event.preventDefault();
        props.onSave(draft());
      }}
    >
      <label for="rule-name">Name</label>
      <input
        id="rule-name"
        name="name"
        required
        maxLength={100}
        value={draft().name}
        onInput={(e) => set("name", e.currentTarget.value)}
      />
      <label for="rule-trigger">Fires when</label>
      <select
        id="rule-trigger"
        value={draft().condition}
        onChange={(e) => set("condition", e.currentTarget.value)}
      >
        <For each={TRIGGERS}>
          {([id, label]) => <option value={id}>{label}</option>}
        </For>
      </select>
      <Show when={draft().condition === COND_FREQUENCY}>
        <div class="rule-inline">
          <label for="rule-count">More than</label>
          <input
            id="rule-count"
            type="number"
            min="0"
            step="1"
            value={draft().value}
            onInput={(e) => set("value", Number(e.currentTarget.value))}
          />
          <label for="rule-interval">events in</label>
          <select
            id="rule-interval"
            value={draft().interval}
            onChange={(e) => set("interval", e.currentTarget.value)}
          >
            <For each={INTERVALS}>{(i) => <option value={i}>{i}</option>}</For>
          </select>
        </div>
      </Show>
      <label for="rule-level">Minimum level</label>
      <select
        id="rule-level"
        value={draft().minLevel}
        onChange={(e) => set("minLevel", e.currentTarget.value)}
      >
        <option value="">Any</option>
        <For each={LEVELS}>
          {([name]) => <option value={name}>{name}</option>}
        </For>
      </select>
      <label for="rule-environment">Environment</label>
      <input
        id="rule-environment"
        placeholder="any"
        maxLength={64}
        value={draft().environment}
        onInput={(e) => set("environment", e.currentTarget.value)}
      />
      <Show when={draft().keptFilters.length > 0}>
        <p class="muted small" data-testid="kept-filters">
          Kept as they are (set through the API):{" "}
          {draft().keptFilters.map(describeFilter).join("; ")}
        </p>
      </Show>
      <label for="rule-frequency">Notify at most once per issue every</label>
      <div class="rule-inline">
        <input
          id="rule-frequency"
          type="number"
          min="1"
          max="43200"
          step="1"
          required
          value={draft().frequency}
          onInput={(e) => set("frequency", Number(e.currentTarget.value))}
        />
        <span class="muted small">minutes</span>
      </div>
      <fieldset class="rule-channels">
        <legend>Send to</legend>
        <For each={props.channels}>
          {(channel) => (
            <label class="rule-check">
              <input
                type="checkbox"
                name="channel"
                value={channel.slug}
                checked={draft().channels.includes(channel.slug)}
                onChange={(e) =>
                  toggleChannel(channel.slug, e.currentTarget.checked)
                }
              />{" "}
              {channel.slug} <span class="muted small">({channel.type})</span>
            </label>
          )}
        </For>
      </fieldset>
      <label class="rule-check">
        <input
          type="checkbox"
          name="enabled"
          checked={draft().enabled}
          onChange={(e) => set("enabled", e.currentTarget.checked)}
        />{" "}
        Enabled
      </label>
      <Show when={props.error}>
        <p class="notice error" role="alert" data-testid="rule-error">
          {props.error}
        </p>
      </Show>
      <div class="rule-actions">
        <button
          type="submit"
          class="primary"
          disabled={
            props.busy || draft().channels.length === 0 || !draft().name.trim()
          }
        >
          Save rule
        </button>
        <button type="button" onClick={props.onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

/** The project's alert rules: list, create, edit, enable toggle, delete. */
export function AlertRules(props: { org: string; project: string }) {
  const qc = useQueryClient();
  const permissions = usePermissions();
  const org = () => props.org;
  const project = () => props.project;
  const readable = () => permissions.canReadAlerts();
  const rules = useAlertRules(org, project, readable);
  const configuration = useAlertConfiguration(org, project, readable);
  const channels = () =>
    configuration.data?.actions.find((a) => a.id === ACTION_NOTIFY)?.services ??
    [];
  const [editing, setEditing] = createSignal<
    { id: string | null; draft: RuleDraft } | undefined
  >();
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [notice, setNotice] = createSignal<string | null>(null);

  const refresh = () =>
    qc.invalidateQueries({
      queryKey: alertKeys.rules(props.org, props.project),
    });
  /** Run a write; a 409 reloads the rules and says why. Returns whether it succeeded. */
  async function run(write: () => Promise<unknown>): Promise<boolean> {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await write();
      await refresh();
      return true;
    } catch (e) {
      if (isApiError(e, "conflict")) {
        await refresh();
        setNotice(
          "The rules changed since this page loaded. They were reloaded: check them and try again.",
        );
        setEditing(undefined);
      } else setError(e instanceof Error ? e.message : "The write failed.");
      return false;
    } finally {
      setBusy(false);
    }
  }
  const etag = () => rules.data?.etag ?? null;
  const save = async (draft: RuleDraft) => {
    const current = editing();
    if (!current) return;
    const ok = await run(() =>
      saveRule(
        props.org,
        props.project,
        etag(),
        bodyOf(draft),
        current.id ?? undefined,
      ),
    );
    if (ok) setEditing(undefined);
  };
  const toggle = (rule: AlertRule) =>
    run(() =>
      saveRule(
        props.org,
        props.project,
        etag(),
        bodyOf({ ...draftOf(rule), enabled: rule.status === "disabled" }),
        rule.id,
      ),
    );
  const remove = (rule: AlertRule) => {
    if (!window.confirm(`Delete the rule "${rule.name}"?`)) return;
    void run(() => deleteRule(props.org, props.project, etag(), rule.id));
  };
  const writable = () => permissions.canWriteAlerts();
  return (
    <Section
      title="Alert rules"
      id="alerts"
      aside={
        <Show when={writable() && rules.isSuccess && !editing()}>
          <button
            type="button"
            data-testid="new-rule"
            disabled={channels().length === 0}
            onClick={() => {
              setError(null);
              setNotice(null);
              setEditing({
                id: null,
                draft: emptyDraft(channels().map((c) => c.slug)),
              });
            }}
          >
            New rule
          </button>
        </Show>
      }
    >
      <Show
        when={readable()}
        fallback={
          <p class="muted" data-testid="alerts-no-scope">
            This token does not carry the <code>alerts:read</code> scope.
          </p>
        }
      >
        <Show when={rules.isError}>
          <Show
            when={isApiError(rules.error) && rules.error.status === 501}
            fallback={
              <ErrorNotice error={rules.error} retry={() => rules.refetch()} />
            }
          >
            <p class="muted" data-testid="alerts-unavailable">
              This server has no alert channels. Define{" "}
              <code>alerts.channels</code> in the stack to use alert rules.
            </p>
          </Show>
        </Show>
        <Show when={rules.isPending}>
          <Loading />
        </Show>
        <Show when={notice()}>
          <p class="notice" role="status" data-testid="rules-reloaded">
            {notice()}
          </p>
        </Show>
        <Show when={rules.isSuccess}>
          <Show when={error() && !editing()}>
            <p class="notice error" role="alert">
              {error()}
            </p>
          </Show>
          <Show when={(rules.data?.rules.length ?? 0) === 0 && !editing()}>
            <p class="muted" data-testid="no-rules">
              No alert rules yet.
            </p>
          </Show>
          <ul class="rules" data-testid="rules">
            <For each={rules.data?.rules}>
              {(rule) => (
                <li class="rule" data-testid="rule" data-rule={rule.id}>
                  <div class="rule-head">
                    <strong>{rule.name}</strong>{" "}
                    <span
                      class="status"
                      data-status={
                        rule.status === "disabled" ? "ignored" : "active"
                      }
                      data-testid="rule-status"
                    >
                      {rule.status === "disabled" ? "disabled" : "enabled"}
                    </span>
                  </div>
                  <div class="muted small">
                    {summary(rule)}; to{" "}
                    {rule.actions
                      .map((a) => String(a.service ?? ""))
                      .join(", ")}
                    ; once per {rule.frequency} min per issue
                  </div>
                  <div class="muted small" data-testid="rule-last-triggered">
                    Last fired:{" "}
                    <Show when={rule.lastTriggered} fallback="Never">
                      {(at) => <Time value={at()} />}
                    </Show>
                  </div>
                  <Show when={writable()}>
                    <div class="rule-actions">
                      <button
                        type="button"
                        data-testid="toggle-rule"
                        disabled={busy()}
                        aria-label={`${rule.status === "disabled" ? "Enable" : "Disable"} ${rule.name}`}
                        onClick={() => void toggle(rule)}
                      >
                        {rule.status === "disabled" ? "Enable" : "Disable"}
                      </button>
                      <button
                        type="button"
                        disabled={busy()}
                        aria-label={`Edit ${rule.name}`}
                        onClick={() => {
                          setError(null);
                          setNotice(null);
                          setEditing({ id: rule.id, draft: draftOf(rule) });
                        }}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        disabled={busy()}
                        aria-label={`Delete ${rule.name}`}
                        onClick={() => remove(rule)}
                      >
                        Delete
                      </button>
                    </div>
                  </Show>
                </li>
              )}
            </For>
          </ul>
          <Show when={editing()} keyed>
            {(current) => (
              <RuleForm
                initial={current.draft}
                channels={channels()}
                busy={busy()}
                error={error()}
                onSave={(draft) => void save(draft)}
                onCancel={() => setEditing(undefined)}
              />
            )}
          </Show>
          <Show when={!writable()}>
            <p class="muted small">
              This token does not carry the <code>alerts:write</code> scope, so
              the rules are read-only here.
            </p>
          </Show>
        </Show>
      </Show>
    </Section>
  );
}
