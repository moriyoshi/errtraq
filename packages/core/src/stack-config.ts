import { z } from "zod";
import {
  type EnvRef,
  isEnvRef,
  isVariableRef,
  type VariableRef,
} from "./stack-model.js";

/** Config references resolve from the runtime environment, or from TF_VAR values at runtime. */
export function configReference<T extends z.ZodType>(schema: T) {
  return z.union([
    z.custom<EnvRef | VariableRef>(
      (value) =>
        isVariableRef(value) || (isEnvRef(value) && value.phase === "runtime"),
    ),
    schema,
  ]);
}

/**
 * The settings of a platform's `ui` block that every platform shares (see `UiBlock` and
 * `uiConfigOf` in ui-settings.ts); each platform adds its own hosting options beside them.
 */
export const uiBlockFields = {
  /** A UI built elsewhere, relative to the stack file; absent, the installed `@moriyoshi/errtraq-ui`. */
  directory: z.string().min(1).optional(),
  /** Single sign-on with another OpenID provider; it must also be in `issuers`. */
  oidc: z
    .strictObject({
      issuer: configReference(z.string().min(1)),
      clientId: configReference(z.string().min(1)),
      scopes: z.string().min(1).optional(),
      token: z.enum(["access", "id"]).optional(),
    })
    .optional(),
  /** Proxy mode: the proxy's own sign-out URL, where "Sign out" goes. */
  proxyLogoutUrl: configReference(z.string().min(1)).optional(),
  /** Extra origins the page may call, such as a provider's token endpoint host. */
  connectSrc: z
    .array(configReference(z.string().min(1)))
    .min(1)
    .max(10)
    .optional(),
};
