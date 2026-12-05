import { DataSourcePlugin } from "@grafana/data";
import { ConfigEditor } from "./ConfigEditor";
import { DataSource } from "./datasource";
import { QueryEditor } from "./QueryEditor";
import type { ErrtraqOptions, ErrtraqQuery } from "./types";

/** The entry Grafana loads (`dist/module.js`). */
export const plugin = new DataSourcePlugin<
  DataSource,
  ErrtraqQuery,
  ErrtraqOptions
>(DataSource)
  .setConfigEditor(ConfigEditor)
  .setQueryEditor(QueryEditor);
