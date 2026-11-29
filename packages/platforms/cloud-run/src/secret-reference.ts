// Kept apart from `stack.ts` so the service bundle does not pull in the stack configuration.
/** `projects/<project>/secrets/<id>` (latest) or with an explicit `/versions/<n|latest>`. */
export const SECRET_IDENTIFIER_PATTERN =
  "^projects/[a-z0-9][a-z0-9-]{0,61}[a-z0-9]/secrets/[A-Za-z0-9_-]{1,255}(?:/versions/(?:latest|[1-9][0-9]*))?$";
export const SECRET_IDENTIFIER = new RegExp(SECRET_IDENTIFIER_PATTERN);
