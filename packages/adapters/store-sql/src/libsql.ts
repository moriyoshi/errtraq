import { createClient } from "@libsql/client/http";
import type { CreateContext } from "@moriyoshi/errtraq-core";
import type { LibsqlClientLike } from "./libsql/binding.js";
import { createLibsqlStore } from "./libsql/store.js";
import {
  configSchema,
  LIBSQL_TOKEN_BINDING,
  type LibsqlConfig,
} from "./libsql-stack.js";

export { createLibsqlStore } from "./libsql/store.js";
export {
  infra,
  LIBSQL_TOKEN_BINDING,
  libsql,
  manifest,
} from "./libsql-stack.js";

/**
 * Build the store over the fetch-based client (`@libsql/client/http`, which runs on Workers and on
 * Node; `libsql://` URLs use HTTP). Nothing touches the database here: the schema is created by
 * `migrate()`, which only the bootstrap role calls.
 */
export async function create({
  config,
  bindings,
  secretSource,
}: CreateContext<LibsqlConfig>) {
  const parsed = configSchema.parse(config);
  const bound = bindings[LIBSQL_TOKEN_BINDING];
  let authToken: string | undefined;
  if (bound !== undefined) {
    if (typeof bound !== "string" || !bound)
      throw new Error(`Invalid libSQL binding ${LIBSQL_TOKEN_BINDING}`);
    if (parsed.secretDelivery === "value") authToken = bound;
    else if (!secretSource)
      throw new Error("libSQL requires a secret source for its auth token");
    else authToken = await secretSource.read(bound);
  }
  const client = createClient({
    url: parsed.url,
    ...(authToken ? { authToken } : {}),
  });
  const store = createLibsqlStore(client as LibsqlClientLike);
  return Object.assign(store, { close: async () => client.close() });
}
