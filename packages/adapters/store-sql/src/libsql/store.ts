import type { Clock } from "@moriyoshi/errtraq-core";
import { createD1Store } from "../d1/store.js";
import { type LibsqlClientLike, libsqlBinding } from "./binding.js";

/**
 * The D1 store's batch operations over a libSQL client (a `file:` or `:memory:` database from the
 * Node build in tests, a remote sqld or Turso database from the fetch build). Migrations are
 * explicit (`migrate()`), never run on construction.
 */
export function createLibsqlStore(client: LibsqlClientLike, clock?: Clock) {
  return createD1Store(libsqlBinding(client), clock);
}
