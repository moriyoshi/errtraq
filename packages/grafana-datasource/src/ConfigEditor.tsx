import type {
  DataSourcePluginOptionsEditorProps,
  SelectableValue,
} from "@grafana/data";
import {
  InlineField,
  InlineSwitch,
  Input,
  SecretInput,
  Select,
} from "@grafana/ui";
// biome-ignore lint/correctness/noUnusedImports: the classic JSX transform (vite.config.ts) needs React in scope
import React from "react";
import type { ErrtraqOptions, ErrtraqSecureOptions } from "./types";

type Props = DataSourcePluginOptionsEditorProps<
  ErrtraqOptions,
  ErrtraqSecureOptions
>;

const LABEL = 24;
const TOKENS: SelectableValue<"access" | "id">[] = [
  {
    value: "access",
    label: "Access token",
    description: "The provider's access token is a JWT Errtraq verifies",
  },
  {
    value: "id",
    label: "ID token",
    description:
      "Errtraq verifies the ID token (audience: Grafana's client id)",
  },
];

/**
 * The data source settings: where Errtraq is, which organization, and as whom to query. With
 * "Forward OAuth Identity" each user queries as themselves (Errtraq must list Grafana's identity
 * provider in its `issuers`); the API token covers alert rules and anything without a user.
 */
export function ConfigEditor({ options, onOptionsChange }: Props) {
  const json = options.jsonData;
  const setJson = (patch: Partial<ErrtraqOptions>) =>
    onOptionsChange({ ...options, jsonData: { ...json, ...patch } });
  const tokenSet = options.secureJsonFields?.apiToken === true;
  return (
    <>
      <InlineField
        label="Errtraq URL"
        labelWidth={LABEL}
        tooltip="The origin of Errtraq's API, such as https://errtraq.example.com"
      >
        <Input
          width={48}
          value={json.url ?? ""}
          placeholder="https://errtraq.example.com"
          onChange={(e) => setJson({ url: e.currentTarget.value })}
        />
      </InlineField>
      <InlineField
        label="Organization"
        labelWidth={LABEL}
        tooltip="The organization slug every query reads"
      >
        <Input
          width={48}
          value={json.orgSlug ?? ""}
          placeholder="default"
          onChange={(e) => setJson({ orgSlug: e.currentTarget.value })}
        />
      </InlineField>
      <InlineField
        label="Forward OAuth Identity"
        labelWidth={LABEL}
        tooltip="Query Errtraq as the signed-in Grafana user, with the token Grafana got from its identity provider"
      >
        <InlineSwitch
          value={json.oauthPassThru === true}
          onChange={(e) => setJson({ oauthPassThru: e.currentTarget.checked })}
        />
      </InlineField>
      {json.oauthPassThru && (
        <InlineField
          label="Forwarded token"
          labelWidth={LABEL}
          tooltip="Which of the user's tokens Errtraq trusts"
        >
          <Select
            width={48}
            options={TOKENS}
            value={json.forwardedToken ?? "access"}
            onChange={(v) => setJson({ forwardedToken: v.value ?? "access" })}
          />
        </InlineField>
      )}
      <InlineField
        label="API token"
        labelWidth={LABEL}
        tooltip={
          json.oauthPassThru
            ? "Used only when no user is signed in: alert rules, reports, public dashboards. Optional."
            : "A read-only Errtraq JWT, such as errtraq token mint --scope event:read"
        }
      >
        <SecretInput
          width={48}
          isConfigured={tokenSet}
          value={options.secureJsonData?.apiToken ?? ""}
          placeholder="eyJ…"
          onChange={(e) =>
            onOptionsChange({
              ...options,
              secureJsonData: { apiToken: e.currentTarget.value },
            })
          }
          onReset={() =>
            onOptionsChange({
              ...options,
              secureJsonFields: {
                ...options.secureJsonFields,
                apiToken: false,
              },
              secureJsonData: { ...options.secureJsonData, apiToken: "" },
            })
          }
        />
      </InlineField>
    </>
  );
}
