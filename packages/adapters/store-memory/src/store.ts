import {
  type ActiveStore,
  type ArchiveState,
  type ArtifactBundle,
  assertFacetKey,
  assertFacetLimit,
  assertStatsRange,
  bundleDebugIdsDigest,
  type Clock,
  ConflictError,
  type ErasureRequest,
  FACET_KEYS,
  type FacetKey,
  firstEventFields,
  type Issue,
  type IssueStatsRepo,
  issueSearchWords,
  type KV,
  NotFoundError,
  type Org,
  type Project,
  type ProjectKey,
  type Release,
  type StoredEvent,
  SubjectLeaseLostError,
  type SubjectManifestRef,
  statsIncrements,
  UnsupportedQueryError,
  VersionConflictError,
  withIdentifierLimits,
  withProjectLifecycle,
} from "@moriyoshi/errtraq-core";
import { MemoryKV } from "./memory-kv.js";
import {
  compareKeys,
  compareUtf8,
  copy,
  eventOrder,
  eventPage,
  page,
} from "./shared.js";

/** Whether every word is the start of a word of the issue's title, culprit or message. */
function matchesWords(issue: Issue, words: string[]): boolean {
  const message = issue.metadata.message ?? issue.metadata.value;
  const text = [issue.title, issue.culprit, message]
    .filter((part): part is string => typeof part === "string")
    .join(" ")
    .normalize("NFC")
    .toLowerCase();
  const own = text.match(/[\p{L}\p{N}_]+/gu) ?? [];
  return words.every((word) => own.some((w) => w.startsWith(word)));
}

export interface MemoryActiveStoreOptions {
  /** Declare hourly statistics and tag facets unsupported (the repo then rejects). Default true. */
  stats?: boolean;
  /**
   * Serve `IssueQuery.text` (every word a prefix of a word of the title, culprit or message,
   * case-insensitive). Default false: the store then rejects free text like any store without an index.
   */
  textSearch?: boolean;
  /** Serve `purge.deleteFamily` (project deletion). Default true; false declares it unsupported. */
  projectPurge?: boolean;
}

