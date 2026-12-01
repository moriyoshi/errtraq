// A test-only ES256 key and the signed `x-amzn-oidc-data` assertion a load balancer adds after it
// authenticates a user, following "Authenticate users using an Application Load Balancer":
// https://docs.aws.amazon.com/elasticloadbalancing/latest/application/listener-authenticate-users.html
// ("Verify the signer", "User claims encoding and signature verification"): a JWT whose header
// carries `alg` ES256, `kid`, `signer` (the load balancer ARN), `iss` and `client`, whose payload
// carries the IdP's user-info claims and `exp`, encoded with standard base64 and padding; the key
// is a PEM public key served at https://public-keys.auth.elb.<region>.amazonaws.com/<kid>.

export interface AlbKey {
  kid: string;
  privateKey: CryptoKey;
  publicKey: CryptoKey;
}

export async function generateAlbKey(kid = "ec-1"): Promise<AlbKey> {
  const pair = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  return { kid, privateKey: pair.privateKey, publicKey: pair.publicKey };
}

const standardBase64 = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes));
const encodeJson = (value: unknown) =>
  standardBase64(new TextEncoder().encode(JSON.stringify(value)));

/** The PEM the load balancer's key endpoint serves for the key. */
export async function albPublicKeyPem(key: AlbKey): Promise<string> {
  const der = new Uint8Array(
    await crypto.subtle.exportKey("spki", key.publicKey),
  );
  const body = standardBase64(der)
    .match(/.{1,64}/g)
    ?.join("\n");
  return `-----BEGIN PUBLIC KEY-----\n${body}\n-----END PUBLIC KEY-----\n`;
}

export async function signAlbAssertion(
  key: AlbKey,
  claims: Record<string, unknown>,
  header: Record<string, unknown>,
  options: { tamper?: boolean } = {},
): Promise<string> {
  const head = encodeJson({ alg: "ES256", kid: key.kid, ...header });
  const body = encodeJson(claims);
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      key.privateKey,
      new TextEncoder().encode(`${head}.${body}`),
    ),
  );
  if (options.tamper) signature[0] = (signature[0] ?? 0) ^ 0xff;
  return `${head}.${body}.${standardBase64(signature)}`;
}
