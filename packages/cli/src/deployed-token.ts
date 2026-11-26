import type { ActiveStore, StackConfig } from "@moriyoshi/errtraq-core";
import {
  type DeployedDependencies,
  openDeployedStack,
} from "./deployed-bootstrap.js";

/** Run an operator action against the deployed stack's store, always closing the connection. */
export async function withDeployedStore<T>(
  stack: StackConfig,
  environment: Readonly<Record<string, string | undefined>>,
  action: (store: ActiveStore) => Promise<T>,
  dependencies?: Pick<DeployedDependencies, "loadModule" | "secretSource">,
): Promise<T> {
  const opened = await openDeployedStack(stack, environment, dependencies);
  try {
    return await action(opened.store);
  } finally {
    await opened.close();
  }
}