export class MemoryActiveStore implements ActiveStore {
  readonly capabilities: ActiveStore["capabilities"];
  /** The durable KV facet; its TTLs follow the store's clock when it has one. */
  readonly kv: KV;
  /** project|issue -> UTC hour start -> count. */
  private hourly = new Map<string, Map<string, number>>();
  /** project -> UTC hour start -> count of all the project's events (unsharded: one process). */
  private projectHourly = new Map<string, Map<string, number>>();
  /** project|issue|key -> value -> count. */
  private facets = new Map<string, Map<string, number>>();
  private orgs = new Map<string, Org>();
  private projectRows = new Map<string, Project>();
  private keys = new Map<string, ProjectKey>();
  private issueRows = new Map<string, Issue>();
  private eventRows = new Map<string, StoredEvent>();
  private releaseRows = new Map<string, Release>();
  private bundles = new Map<string, ArtifactBundle>();
  private bundleMarkers = new Map<string, string>();
  private states = new Map<string, ArchiveState>();
  private erasures = new Map<string, ErasureRequest>();
  private manifests = new Map<string, SubjectManifestRef>();
  private key(...parts: string[]) {
    return JSON.stringify(parts);
  }
  constructor(
    private readonly ttlClock?: Clock,
    deleteStrategy: "explicit" | "ttl" = "explicit",
    options: MemoryActiveStoreOptions = {},
  ) {
    const statsOn = options.stats ?? true;
    this.capabilities = {
      lastSeenRangeOnOtherSort: false,
      textSearch: options.textSearch ?? false,
      recordEvents: true,
      issueStats: statsOn,
      tagFacets: statsOn,
      projectPurge: options.projectPurge ?? true,
    };
    this.stats = this.createStats(statsOn);
    this.kv = new MemoryKV(ttlClock);
    if (deleteStrategy === "ttl" && !ttlClock)
      throw new Error("TTL store needs a clock");
    this.events.capabilities.deleteStrategy = deleteStrategy;
    // biome-ignore lint/correctness/noConstructorReturn: the guard proxy is the store every caller receives
    return withProjectLifecycle(withIdentifierLimits(this));
  }
  private purgeExpired(): void {
    if (this.events.capabilities.deleteStrategy !== "ttl" || !this.ttlClock)
      return;
    for (const [key, event] of this.eventRows)
      if (event.expiresAt && event.expiresAt <= this.ttlClock.now())
        this.eventRows.delete(key);
  }
  async migrate(): Promise<void> {}
  // getAny and listPendingDeletion are added by withProjectLifecycle in the constructor.
  projects = {
    getOrg: async (id) => copy(this.orgs.get(id) ?? null),
    getOrgBySlug: async (slug) =>
      copy([...this.orgs.values()].find((o) => o.slug === slug) ?? null),
    putOrg: async (org) => {
      if (
        [...this.orgs.values()].some(
          (row) => row.slug === org.slug && row.id !== org.id,
        )
      )
        throw new ConflictError("Organization slug exists");
      this.orgs.set(org.id, copy(org));
    },
    get: async (id) => copy(this.projectRows.get(id) ?? null),
    getProjectBySlug: async (orgId, slug) =>
      copy(
        [...this.projectRows.values()].find(
          (p) => p.orgId === orgId && p.slug === slug,
        ) ?? null,
      ),
    put: async (project, options) => {
      if (options?.expectedVersion !== undefined) {
        const stored = this.projectRows.get(project.id);
        if (
          !stored ||
          (stored.alertRulesVersion ?? 0) !== options.expectedVersion
        )
          throw new VersionConflictError("Project changed concurrently");
      }
      if (
        [...this.projectRows.values()].some(
          (row) =>
            row.orgId === project.orgId &&
            row.slug === project.slug &&
            row.id !== project.id,
        )
      )
        throw new ConflictError("Project slug exists");
      this.projectRows.set(project.id, copy(project));
    },
    list: async (cursor, limit) =>
      page(
        [...this.projectRows.values()].sort((a, b) =>
          compareKeys([a.id], [b.id]),
        ),
        cursor,
        limit,
        (p) => [p.id],
        "projects",
      ),
    listByOrg: async (orgId, cursor, limit) =>
      page(
        [...this.projectRows.values()]
          .filter((p) => p.orgId === orgId)
          .sort((a, b) => compareKeys([a.id], [b.id])),
        cursor,
        limit,
        (p) => [p.id],
        JSON.stringify(["projects", orgId]),
      ),
    getKey: async (key) => copy(this.keys.get(key) ?? null),
    putKey: async (key) => {
      const other = this.keys.get(key.publicKey);
      if (other && other.id !== key.id) throw new ConflictError("Key exists");
      for (const [value, row] of this.keys)
        if (row.id === key.id && value !== key.publicKey)
          this.keys.delete(value);
      this.keys.set(key.publicKey, copy(key));
    },
    getOrCreateActiveKey: async (key) => {
      const existing = [...this.keys.values()].find(
        (row) => row.projectId === key.projectId && !row.revokedAt,
      );
      if (existing) return copy(existing);
      if (this.keys.has(key.publicKey)) throw new ConflictError("Key exists");
      this.keys.set(key.publicKey, copy(key));
      return copy(key);
    },
    listKeys: async (projectId) =>
      copy(
        [...this.keys.values()].filter((key) => key.projectId === projectId),
      ),
  } as ActiveStore["projects"];
  purge: ActiveStore["purge"] = {
    deleteFamily: async (projectId, family, options) => {
      if (!this.capabilities.projectPurge)
        throw new UnsupportedQueryError("Project purge is not supported");
      const { limit } = options;
      if (!Number.isSafeInteger(limit) || limit < 1)
        throw new RangeError("limit must be a positive integer");
      // One deleter per primary row, in the family's dependency order (see ProjectPurgeRepo).
      const rows: Array<() => void> = [];
      const byId = <T extends { id: string }>(a: T, b: T) =>
        compareKeys([a.id], [b.id]);
      if (family === "issues") {
        // The row map is keyed by (project, fingerprint); statistics by (project, issue id).
        // The project-wide counters go with the last issue row (the family's last deleter), so a
        // bounded purge leaves them until every issue is gone and no extra row is counted.
        const issueRows = [...this.issueRows]
          .filter(([, row]) => row.projectId === projectId)
          .sort(([, a], [, b]) => compareKeys([a.id], [b.id]));
        for (const [index, [rowKey, issue]] of issueRows.entries())
          rows.push(() => {
            if (index === issueRows.length - 1)
              this.projectHourly.delete(projectId);
            this.hourly.delete(this.key(projectId, issue.id));
            for (const facet of [...this.facets.keys()]) {
              const [p, i] = JSON.parse(facet) as string[];
              if (p === projectId && i === issue.id) this.facets.delete(facet);
            }
            this.issueRows.delete(rowKey);
          });
      } else if (family === "bundles") {
        for (const bundle of [...this.bundles.values()]
          .filter((row) => row.projectId === projectId)
          .sort(byId))
          rows.push(() => {
            const owner = this.key(projectId, bundle.id);
            for (const [marker, value] of [...this.bundleMarkers])
              if (value === owner) this.bundleMarkers.delete(marker);
            this.bundles.delete(owner);
          });
      } else if (family === "releases") {
        for (const release of [...this.releaseRows.values()]
          .filter((row) => row.projectId === projectId)
          .sort(byId))
          rows.push(() =>
            this.releaseRows.delete(this.key(projectId, release.id)),
          );
      } else if (family === "keys") {
        for (const key of [...this.keys.values()]
          .filter((row) => row.projectId === projectId)
          .sort(byId))
          rows.push(() => this.keys.delete(key.publicKey));
      } else {
        for (const request of [...this.erasures.values()]
          .filter((row) => row.projectId === projectId)
          .sort(byId))
          rows.push(() =>
            this.erasures.delete(this.key(projectId, request.id)),
          );
        for (const manifest of [...this.manifests.values()]
          .filter((row) => row.projectId === projectId)
          .sort((a, b) => compareKeys([a.day], [b.day])))
          rows.push(() =>
            this.manifests.delete(this.key(projectId, manifest.day)),
          );
        if (this.states.has(projectId))
          rows.push(() => this.states.delete(projectId));
      }
      for (const run of rows.slice(0, limit)) run();
      return {
        deleted: Math.min(rows.length, limit),
        hasMore: rows.length > limit,
      };
    },
  };
  private recordOne: (
    occurrence: import("@moriyoshi/errtraq-core").Occurrence,
    event: StoredEvent,
  ) => import("@moriyoshi/errtraq-core").RecordResult = (occurrence, event) => {
    this.purgeExpired();
    if (
      occurrence.projectId !== event.projectId ||
      occurrence.eventId !== event.eventId ||
      occurrence.issueId !== event.issueId ||
      occurrence.receivedAt !== event.receivedAt
    )
      throw new Error("Occurrence and event mismatch");
    const eventKey = this.key(event.projectId, event.eventId);
    const existing = this.eventRows.get(eventKey);
    if (existing) {
      const issue = [...this.issueRows.values()].find(
        (row) =>
          row.projectId === existing.projectId && row.id === existing.issueId,
      );
      if (!issue) throw new Error("Stored event has no issue");
      return {
        inserted: false,
        issue: copy(issue),
        isNew: false,
        isRegression: false,
      };
    }
    const eventCopy = copy(event);
    const key = this.key(occurrence.projectId, occurrence.fingerprint);
    const previous = this.issueRows.get(key);
    if (previous && previous.id !== occurrence.issueId)
      throw new Error("Issue ID does not match fingerprint");
    let issue = previous ? copy(previous) : undefined;
    const isNew = !issue;
    const isRegression =
      issue?.status === "resolved" &&
      (!issue.resolvedAt || occurrence.receivedAt > issue.resolvedAt);
    if (!issue) {
      issue = {
        id: occurrence.issueId,
        projectId: occurrence.projectId,
        fingerprint: occurrence.fingerprint,
        status: "unresolved",
        title: occurrence.title,
        culprit: occurrence.culprit,
        level: occurrence.level,
        type: occurrence.type,
        metadata: copy(occurrence.metadata),
        ...firstEventFields(occurrence),
        firstSeen: occurrence.receivedAt,
        lastSeen: occurrence.receivedAt,
        count: 0,
        lastEventId: occurrence.eventId,
        lastEventReceivedAt: occurrence.receivedAt,
      };
    }
    issue.count++;
    if (occurrence.receivedAt < issue.firstSeen)
      issue.firstSeen = occurrence.receivedAt;
    if (
      occurrence.receivedAt > issue.lastSeen ||
      (occurrence.receivedAt === issue.lastSeen &&
        occurrence.eventId > issue.lastEventId)
    ) {
      issue.lastSeen = occurrence.receivedAt;
      issue.lastEventReceivedAt = occurrence.receivedAt;
      issue.lastEventId = occurrence.eventId;
    }
    if (isRegression) {
      issue.status = "unresolved";
      delete issue.resolvedAt;
    }
    this.issueRows.set(key, issue);
    this.eventRows.set(eventKey, eventCopy);
    this.count(event);
    return {
      inserted: true,
      issue: copy(issue),
      isNew,
      isRegression: !!isRegression,
    };
  };

