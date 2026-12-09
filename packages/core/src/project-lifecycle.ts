import type { Page, Project } from "./domain.js";
import { UnsupportedQueryError } from "./errors.js";
import type {
  ProjectPurgeRepo,
  ProjectRepo,
  StoredProjectRepo,
} from "./ports.js";

/**
 * Hide projects that carry a deletion mark (`Project.deletion`, any state) from every ordinary
 * read, in one place for all stores (`.agents-docs/PROJECT_DELETE_PLAN.md` section 3.2).
 *
 * `get`, `getProjectBySlug`, `list` and `listByOrg` filter the mark out (a filtered page may be
 * short or empty with a cursor, which the paging contract already allows); `getAny` and
 * `listPendingDeletion` are the unfiltered views for the purge job and the id allocator. Writes
 * and key reads are untouched.
 *
 * Idempotent: a repo that already has `getAny` is returned as is, so a store derived by spreading
 * an already decorated one (D1 over the shared SQL store) is not wrapped twice.
 */
export function lifecycleProjects(raw: StoredProjectRepo): ProjectRepo {
  if (typeof (raw as Partial<ProjectRepo>).getAny === "function")
    return raw as ProjectRepo;
  const visible = (project: Project | null): Project | null =>
    project && !project.deletion ? project : null;
  const filter = (page: Page<Project>): Page<Project> => ({
    ...page,
    items: page.items.filter((project) => !project.deletion),
  });
  // Own enumerable members (not a class prototype or a Proxy), so spreading the repo keeps them.
  return {
    getOrg: (id) => raw.getOrg(id),
    getOrgBySlug: (slug) => raw.getOrgBySlug(slug),
    putOrg: (org) => raw.putOrg(org),
    get: async (id) => visible(await raw.get(id)),
    getProjectBySlug: async (orgId, slug) =>
      visible(await raw.getProjectBySlug(orgId, slug)),
    put: (project, options) => raw.put(project, options),
    list: async (cursor, limit) => filter(await raw.list(cursor, limit)),
    listByOrg: async (orgId, cursor, limit) =>
      filter(await raw.listByOrg(orgId, cursor, limit)),
    getKey: (publicKey) => raw.getKey(publicKey),
    putKey: (key) => raw.putKey(key),
    getOrCreateActiveKey: (key) => raw.getOrCreateActiveKey(key),
    listKeys: (projectId) => raw.listKeys(projectId),
    getAny: (id) => raw.get(id),
    listPendingDeletion: async (cursor, limit) => {
      const page = await raw.list(cursor, limit);
      return {
        ...page,
        items: page.items.filter(
          (project) => project.deletion?.state === "pending",
        ),
      };
    },
  };
}

/**
 * A `purge` for a store that does not implement project deletion yet: every call rejects with
 * UnsupportedQueryError. Such a store declares `capabilities.projectPurge: false`.
 */
export const UNSUPPORTED_PURGE: ProjectPurgeRepo = {
  deleteFamily: async () => {
    throw new UnsupportedQueryError("Project purge is not supported");
  },
};

/**
 * Wrap a store so its `projects` member is the lifecycle-aware `ProjectRepo` (see
 * `lifecycleProjects`). Every store factory applies it beside `withIdentifierLimits`, as the
 * outermost decorator (`withProjectLifecycle(withIdentifierLimits(store))`). Every other member is
 * read through from the wrapped store, which binds it; replacing `projects` (for example a test
 * spy) replaces the decorated entry point.
 */
export function withProjectLifecycle<T extends { projects: StoredProjectRepo }>(
  store: T,
): T & { projects: ProjectRepo } {
  const overrides: Record<PropertyKey, unknown> = {
    projects: lifecycleProjects(store.projects),
  };
  return new Proxy(store, {
    get(target, property) {
      if (property in overrides) return overrides[property];
      // Not bound again: the store is already `withIdentifierLimits`-decorated, which binds its
      // own members and hands out test spies as they are.
      return Reflect.get(target, property, target);
    },
    set(target, property, value) {
      if (property in overrides) {
        overrides[property] = value;
        return true;
      }
      return Reflect.set(target, property, value, target);
    },
    defineProperty(target, property, descriptor) {
      if (property in overrides && "value" in descriptor) {
        overrides[property] = descriptor.value;
        return true;
      }
      return Reflect.defineProperty(target, property, descriptor);
    },
  }) as T & { projects: ProjectRepo };
}
