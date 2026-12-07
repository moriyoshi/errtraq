import {
  deriveAccess,
  deriveDeployment,
  isEnvRef,
  isVariableRef,
  type ResolvedStack,
  selections,
  type UiBlock,
  uiConfigOf,
} from "@moriyoshi/errtraq-core";

/** A literal, or the reference that stands for it (`variable(NAME)`, `env(NAME)`). */
function shown(value: unknown): string {
  if (isVariableRef(value)) return `variable(${value.name})`;
  if (isEnvRef(value)) return `env(${value.name})`;
  return String(value);
}
/** What the stack's `ui` block implies for the browser (see `uiConfigOf`). */
export function describeUi(config: {
  ui?: UiBlock;
  proxyAuth?: unknown;
  tokenIssuer?: unknown;
}): string {
  const ui = uiConfigOf(config);
  const parts =
    ui.auth === "proxy"
      ? [
          "proxy mode (the identity-aware proxy signs people in)",
          ...(ui.proxyLogoutUrl === undefined
            ? []
            : [`sign-out ${shown(ui.proxyLogoutUrl)}`]),
        ]
      : ui.signin
        ? [
            `token mode, built-in sign-in at ${shown(ui.signin.publicUrl)}/signin (client ${ui.signin.clientId})`,
          ]
        : ui.oidc
          ? [
              `token mode, sign-in at ${shown(ui.oidc.issuer)} (client ${shown(ui.oidc.clientId)})`,
            ]
          : ["token mode, a pasted JWT"];
  if (ui.connectSrc)
    parts.push(`also connects to ${ui.connectSrc.map(shown).join(", ")}`);
  return `Web UI: ${parts.join("; ")}${
    config.ui?.directory === undefined
      ? ""
      : ` (files from ${config.ui.directory})`
  }`;
}

/** Format only names and structural relationships; never render binding values. */
export function formatValidation(stack: ResolvedStack): string {
  const lines: string[] = [];
  lines.push(`Valid stack: ${stack.name}`);
  for (const [path, selection] of selections(stack)) {
    lines.push(`Selection ${path}: ${selection.manifest.id}`);
    const scope = selection.manifest.capabilities.authorizationScope;
    if (typeof scope === "string") lines.push(`  Authorization: ${scope}`);
  }
  const view = deriveDeployment(stack);
  const access = deriveAccess(stack);
  for (const fn of view.functions) {
    lines.push(`Function ${fn.id}: ${fn.roles.join(", ")}`);
    lines.push(
      `  Bindings: ${[...fn.envBindings, ...fn.secretBindings, ...fn.platformBindings].map(({ binding }) => binding.name).join(", ") || "none"}`,
    );
    lines.push(
      `  Capabilities: ${
        access.grants
          .filter((grant) => grant.functionId === fn.id)
          .map(
            (grant) =>
              `${grant.selection}.${grant.capability}.${grant.purpose}`,
          )
          .join(", ") || "none"
      }`,
    );
    // A binding-presence platform (Cloudflare) cannot narrow a grant: say so rather than imply it.
    if (fn.bindingGrants?.length)
      lines.push(
        "  Whole-resource access (a binding cannot scope a capability): every capability above is delivered by a binding that reaches the whole resource",
      );
  }
  for (const trigger of view.triggers)
    lines.push(
      trigger.kind === "queue"
        ? `Topics ${trigger.topics.join(", ")}: ${trigger.physical} -> ${trigger.functionId}`
        : `Cron ${trigger.name}: ${trigger.schedule} -> ${trigger.functionId}`,
    );
  const platform = stack.platform.config as { ui?: UiBlock };
  if (platform.ui) lines.push(describeUi(platform));
  return lines.join("\n");
}