  private count(event: StoredEvent): void {
    // One event per call here; a group aggregates the same way, adapters write per distinct item.
    const increments = statsIncrements([event]);
    const issue = this.key(event.projectId, event.issueId);
    const hours = this.hourly.get(issue) ?? new Map<string, number>();
    for (const { hour, count } of increments.hours)
      hours.set(hour, (hours.get(hour) ?? 0) + count);
    this.hourly.set(issue, hours);
    const total =
      this.projectHourly.get(event.projectId) ?? new Map<string, number>();
    for (const { hour, count } of increments.hours)
      total.set(hour, (total.get(hour) ?? 0) + count);
    this.projectHourly.set(event.projectId, total);
    for (const { key, value, count } of increments.facets) {
      const id = this.key(event.projectId, event.issueId, key);
      const values = this.facets.get(id) ?? new Map<string, number>();
      values.set(value, (values.get(value) ?? 0) + count);
      this.facets.set(id, values);
    }
  }
  private snapshotStats(): [
    Map<string, Map<string, number>>,
    Map<string, Map<string, number>>,
    Map<string, Map<string, number>>,
  ] {
    const clone = (m: Map<string, Map<string, number>>) =>
      new Map([...m].map(([k, v]) => [k, new Map(v)]));
    return [clone(this.hourly), clone(this.facets), clone(this.projectHourly)];
  }
  private createStats(enabled: boolean): IssueStatsRepo {
    const unsupported = () => {
      throw new UnsupportedQueryError("Statistics are not supported");
    };
    const ranked = (projectId: string, issueId: string, key: FacetKey) =>
      [...(this.facets.get(this.key(projectId, issueId, key)) ?? [])]
        .map(([value, count]) => ({ value, count }))
        .sort((a, b) => b.count - a.count || compareUtf8(a.value, b.value));
    return {
      expiry: "explicit",
      series: async (projectId, issueIds, range) => {
        if (!enabled) unsupported();
        assertStatsRange(issueIds, range);
        const seen = new Set<string>();
        const out = [];
        for (const issueId of issueIds) {
          if (seen.has(issueId)) continue;
          seen.add(issueId);
          const buckets = [
            ...(this.hourly.get(this.key(projectId, issueId)) ?? []),
          ]
            .filter(([hour]) => hour >= range.from && hour < range.to)
            .map(([hour, count]) => ({ hour: hour as never, count }))
            .sort((a, b) => compareUtf8(a.hour, b.hour));
          out.push({ issueId, buckets });
        }
        return out;
      },
      projectSeries: async (projectId, range) => {
        if (!enabled) unsupported();
        assertStatsRange([], range);
        return [...(this.projectHourly.get(projectId) ?? [])]
          .filter(([hour]) => hour >= range.from && hour < range.to)
          .map(([hour, count]) => ({ hour: hour as never, count }))
          .sort((a, b) => compareUtf8(a.hour, b.hour));
      },
      tagFacets: async (projectId, issueId, options) => {
        if (!enabled) unsupported();
        assertFacetLimit(options.limit);
        const out = [];
        for (const key of FACET_KEYS) {
          const all = ranked(projectId, issueId, key);
          if (!all.length) continue;
          out.push({
            key,
            totalValues: all.length,
            totalCount: all.reduce((sum, row) => sum + row.count, 0),
            topValues: all.slice(0, options.limit),
          });
        }
        return out;
      },
      tagValues: async (projectId, issueId, key, options) => {
        if (!enabled) unsupported();
        assertFacetKey(key);
        return page(
          ranked(projectId, issueId, key),
          options?.cursor,
          options?.limit,
          (row) => [row.count, row.value],
          JSON.stringify(["tag-values", projectId, issueId, key]),
          (a, b) =>
            -compareKeys([a[0] ?? 0], [b[0] ?? 0]) ||
            compareKeys([a[1] ?? ""], [b[1] ?? ""]),
        );
      },
      deleteBefore: async (projectId, cutoff, options) => {
        if (!enabled) unsupported();
        const limit = options?.limit ?? 500;
        let deleted = 0;
        let more = false;
        // Project-wide buckets are removed in full and are not counted in `deleted`.
        const total = this.projectHourly.get(projectId);
        for (const hour of [...(total?.keys() ?? [])])
          if (hour < cutoff) total?.delete(hour);
        for (const [id, hours] of this.hourly) {
          if (JSON.parse(id)[0] !== projectId) continue;
          for (const hour of [...hours.keys()].sort()) {
            if (hour >= cutoff) break;
            if (deleted >= limit) {
              more = true;
              break;
            }
            hours.delete(hour);
            deleted++;
          }
        }
        return { deleted, hasMore: more };
      },
    };
  }
  stats: IssueStatsRepo;

