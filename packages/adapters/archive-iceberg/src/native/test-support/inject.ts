// Fault injection at the native store's own IO: its object store and its catalog wire. No
// dependency on the test framework, so the same code is bundled into the workerd lane's Worker.
// Test support only.

/** What the wrappers need of an injector: `FaultInjector` of `packages/testing` is one. */
export interface Injector {
  run<T>(op: string, effect: () => Promise<T>): Promise<T>;
}

/** `<scope>.<method>` over every method of `target`, counted and armed by `faults`. */
export function injectBlobs<T extends object>(
  target: T,
  faults: Injector,
  scope = "store.blob",
): T {
  return new Proxy(target, {
    get(inner, property) {
      const value = Reflect.get(inner, property, inner) as unknown;
      if (typeof property !== "string" || typeof value !== "function")
        return value;
      return (...args: unknown[]) =>
        faults.run(`${scope}.${property}`, async () =>
          Reflect.apply(value, inner, args),
        );
    },
  });
}

export interface RigHooks {
  /**
   * Runs before each commit the rig's own store sends (not a peer's), and before the catalog sees
   * it: land another writer's commit here and ours gets the 409.
   */
  beforeCommit?: (ours: number) => Promise<void>;
}

/**
 * A `fetch` that counts and arms the table load and table commit requests of the REST catalog.
 * A fault on either one looks like a network failure to the client: for a commit that is the
 * unknown-outcome path (`CatalogCommitStateUnknownError`), applied or not.
 */
export function injectCatalogFetch(
  inner: typeof fetch,
  faults: Injector,
  hooks: RigHooks = {},
): typeof fetch {
  let commits = 0;
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(
      typeof input === "string" || input instanceof URL ? input : input.url,
    );
    const method = init?.method ?? "GET";
    const isTable = /\/namespaces\/[^/]+\/tables\/[^/]+$/.test(url.pathname);
    if (isTable && method === "POST") {
      await hooks.beforeCommit?.(++commits);
      return faults.run("catalog.commit", () => inner(input, init));
    }
    if (isTable && method === "GET")
      return faults.run("catalog.load", () => inner(input, init));
    return inner(input, init);
  }) as typeof fetch;
}
