import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  renderUiShell,
  resolveUiConfig,
  type UiConfig,
} from "@moriyoshi/errtraq-core";
import { afterAll, describe, expect, it } from "vitest";

/**
 * The shell is rendered by `renderUiShell` (standalone, Kubernetes values) and by Terraform's
 * `ui-shell.tf` (Lambda, Cloud Run, Cloudflare, CloudFront). Both must write the same bytes.
 */
const repo = resolve(import.meta.dirname, "../../..");
const COPIES = [
  "infra/modules/aws/lambda-app/ui-shell.tf",
  "infra/modules/google/cloud-run-app/ui-shell.tf",
  "infra/modules/cloudflare/worker-app/ui-shell.tf",
];
const TEMPLATE =
  '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'self\'; connect-src \'self\' __ERRTRAQ_CONNECT_SRC__; object-src \'none\'"><script type="application/json" id="errtraq-config">"__ERRTRAQ_CONFIG__"</script>\n';
const DOCUMENTS: UiConfig[] = [
  { auth: "token" },
  { auth: "proxy" },
  {
    auth: "proxy",
    proxyLogoutUrl: "https://team.example.com/logout?next=/&a=<b>",
  },
  {
    auth: "token",
    signin: {
      publicUrl: "https://Issuer.Example.com/",
      clientId: "errtraq-ui",
    },
  },
  {
    auth: "token",
    oidc: {
      issuer: "https://idp.example.com/realms/errtraq",
      clientId: "spa",
      scopes: "openid email",
      token: "id",
    },
    connectSrc: [
      "https://auth.example.com/oauth2/token",
      "https://IDP.example.com:8443/x",
      "https://idp.example.com/again",
      "https://odd.example.com/\u2028\u2029$&",
    ],
  },
];

let scratch: string | undefined;
afterAll(async () => {
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

describe("the two UI shell renderers", () => {
  it("keep one ui-shell.tf, copied into each module that renders it", async () => {
    const [first, ...rest] = await Promise.all(
      COPIES.map((path) => readFile(join(repo, path), "utf8")),
    );
    for (const [index, copy] of rest.entries())
      expect(copy, COPIES[index + 1]).toBe(first);
  });

  const terraform = spawnSync("terraform", ["version"], { encoding: "utf8" });
  it.skipIf(terraform.status !== 0)(
    "write the same bytes for the same settings (needs terraform)",
    async () => {
      await mkdir(join(repo, ".agents-workspace/tmp"), { recursive: true });
      scratch = await mkdtemp(join(repo, ".agents-workspace/tmp/ui-shell-"));
      await writeFile(
        join(scratch, "ui-shell.tf"),
        await readFile(join(repo, COPIES[0] as string), "utf8"),
      );
      await writeFile(join(scratch, "template.html"), TEMPLATE);
      await writeFile(
        join(scratch, "root.tf"),
        [
          'variable "ui_config" {',
          "  type    = any",
          "  default = null",
          "}",
          // ui-shell.tf's template check reads it; the console never evaluates the check.
          'variable "ui_shell_template_sha256" {',
          "  type    = string",
          "  default = null",
          "}",
          "locals {",
          // Terraform's own interpolation, not a JavaScript template.
          `  ui_shell_template = file("$\{path.module}/template.html")`,
          "}",
          "",
        ].join("\n"),
      );
      for (const [index, document] of DOCUMENTS.entries()) {
        const vars = join(scratch, `${index}.tfvars.json`);
        await writeFile(vars, JSON.stringify({ ui_config: document }));
        const result = spawnSync(
          "terraform",
          ["console", `-var-file=${vars}`],
          {
            cwd: scratch,
            input: "jsonencode(local.ui_shell)\n",
            encoding: "utf8",
          },
        );
        expect(result.status, result.stderr).toBe(0);
        // The console prints the JSON text as an HCL string literal: JSON escapes plus doubled
        // template introducers. One JSON.parse undoes the literal, the next the jsonencode.
        const literal = result.stdout
          .trim()
          .replaceAll("$${", "${")
          .replaceAll("%%{", "%{");
        const rendered = JSON.parse(JSON.parse(literal));
        expect(rendered, JSON.stringify(document)).toBe(
          renderUiShell(TEMPLATE, resolveUiConfig(document)).html,
        );
      }
    },
    60_000,
  );
});