  recordEvent: ActiveStore["recordEvent"] = async (occurrence, event) =>
    this.recordOne(occurrence, event);

  recordEvents: ActiveStore["recordEvents"] = async (group) => {
    if (!Array.isArray(group) || group.length < 1 || group.length > 10)
      throw new RangeError("Record group must contain 1 to 10 events");
    const first = group[0]?.occurrence;
    if (!first) throw new TypeError("Missing record group");
    for (const { occurrence, event } of group) {
      if (
        occurrence.projectId !== first.projectId ||
        occurrence.issueId !== first.issueId ||
        occurrence.fingerprint !== first.fingerprint ||
        occurrence.projectId !== event.projectId ||
        occurrence.issueId !== event.issueId ||
        occurrence.eventId !== event.eventId ||
        occurrence.receivedAt !== event.receivedAt
      )
        throw new TypeError("Record group identity mismatch");
      copy(occurrence);
      copy(event);
    }
    const oldIssues = new Map(this.issueRows),
      oldEvents = new Map(this.eventRows),
      oldStats = this.snapshotStats();
    try {
      const results = group.map(({ occurrence, event }) =>
        this.recordOne(occurrence, event),
      );
      const final = this.issueRows.get(
        this.key(first.projectId, first.fingerprint),
      );
      return results.map((result) =>
        final &&
        result.issue.projectId === first.projectId &&
        result.issue.id === first.issueId
          ? { ...result, issue: copy(final) }
          : result,
      );
    } catch (error) {
      this.issueRows = oldIssues;
      this.eventRows = oldEvents;
      [this.hourly, this.facets, this.projectHourly] = oldStats;
      throw error;
    }
  };

