import type { DataSourceInstanceSettings, ScopedVars } from "@grafana/data";
import { DataSourceWithBackend, getTemplateSrv } from "@grafana/runtime";
import {
  DEFAULT_QUERY,
  type ErrtraqOptions,
  type ErrtraqQuery,
  type ProjectOption,
} from "./types";

/**
 * Errtraq's data source in the browser. Queries run in the plugin's backend (so alert rules and
 * the forwarded user identity work); this side fills in dashboard variables and loads the
 * project list for the editor.
 */
export class DataSource extends DataSourceWithBackend<
  ErrtraqQuery,
  ErrtraqOptions
> {
  constructor(instanceSettings: DataSourceInstanceSettings<ErrtraqOptions>) {
    super(instanceSettings);
  }

  getDefaultQuery(): Partial<ErrtraqQuery> {
    return DEFAULT_QUERY;
  }

  /** Dashboard variables (`$project`, `$filter`) are replaced before the query leaves the browser. */
  applyTemplateVariables(
    query: ErrtraqQuery,
    scopedVars: ScopedVars,
  ): ErrtraqQuery {
    const templates = getTemplateSrv();
    return {
      ...query,
      projectId: templates.replace(query.projectId ?? "", scopedVars),
      query: templates.replace(query.query ?? "", scopedVars),
    };
  }

  /** A query without a project would only fail. */
  filterQuery(query: ErrtraqQuery): boolean {
    return !query.hide && !!query.projectId;
  }

  projects(): Promise<ProjectOption[]> {
    return this.getResource("projects");
  }
}
