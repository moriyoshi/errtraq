# Third-party notices

Errtraq is licensed under the MIT License (see [LICENSE](./LICENSE)). It includes or bundles the third-party material
below, each under its own license.

## Included in the source

### Material Symbols

Icon paths in `packages/ui/src/components/Icons.tsx` are taken from Material Symbols (Outlined, weight 400) by Google,
as published in `@material-symbols/svg-400`.

- Copyright Google LLC
- License: Apache License 2.0, <https://www.apache.org/licenses/LICENSE-2.0>
- Source: <https://github.com/google/material-design-icons>

## Bundled into the built web UI, the demo and the documentation site

### Barlow (fonts, through `@fontsource/barlow`)

- Copyright 2017 The Barlow Project Authors (<https://github.com/jpt/barlow>)
- License: SIL Open Font License 1.1, <https://openfontlicense.org>

### Web UI (`packages/ui`)

| Package | License | Copyright |
| --- | --- | --- |
| `solid-js` | MIT | Copyright (c) 2016-2025 Ryan Carniato |
| `@tanstack/solid-query`, `@tanstack/solid-router` | MIT | Copyright (c) 2021-present Tanner Linsley |
| `zod` | MIT | Copyright (c) 2025 Colin McDonnell |
| `highlight.js` | BSD-3-Clause | Copyright (c) 2006, Ivan Sagalaev |

### Browser demo (`packages/demo`)

| Package | License | Copyright |
| --- | --- | --- |
| `just-bash` | Apache-2.0 | Copyright 2025 Vercel Inc. |
| `@xterm/xterm`, `@xterm/addon-fit` | MIT | Copyright (c) 2017-2019, The xterm.js authors; Copyright (c) 2014-2016, SourceLair Private Company; Copyright (c) 2012-2013, Christopher Jeffrey |
| `@sentry/browser` | MIT | Copyright (c) 2019 Functional Software, Inc. dba Sentry |

The demo also bundles the web UI above.

## Compiled into the Grafana plugin's backend

The plugin's Go executables (`packages/grafana-datasource`) statically link Go modules under Apache-2.0 (among them
`github.com/grafana/grafana-plugin-sdk-go`), MIT, BSD and MPL-2.0. The MPL-2.0 modules, used unmodified, are
`github.com/hashicorp/go-plugin` and `github.com/hashicorp/yamux`; their source is at
<https://github.com/hashicorp/go-plugin> and <https://github.com/hashicorp/yamux>. Every module and version is listed in
`packages/grafana-datasource/go.mod`.

## Dependencies

The published packages depend on other npm packages, which are installed separately and keep their own licenses (the
license file in each package). The ones bundled into the builds above carry permissive licenses (MIT, ISC, BSD or
Apache-2.0); the full texts are in each package under `node_modules`.