  issues: ActiveStore["issues"] = {
    getById: async (id) =>
      copy([...this.issueRows.values()].filter((issue) => issue.id === id)),
    get: async (projectId, id) =>
      copy(
        [...this.issueRows.values()].find(
          (i) => i.projectId === projectId && i.id === id,
        ) ?? null,
      ),
    list: async (query) => {
      if (
        (query.text !== undefined && !this.capabilities.textSearch) ||
        ((query.from || query.to) && query.sort !== "lastSeen")
      )
        throw new UnsupportedQueryError("Unsupported filter");
      const words =
        query.text === undefined ? undefined : issueSearchWords(query.text);
      const rows = [...this.issueRows.values()].filter(
        (i) =>
          i.projectId === query.projectId &&
          (!words || matchesWords(i, words)) &&
          (!query.status || i.status === query.status) &&
          (!query.from || i.lastSeen >= query.from) &&
          (!query.to || i.lastSeen < query.to),
      );
      rows.sort((a, b) => {
        const av = a[query.sort],
          bv = b[query.sort];
        return av < bv ? 1 : av > bv ? -1 : compareKeys([a.id], [b.id]);
      });
      return page(
        rows,
        query.cursor,
        query.limit,
        (issue) => [issue[query.sort], issue.id],
        JSON.stringify([
          "issues",
          query.projectId,
          query.sort,
          query.status ?? null,
          query.from ?? null,
          query.to ?? null,
          ...(words ? [words] : []),
        ]),
        (a, b) =>
          -compareKeys([a[0] ?? ""], [b[0] ?? ""]) ||
          compareKeys([a[1] ?? ""], [b[1] ?? ""]),
      );
    },
    repairAfterErasure: async (projectId, id) => {
      const issue = [...this.issueRows.values()].find(
        (i) => i.projectId === projectId && i.id === id,
      );
      if (!issue) throw new NotFoundError("Issue not found");
      if (!this.eventRows.has(this.key(projectId, issue.lastEventId))) {
        const newest = [...this.eventRows.values()]
          .filter((e) => e.projectId === projectId && e.issueId === id)
          .sort(eventOrder)
          .at(-1);
        if (newest) {
          issue.lastEventId = newest.eventId;
          issue.lastEventReceivedAt = newest.receivedAt;
        }
      }
      return copy(issue);
    },
    update: async (projectId, id, patch) => {
      const issue = [...this.issueRows.values()].find(
        (i) => i.projectId === projectId && i.id === id,
      );
      if (!issue) throw new NotFoundError("Issue not found");
      Object.assign(issue, copy(patch));
      return copy(issue);
    },
  };
  events: ActiveStore["events"] = {
    capabilities: { deleteStrategy: "explicit" },
    get: async (projectId, eventId) => {
      this.purgeExpired();
      return copy(this.eventRows.get(this.key(projectId, eventId)) ?? null);
    },
    listByIssue: async (query) => {
      this.purgeExpired();
      return eventPage(
        [...this.eventRows.values()].filter(
          (e) =>
            e.projectId === query.projectId &&
            (!query.issueId || e.issueId === query.issueId) &&
            (!query.from || e.receivedAt >= query.from) &&
            (!query.to || e.receivedAt < query.to),
        ),
        query,
      );
    },
    scanOlderThan: async (projectId, cutoff, options) => {
      this.purgeExpired();
      const all = [...this.eventRows.values()]
        .filter((e) => e.projectId === projectId && e.receivedAt < cutoff)
        .sort(eventOrder);
      return page(
        all,
        options?.cursor,
        options?.limit,
        (event) => [event.receivedAt, event.eventId],
        JSON.stringify(["scan", projectId, cutoff]),
      );
    },
    deleteBatch: async (projectId, ids) => {
      for (const id of ids) this.eventRows.delete(this.key(projectId, id));
    },
  };
  releases: ActiveStore["releases"] = {
    get: async (projectId, id) =>
      copy(this.releaseRows.get(this.key(projectId, id)) ?? null),
    getReleaseByVersion: async (projectId, version) =>
      copy(
        [...this.releaseRows.values()].find(
          (r) => r.projectId === projectId && r.version === version,
        ) ?? null,
      ),
    put: async (release) => {
      if (
        [...this.releaseRows.values()].some(
          (row) =>
            row.projectId === release.projectId &&
            row.version === release.version &&
            row.id !== release.id,
        )
      )
        throw new ConflictError("Release version exists");
      this.releaseRows.set(
        this.key(release.projectId, release.id),
        copy(release),
      );
    },
    list: async (projectId, cursor, limit) =>
      page(
        [...this.releaseRows.values()]
          .filter((r) => r.projectId === projectId)
          .sort((a, b) => compareKeys([a.id], [b.id])),
        cursor,
        limit,
        (r) => [r.id],
        JSON.stringify(["releases", projectId]),
      ),
    getBundle: async (projectId, bundleId) =>
      copy(this.bundles.get(this.key(projectId, bundleId)) ?? null),
    beginBundle: async (bundle, manifest) => {
      if (
        bundle.state !== "pending" ||
        !bundle.pendingExpiresAt ||
        JSON.stringify(bundle.manifest) !== JSON.stringify(manifest)
      )
        throw new ConflictError("Invalid pending bundle");
      const key = this.key(bundle.projectId, bundle.id);
      const old = this.bundles.get(key);
      if (old && JSON.stringify(old) !== JSON.stringify(bundle))
        throw new ConflictError("Bundle already exists");
      this.bundles.set(key, copy(bundle));
    },
    putBundleDebugIds: async (projectId, bundleId, ids, manifestIds) => {
      const digest = await bundleDebugIdsDigest(manifestIds);
      const key = this.key(projectId, bundleId),
        bundle = this.bundles.get(key);
      if (bundle?.state !== "pending" || bundle.cleanupStarted)
        throw new ConflictError("Bundle is not pending");
      const expected = new Set(manifestIds);
      if (
        ids.length > 100 ||
        expected.size !== manifestIds.length ||
        manifestIds.length !== bundle.manifest.debugIdCount ||
        digest !== bundle.manifest.digest ||
        ids.some((id) => !expected.has(id))
      )
        throw new ConflictError("Chunk does not match bundle manifest");
      for (const id of ids) {
        const owner = this.bundleMarkers.get(this.key(projectId, id));
        if (owner && owner !== key)
          throw new ConflictError("Debug ID already owned");
      }
      for (const id of ids)
        this.bundleMarkers.set(this.key(projectId, id), key);
    },
    verifyAndActivateBundle: async (projectId, bundleId, ids) => {
      const key = this.key(projectId, bundleId);
      const digest = await bundleDebugIdsDigest(ids);
      const bundle = this.bundles.get(key);
      if (!bundle || bundle.cleanupStarted)
        throw new ConflictError("Bundle not found or being cleaned");
      if (
        new Set(ids).size !== ids.length ||
        ids.length !== bundle.manifest.debugIdCount ||
        digest !== bundle.manifest.digest ||
        ids.some(
          (id) => this.bundleMarkers.get(this.key(projectId, id)) !== key,
        ) ||
        [...this.bundleMarkers.values()].filter((owner) => owner === key)
          .length !== ids.length
      )
        throw new ConflictError("Bundle manifest does not match markers");
      bundle.state = "active";
      delete bundle.pendingExpiresAt;
    },
    listPendingBundles: async (projectId, before, cursor, limit) =>
      page(
        [...this.bundles.values()]
          .filter(
            (b) =>
              b.projectId === projectId &&
              b.state === "pending" &&
              !!b.pendingExpiresAt &&
              b.pendingExpiresAt <= before,
          )
          .sort((a, b) => compareKeys([a.id], [b.id])),
        cursor,
        limit,
        (b) => [b.id],
        JSON.stringify(["pending-bundles", projectId, before]),
      ),
    claimPendingBundleCleanup: async (projectId, bundleId, before) => {
      const bundle = this.bundles.get(this.key(projectId, bundleId));
      if (
        bundle?.state !== "pending" ||
        !bundle.pendingExpiresAt ||
        bundle.pendingExpiresAt > before
      )
        return null;
      bundle.cleanupStarted = true;
      bundle.cleanupId ??= crypto.randomUUID();
      return copy(bundle);
    },
    clearPendingBundleDebugIds: async (projectId, bundleId, ids, cleanupId) => {
      const digest = await bundleDebugIdsDigest(ids);
      const key = this.key(projectId, bundleId),
        bundle = this.bundles.get(key);
      if (
        bundle?.state !== "pending" ||
        !bundle.cleanupStarted ||
        bundle.cleanupId !== cleanupId
      )
        throw new ConflictError("Bundle cleanup not claimed");
      if (bundle.cleanupMarkersCleared) return;
      if (
        ids.length !== bundle.manifest.debugIdCount ||
        new Set(ids).size !== ids.length ||
        digest !== bundle.manifest.digest
      )
        throw new ConflictError("Invalid bundle manifest");
      const expected = new Set(ids.map((id) => this.key(projectId, id)));
      for (const [marker, owner] of this.bundleMarkers)
        if (owner === key && !expected.has(marker))
          throw new ConflictError("Unexpected bundle marker");
      for (const [marker, owner] of this.bundleMarkers)
        if (owner === key) this.bundleMarkers.delete(marker);
      bundle.cleanupMarkersCleared = true;
    },
    finishPendingBundleCleanup: async (projectId, bundleId, cleanupId) => {
      const key = this.key(projectId, bundleId),
        bundle = this.bundles.get(key);
      if (!bundle) return;
      if (
        bundle.state !== "pending" ||
        !bundle.cleanupMarkersCleared ||
        bundle.cleanupId !== cleanupId
      )
        throw new ConflictError("Bundle cleanup claim changed");
      this.bundles.delete(key);
    },
    listBundles: async (projectId, releaseId, cursor, limit) =>
      page(
        [...this.bundles.values()]
          .filter((b) => b.projectId === projectId && b.releaseId === releaseId)
          .sort((a, b) => compareKeys([a.id], [b.id])),
        cursor,
        limit,
        (b) => [b.id],
        JSON.stringify(["bundles", projectId, releaseId]),
      ),
    deleteBundle: async (projectId, bundleId) => {
      const key = this.key(projectId, bundleId);
      if (this.bundles.get(key)?.state === "pending")
        throw new ConflictError("Pending bundles require the cleanup protocol");
      this.bundles.delete(key);
      for (const [marker, owner] of this.bundleMarkers)
        if (owner === key) this.bundleMarkers.delete(marker);
    },
    findBundleByDebugId: async (projectId, debugId) =>
      copy(
        [...this.bundles.values()].find(
          (b) =>
            b.projectId === projectId &&
            b.state === "active" &&
            this.bundleMarkers.get(this.key(projectId, debugId)) ===
              this.key(projectId, b.id),
        ) ?? null,
      ),
  };
  meta: ActiveStore["meta"] = {
    getArchiveState: async (projectId) =>
      copy(this.states.get(projectId) ?? null),
    compareAndSetArchiveState: async (projectId, expected, next) => {
      if (
        (this.states.get(projectId)?.version ?? null) !== expected ||
        next.projectId !== projectId ||
        next.version !== (expected === null ? 0 : expected + 1)
      )
        throw new VersionConflictError("Archive version conflict");
      this.states.set(projectId, copy(next));
    },
    getErasureRequest: async (projectId, id) =>
      copy(this.erasures.get(this.key(projectId, id)) ?? null),
    listErasureRequests: async ({ state, projectId, cursor, limit }) =>
      page(
        [...this.erasures.values()]
          .filter(
            (r) =>
              (!state || r.state === state) &&
              (!projectId || r.projectId === projectId),
          )
          .sort(
            (a, b) =>
              compareKeys([a.projectId], [b.projectId]) ||
              compareKeys([a.id], [b.id]),
          ),
        cursor,
        limit,
        (r) => [r.projectId, r.id],
        JSON.stringify(["erasures", projectId ?? null, state ?? null]),
      ),
    compareAndSetErasureRequest: async (projectId, id, expected, next) => {
      const key = this.key(projectId, id);
      if (
        (this.erasures.get(key)?.version ?? null) !== expected ||
        next.projectId !== projectId ||
        next.id !== id ||
        next.version !== (expected === null ? 0 : expected + 1)
      )
        throw new VersionConflictError("Erasure version conflict");
      this.erasures.set(key, copy(next));
    },
    getSubjectManifest: async (projectId, day) =>
      copy(this.manifests.get(this.key(projectId, day)) ?? null),
    compareAndSetSubjectManifest: async (
      projectId,
      day,
      expected,
      next,
      lease,
    ) => {
      const state = this.states.get(projectId);
      if (
        lease.projectId !== projectId ||
        !state ||
        state.version !== lease.version ||
        state.lease?.owner !== lease.owner
      )
        throw new SubjectLeaseLostError("The archive lease is not current");
      const key = this.key(projectId, day);
      if (
        (this.manifests.get(key)?.version ?? null) !== expected ||
        next.projectId !== projectId ||
        next.day !== day ||
        next.version !== (expected === null ? 0 : expected + 1)
      )
        throw new VersionConflictError("Subject manifest version conflict");
      this.manifests.set(key, copy(next));
    },
  };
}
