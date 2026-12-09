import { useQueryClient } from "@tanstack/solid-query";
import { useNavigate } from "@tanstack/solid-router";
import { createSignal, Show } from "solid-js";
import { deleteProject, deletionConfirmed } from "../api/project";
import { Section } from "./common";

/**
 * The danger zone of the project settings: deletes the project once its slug is typed. The caller
 * shows it only to a token that carries `project:admin`.
 */
export function DeleteProject(props: { org: string; project: string }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [typed, setTyped] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string>();
  const confirmed = () => deletionConfirmed(typed(), props.project);
  async function remove() {
    if (!confirmed() || busy()) return;
    setBusy(true);
    setError(undefined);
    try {
      await deleteProject(qc, props.org, props.project);
      await navigate({
        to: "/organizations/$org/projects",
        params: { org: props.org },
      });
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "The project was not deleted",
      );
      setBusy(false);
    }
  }
  return (
    <Section title="Delete project" id="delete">
      <div class="danger-zone" data-testid="danger-zone">
        <p>
          Deleting <strong>{props.project}</strong> stops its ingest at once and
          removes its issues, events, releases, source maps and keys in the
          background. This cannot be undone.
        </p>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void remove();
          }}
        >
          <label>
            Type <code>{props.project}</code> to confirm
            <input
              type="text"
              autocomplete="off"
              spellcheck={false}
              value={typed()}
              onInput={(event) => setTyped(event.currentTarget.value)}
              data-testid="delete-confirm"
            />
          </label>{" "}
          <button
            type="submit"
            class="danger"
            disabled={!confirmed() || busy()}
            data-testid="delete-project"
          >
            Delete this project
          </button>
        </form>
        <Show when={error()}>
          {(message) => (
            <p class="notice error" role="alert">
              {message()}
            </p>
          )}
        </Show>
      </div>
    </Section>
  );
}
