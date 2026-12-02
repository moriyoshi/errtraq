/** The Keycloak realm the acceptance test imports (`start-dev --import-realm`). */

export const REALM = "errtraq";
export const PASSWORD = "e2e-password-1";
export const CI_SECRET = "e2e-ci-secret";
export const NO_AUDIENCE_SECRET = "e2e-no-audience-secret";
export const SHORT_LIVED_SECRET = "e2e-short-lived-secret";
/** Lifespan of the `short-lived` client's access tokens, for the expired-token case. */
export const SHORT_LIVED_LIFESPAN_SEC = 5;

const audienceMapper = {
  name: "errtraq-audience",
  protocol: "openid-connect",
  protocolMapper: "oidc-audience-mapper",
  consentRequired: false,
  config: {
    "included.custom.audience": "errtraq",
    "id.token.claim": "false",
    "access.token.claim": "true",
  },
};
/** `groups` carries plain group names: without `full.path` off it would be `/errtraq-admins`. */
const groupsMapper = {
  name: "errtraq-groups",
  protocol: "openid-connect",
  protocolMapper: "oidc-group-membership-mapper",
  consentRequired: false,
  config: {
    "claim.name": "groups",
    "full.path": "false",
    "id.token.claim": "true",
    "access.token.claim": "true",
    "userinfo.token.claim": "true",
  },
};

function serviceClient(
  clientId: string,
  secret: string,
  mappers: object[],
  attributes?: Record<string, string>,
) {
  return {
    clientId,
    enabled: true,
    publicClient: false,
    secret,
    clientAuthenticatorType: "client-secret",
    standardFlowEnabled: false,
    implicitFlowEnabled: false,
    directAccessGrantsEnabled: false,
    serviceAccountsEnabled: true,
    protocol: "openid-connect",
    protocolMappers: mappers,
    ...(attributes ? { attributes } : {}),
  };
}

function person(username: string, firstName: string, groups: string[]) {
  return {
    username,
    enabled: true,
    emailVerified: true,
    firstName,
    lastName: "Example",
    email: `${username}@example.test`,
    credentials: [{ type: "password", value: PASSWORD, temporary: false }],
    requiredActions: [],
    groups,
  };
}

function serviceAccount(clientId: string, groups: string[]) {
  return {
    username: `service-account-${clientId}`,
    enabled: true,
    serviceAccountClientId: clientId,
    requiredActions: [],
    groups,
  };
}

export function realmJson(ui: string): object {
  return {
    realm: REALM,
    enabled: true,
    sslRequired: "none",
    registrationAllowed: false,
    groups: [{ name: "errtraq-admins", path: "/errtraq-admins" }],
    users: [
      person("alice", "Alice", ["/errtraq-admins"]),
      person("bob", "Bob", []),
      serviceAccount("errtraq-ci", ["/errtraq-admins"]),
      serviceAccount("no-audience", ["/errtraq-admins"]),
      serviceAccount("short-lived", ["/errtraq-admins"]),
    ],
    clients: [
      {
        clientId: "errtraq-ui",
        enabled: true,
        publicClient: true,
        standardFlowEnabled: true,
        implicitFlowEnabled: false,
        directAccessGrantsEnabled: false,
        serviceAccountsEnabled: false,
        protocol: "openid-connect",
        redirectUris: [`${ui}/auth/callback`],
        webOrigins: [ui],
        attributes: {
          "pkce.code.challenge.method": "S256",
          "post.logout.redirect.uris": `${ui}/login`,
        },
        protocolMappers: [audienceMapper, groupsMapper],
      },
      serviceClient("errtraq-ci", CI_SECRET, [audienceMapper, groupsMapper]),
      serviceClient("no-audience", NO_AUDIENCE_SECRET, [groupsMapper]),
      serviceClient(
        "short-lived",
        SHORT_LIVED_SECRET,
        [audienceMapper, groupsMapper],
        { "access.token.lifespan": String(SHORT_LIVED_LIFESPAN_SEC) },
      ),
    ],
  };
}
