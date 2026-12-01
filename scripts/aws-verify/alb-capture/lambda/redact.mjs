// Default-deny redaction of one Application Load Balancer Lambda event (section 3.2 of
// .agents-docs/ALB_B_RUN_PLAN.md). The output keeps every key name as received (casing and order), the
// array shape of every multi-value field and the length of every replaced string, so the shape can be compared
// with `albEvent` in packages/platforms/aws-lambda/src/aws-event-fixtures.ts. It never carries a value that
// was not explicitly allowed: the session assertion is replaced by derived facts only.
import {
  PLACEHOLDER_ARN,
  PLACEHOLDER_IP,
  PLACEHOLDER_TRACE,
  scan,
  TARGET_GROUP_ARN,
} from "./patterns.mjs";

const redactedString = (value) => `<redacted:${String(value).length}>`;
const keyPlaceholder = (key) => `<key:${String(key).length}>`;
const SAFE_KEY = /^[A-Za-z0-9_:.-]{1,64}$/;
const PROBE = /^probe/i;
const OIDC_DATA = "x-amzn-oidc-data";
const OIDC_ACCESS = "x-amzn-oidc-accesstoken";
const OIDC_IDENTITY = "x-amzn-oidc-identity";

/** A key name stays only when it is plain and trips no deny rule; otherwise only its length survives. */
export function safeKey(key) {
  return SAFE_KEY.test(key) && scan(key).length === 0
    ? key
    : keyPlaceholder(key);
}

/** A value that may be kept as received (a `probe*` input of the operator): plain and clean. */
function keepIfClean(value) {
  const text = String(value);
  return /^[\x20-\x7e]{0,200}$/.test(text) && scan(text).length === 0
    ? text
    : redactedString(text);
}

const fixedValue = {
  host: () => "example.com",
  "x-forwarded-for": () => PLACEHOLDER_IP,
  "x-amzn-trace-id": () => PLACEHOLDER_TRACE,
  "user-agent": () => "example-agent",
  "x-forwarded-proto": (v) =>
    /^(?:http|https)$/.test(v) ? v : redactedString(v),
  "x-forwarded-port": (v) => (/^\d{1,5}$/.test(v) ? v : redactedString(v)),
  "content-length": (v) => (/^\d{1,9}$/.test(v) ? v : redactedString(v)),
  "content-type": (v) =>
    /^[a-z0-9.+/-]{1,100}(?:;\s*charset=[A-Za-z0-9-]{1,20})?$/i.test(v) &&
    scan(v).length === 0
      ? v
      : redactedString(v),
  accept: (v) =>
    /^[A-Za-z0-9.+*/;=,\s-]{0,200}$/.test(v) && scan(v).length === 0
      ? v
      : redactedString(v),
};

/** The value of one header (a single string, or each element of a multi-value array). */
function headerValue(name, value) {
  if (typeof value !== "string")
    return redactedString(JSON.stringify(value) ?? "");
  const lower = name.toLowerCase();
  if (lower === "cookie") return cookieValue(value);
  if (lower === OIDC_DATA || lower === OIDC_ACCESS || lower === OIDC_IDENTITY)
    return `<derived:${value.length}>`;
  const fixed = fixedValue[lower];
  if (fixed) return fixed(value);
  if (PROBE.test(lower)) return keepIfClean(value);
  return redactedString(value);
}

/** Cookie names stay, values become `<redacted:n>`; the order of the pairs is kept. */
function cookieValue(header) {
  return header
    .split(";")
    .map((pair) => pair.trim())
    .filter(Boolean)
    .map((pair) => {
      const at = pair.indexOf("=");
      const name = at < 0 ? pair : pair.slice(0, at);
      const value = at < 0 ? "" : pair.slice(at + 1);
      return `${safeKey(name.trim())}=${redactedString(value)}`;
    })
    .join("; ");
}

function headerMap(headers) {
  const out = {};
  for (const [name, value] of Object.entries(headers)) {
    const key = safeKey(name);
    out[key] = Array.isArray(value)
      ? value.map((item) => headerValue(name, item))
      : headerValue(name, value);
  }
  return out;
}

function queryMap(query) {
  const out = {};
  for (const [name, value] of Object.entries(query)) {
    const keep = PROBE.test(name);
    const one = (item) =>
      keep && typeof item === "string"
        ? keepIfClean(item)
        : redactedString(item ?? "");
    out[safeKey(name)] = Array.isArray(value) ? value.map(one) : one(value);
  }
  return out;
}

/** Any value of an unknown field: keys kept (clean), every leaf replaced by its type and length. */
function denyAll(value) {
  if (typeof value === "string") return redactedString(value);
  if (Array.isArray(value)) return value.map(denyAll);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [safeKey(key), denyAll(item)]),
    );
  return `<redacted:${value === null ? "null" : typeof value}>`;
}

function requestContext(context) {
  if (!context || typeof context !== "object") return denyAll(context);
  const out = {};
  for (const [key, value] of Object.entries(context)) {
    if (key === "elb" && value && typeof value === "object") {
      const elb = {};
      for (const [name, item] of Object.entries(value))
        elb[safeKey(name)] =
          name === "targetGroupArn" &&
          typeof item === "string" &&
          TARGET_GROUP_ARN.test(item)
            ? PLACEHOLDER_ARN
            : denyAll(item);
      out[key] = elb;
    } else out[safeKey(key)] = denyAll(value);
  }
  return out;
}

/** The header named (any case) in either header shape; the first value. */
function findHeader(event, wanted) {
  for (const bag of [event.headers, event.multiValueHeaders])
    for (const [name, value] of Object.entries(bag ?? {}))
      if (name.toLowerCase() === wanted)
        return {
          key: safeKey(name),
          value: Array.isArray(value) ? value[0] : value,
        };
  return undefined;
}

