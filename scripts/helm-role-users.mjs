// Per-role database users in the rendered chart (`.agents-docs/LTM/PER_ROLE_DB_USERS.md`). Split out of
// helm-check.mjs so that a test can drive it with hand-made pods (importing helm-check.mjs runs
// the whole check).

/** The store engines whose `secret` mode delivers a connection URI per role. */
export const ROLE_USER_ENGINES = ["POSTGRES", "MYSQL"];

/**
 * A pod that has a credential of its own (`ERRTRAQ_<ENGINE>_SECRET_<ROLE>`, ENGINE being POSTGRES
 * or MYSQL) must not also hold the shared one (`ERRTRAQ_<ENGINE>_SECRET`, the schema owner),
 * neither as the identifier nor as the Secret key. Only the bootstrap workload may hold both (it
 * provisions the users) and it must then hold every role credential. The engines are checked
 * independently: one engine's credential does not excuse another's.
 */
export function assertRoleUsers({ pods, podOf, values }) {
  const failures = [];
  const bootstrap = values.bootstrap?.workload;
  const envOf = (item) =>
    podOf(item).spec.containers.flatMap((c) => c.env ?? []);
  for (const engine of ROLE_USER_ENGINES) {
    const shared = `ERRTRAQ_${engine}_SECRET`;
    const dedicatedName = new RegExp(`^${shared}_[A-Z]+$`);
    const sharedKeys = new Set(
      pods
        .flatMap(envOf)
        .filter((e) => e.name === shared && e.value)
        .map((e) => e.value),
    );
    const dedicated = (env) => env.filter((e) => dedicatedName.test(e.name));
    const allDedicated = new Set(
      pods.flatMap((item) => dedicated(envOf(item)).map((e) => e.name)),
    );
    for (const item of pods) {
      const label = `${item.kind}/${item.metadata.name}`;
      const env = envOf(item);
      const own = dedicated(env);
      if (!own.length) continue;
      const component =
        podOf(item).metadata.labels["app.kubernetes.io/component"];
      if (component === bootstrap) {
        for (const name of allDedicated)
          if (!own.some((e) => e.name === name))
            failures.push(`${label}: the bootstrap pod lacks ${name}`);
        continue;
      }
      if (env.some((e) => e.name === shared))
        failures.push(
          `${label}: holds a role database credential and the shared one`,
        );
      for (const entry of env)
        if (entry.valueFrom?.secretKeyRef && sharedKeys.has(entry.name))
          failures.push(
            `${label}: receives the shared database Secret key ${entry.name} next to its own role credential`,
          );
      if (own.length > 1)
        failures.push(`${label}: holds several role database credentials`);
    }
  }
  return failures;
}
