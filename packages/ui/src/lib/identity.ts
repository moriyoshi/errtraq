/** The signed-in identity as the header shows it. Pure, so it is unit-testable without a DOM. */

export interface IdentityInput {
  kind?: string | undefined;
  name?: string | null | undefined;
  email?: string | null | undefined;
  subject?: string | null | undefined;
}

export interface IdentityLabel {
  /** The full text: the display name, else the email, else the subject, else "Signed in". */
  text: string;
  /** Short badge text for the principal kind. */
  badge: string | null;
}

const BADGES: Record<string, string> = {
  errtraq: "errtraq",
  oidc: "SSO",
  proxy: "proxy",
};

function present(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function identityLabel(input: IdentityInput): IdentityLabel {
  const text =
    present(input.name) ??
    present(input.email) ??
    present(input.subject) ??
    "Signed in";
  return {
    text,
    badge: input.kind ? (BADGES[input.kind] ?? input.kind) : null,
  };
}

/**
 * Cap a string for display at `max` code points, with an ellipsis. The full value stays in a
 * `title` and the accessible name, so nothing is lost; CSS truncates the visible text further.
 */
export function truncate(value: string, max: number): string {
  const points = [...value];
  if (points.length <= max) return value;
  return `${points
    .slice(0, Math.max(max - 1, 0))
    .join("")
    .trimEnd()}…`;
}
