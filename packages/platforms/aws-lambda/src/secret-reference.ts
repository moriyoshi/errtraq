// Kept apart from `stack.ts` so the handler bundle does not pull in the stack configuration.
/** A Secrets Manager secret ARN: the only reference `createSecretsManagerSource` reads. */
export const SECRET_ARN_PATTERN =
  "^arn:[a-z0-9-]+:secretsmanager:[a-z0-9-]+:\\d{12}:secret:[A-Za-z0-9/_+=.@!-]+-[A-Za-z0-9]{6}$";
export const SECRET_ARN = new RegExp(SECRET_ARN_PATTERN);
