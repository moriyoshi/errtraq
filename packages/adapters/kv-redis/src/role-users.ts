import {
  type Binding,
  type FunctionRole,
  type InfraDescriptor,
  type InfraValue,
  type OutputRef,
  out,
} from "@moriyoshi/errtraq-core";
import { z } from "zod";
import { REDIS_USER_BINDING } from "./stack.js";

/**
 * Per-role cache users (KV slice 6), the KV counterpart of the Postgres `roleUsers`. A role named
 * here gets its own IAM-authenticated cache user whose ACL allows only the commands of the
 * capabilities the author lists, and its own connect policy naming that user alone. The bootstrap
 * function and any function that hosts several roles keep the shared user. The roles are the ones
 * that can hold a KV row; `bootstrap` provisions and keeps the shared user.
 */
export const KV_ROLE_USER_ROLES = [
  "ingest",
  "consumer",
  "record",
  "notifier",
  "api",
  "cron",
  "archive",
] as const satisfies readonly FunctionRole[];
export type KvRoleUserRole = (typeof KV_ROLE_USER_ROLES)[number];
export const KV_ROLE_CAPABILITIES = ["read", "write", "delete"] as const;
export type KvRoleCapability = (typeof KV_ROLE_CAPABILITIES)[number];

const capabilities = z
  .array(z.enum(KV_ROLE_CAPABILITIES))
  .min(1)
  .refine((list) => new Set(list).size === list.length, {
    message: "capabilities must be distinct",
  });
export const roleUsersSchema = z.strictObject(
  Object.fromEntries(
    KV_ROLE_USER_ROLES.map((role) => [role, capabilities.optional()]),
  ) as Record<KvRoleUserRole, z.ZodOptional<typeof capabilities>>,
);
/**
 * The capabilities each named role holds on the KV: `read` (GET), `write` (SET, and the counter
 * script's EVAL with INCRBY and PEXPIRE; it reads too) and `delete` (DEL). List what the role's
 * code does: a command the role needs but was not given fails at runtime with `NOPERM`.
 */
export type KvRoleUsers = z.input<typeof roleUsersSchema>;

export interface NormalisedRoleUser {
  role: KvRoleUserRole;
  capabilities: KvRoleCapability[];
}
export function normaliseRoleUsers(
  input: KvRoleUsers | undefined,
): NormalisedRoleUser[] {
  const parsed = roleUsersSchema.parse(input ?? {});
  return KV_ROLE_USER_ROLES.flatMap((role) => {
    const list = parsed[role];
    return list ? [{ role, capabilities: [...list] }] : [];
  });
}

/** The scope text `capabilities.authorizationScope` carries, honest about the split. */
export function roleUsersScope(
  noun: "cache" | "cluster",
  roleUsers: readonly NormalisedRoleUser[],
  shared: string,
): string {
  if (roleUsers.length === 0) return shared;
  return `IAM grants each of the roles ${roleUsers.map((item) => item.role).join(", ")} connection to its own ${noun} user, whose ACL, not errtraq, allows only the commands of the capabilities listed for that role (GET to read; GET, SET, EVAL, INCRBY and PEXPIRE to write; DEL to delete) on the key prefix. The other roles and the bootstrap function share one user whose ACL allows GET, SET, DEL, EVAL, INCRBY and PEXPIRE on the key prefix.`;
}

/** The module input; omitted when no role has its own user, so existing roots do not change. */
export function roleUsersInput(
  roleUsers: readonly NormalisedRoleUser[],
): Record<string, InfraValue> {
  return roleUsers.length === 0
    ? {}
    : {
        role_users: Object.fromEntries(
          roleUsers.map((item) => [item.role, item.capabilities]),
        ),
      };
}

/**
 * What a user with these capabilities can do: the `write` ACL includes GET (the counter script
 * reads), so a role that lists `write` also holds `read` for validation.
 */
export function effectiveCapabilities(
  capabilities: readonly KvRoleCapability[],
): KvRoleCapability[] {
  return capabilities.includes("write") && !capabilities.includes("read")
    ? ["read", ...capabilities]
    : [...capabilities];
}

/** `rolePolicies`, `roleCapabilities` and bindings for the descriptor, applied over the shared-user ones. */
export function withRoleUsers<C>(
  infra: InfraDescriptor<C>,
  roleUsers: readonly NormalisedRoleUser[],
): InfraDescriptor<C> {
  if (roleUsers.length === 0) return infra;
  const policies: Partial<Record<FunctionRole, OutputRef>> = {};
  for (const { role } of roleUsers)
    policies[role] = out("policies", `role-${role}`, "primary");
  const bindings: Binding[] = [
    ...infra.bindings.map((binding) =>
      binding.name === REDIS_USER_BINDING
        ? { ...binding, withheldWhenDedicated: true }
        : binding,
    ),
    ...roleUsers.map(
      ({ role }): Binding => ({
        name: REDIS_USER_BINDING,
        kind: "env",
        purpose: "primary",
        slotScoped: true,
        value: out("role_user_names", role),
        dedicatedTo: role,
        // The bootstrap function holds every dedicated binding otherwise, and they share one name.
        withheldFrom: ["bootstrap"],
      }),
    ),
  ];
  return {
    ...infra,
    rolePolicies: policies,
    roleCapabilities: Object.fromEntries(
      roleUsers.map(({ role, capabilities }) => [
        role,
        effectiveCapabilities(capabilities),
      ]),
    ),
    bindings,
  };
}