const decodeSegment = (segment) => {
  const base64 = segment.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  return Buffer.from(padded, "base64");
};
const parseSegment = (segment) => {
  try {
    const value = JSON.parse(decodeSegment(segment).toString("utf8"));
    return value && typeof value === "object" && !Array.isArray(value)
      ? value
      : undefined;
  } catch {
    return undefined;
  }
};
/** A claim value reduced to its type and length: never the value. */
const shapeOf = (value) =>
  typeof value === "string"
    ? `string:${value.length}`
    : Array.isArray(value)
      ? `array:${value.length}`
      : value === null
        ? "null"
        : typeof value;
const urlShape = (value) => {
  if (typeof value !== "string") return shapeOf(value);
  try {
    return new URL(value).protocol === "https:" ? "https-url" : "other-url";
  } catch {
    return "not-a-url";
  }
};
const numberFact = (value, now) =>
  value === undefined
    ? { present: false }
    : {
        present: true,
        integer: Number.isInteger(value),
        ...(typeof value === "number"
          ? { lifetimeSeconds: Math.round(value - now) }
          : {}),
      };

/** What the assertion shows without being stored: presence, shape, header facts, claim names and types. */
export function deriveAssertion(found, options) {
  if (!found || typeof found.value !== "string") return { present: false };
  const { expectedSigner, now } = options;
  const segments = found.value.split(".");
  const record = {
    present: true,
    headerKey: found.key,
    segments: segments.length,
  };
  if (segments.length !== 3) return { ...record, decodable: false };
  const [head, body, signature] = segments;
  const header = parseSegment(head);
  const payload = parseSegment(body);
  record.signatureLength = signature.length;
  if (!header || !payload) return { ...record, decodable: false };
  const plain = (value) =>
    typeof value === "string" &&
    /^[A-Za-z0-9._-]{1,20}$/.test(value) &&
    scan(value).length === 0
      ? value
      : shapeOf(value);
  record.header = {
    keys: Object.keys(header).map(safeKey),
    alg: plain(header.alg),
    ...(header.typ === undefined ? {} : { typ: plain(header.typ) }),
    kid:
      typeof header.kid === "string"
        ? `<kid:${header.kid.length}>`
        : shapeOf(header.kid),
    signerMatchesLoadBalancerArn:
      typeof header.signer === "string" && expectedSigner
        ? header.signer === expectedSigner
        : null,
    iss: urlShape(header.iss),
    client: shapeOf(header.client),
    exp: numberFact(header.exp, now),
  };
  const claims = {};
  for (const [name, value] of Object.entries(payload))
    if (name !== "exp" && name !== "iat")
      claims[safeKey(name)] = shapeOf(value);
  record.payload = {
    claimNames: Object.keys(payload).map(safeKey),
    exp: numberFact(payload.exp, now),
    iat: numberFact(payload.iat, now),
    otherClaims: claims,
  };
  record.sub = typeof payload.sub === "string" ? payload.sub : undefined;
  return record;
}

/**
 * Redact an ALB event. `expectedSigner` is the load balancer ARN read from the listener (never emitted);
 * `now` is the event time in seconds. Throws are the caller's cue to fail closed.
 */
export function redactEvent(event, options = {}) {
  if (!event || typeof event !== "object" || Array.isArray(event))
    throw new TypeError("event is not an object");
  const now = options.now ?? Date.now() / 1000;
  const expectedSigner = options.expectedSigner ?? "";
  const out = {};
  for (const [key, value] of Object.entries(event)) {
    const name = safeKey(key);
    if (key === "requestContext") out[name] = requestContext(value);
    else if (key === "httpMethod")
      out[name] =
        typeof value === "string" && /^[A-Z]{1,10}$/.test(value)
          ? value
          : denyAll(value);
    else if (key === "path")
      out[name] =
        typeof value === "string" &&
        /^\/__capture\/[A-Za-z0-9._~/-]{0,100}$/.test(value)
          ? value
          : denyAll(value);
    else if (key === "isBase64Encoded")
      out[name] = typeof value === "boolean" ? value : denyAll(value);
    else if (
      key === "queryStringParameters" ||
      key === "multiValueQueryStringParameters"
    )
      out[name] =
        value && typeof value === "object" ? queryMap(value) : denyAll(value);
    else if (key === "headers" || key === "multiValueHeaders")
      out[name] =
        value && typeof value === "object" ? headerMap(value) : denyAll(value);
    else if (key === "body")
      out[name] =
        typeof value === "string"
          ? `<redacted:${value.length}>`
          : denyAll(value);
    else out[name] = denyAll(value);
  }
  const data = findHeader(event, OIDC_DATA);
  const access = findHeader(event, OIDC_ACCESS);
  const identity = findHeader(event, OIDC_IDENTITY);
  const assertion = deriveAssertion(data, { expectedSigner, now });
  const sub = assertion.sub;
  delete assertion.sub;
  const derived = {
    assertion,
    accessToken: access
      ? {
          present: true,
          headerKey: access.key,
          length: String(access.value ?? "").length,
        }
      : { present: false },
    identity: identity
      ? {
          present: true,
          headerKey: identity.key,
          length: String(identity.value ?? "").length,
          equalsPayloadSub: typeof sub === "string" && identity.value === sub,
        }
      : { present: false },
  };
  const result = { redacted: out, derived };
  // The last safety net: nothing the deny rules know may be in the output.
  if (scan(JSON.stringify(result)).length > 0)
    throw new Error("redaction left a denied pattern");
  return result;
}
