import { execFile } from "node:child_process";
import { createHash, createHmac } from "node:crypto";

/**
 * A small AWS client for the operator-run probes: SigV4 signing over an injectable `fetch`,
 * credential resolution that never persists or prints a credential, and the three wire protocols
 * the probes need (AWS JSON, AWS Query with XML responses, and plain REST). The workspace carries no
 * AWS SDK client packages at its root, and the probes need a dozen calls, so this stays dependency
 * free and runs offline in tests.
 */

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const hmac = (key, data) => createHmac("sha256", key).update(data).digest();
/** RFC 3986 percent-encoding, as SigV4 wants it. */
const encode = (value) =>
  encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );

/** Canonical query string: sorted by encoded name, then value. */
export function canonicalQuery(query) {
  return Object.entries(query)
    .flatMap(([name, value]) =>
      (Array.isArray(value) ? value : [value]).map((item) => [
        encode(name),
        encode(String(item)),
      ]),
    )
    .sort((a, b) =>
      a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1,
    )
    .map(([name, value]) => `${name}=${value}`)
    .join("&");
}

/**
 * Signs a request (AWS Signature Version 4, `Authorization` header). `headers` are lowercase
 * names; `host`, `x-amz-date`, `x-amz-content-sha256` and the session token are added. Returns the
 * headers to send.
 */
export function signRequest({
  method,
  url,
  headers = {},
  body = "",
  credentials,
  region,
  service,
  date = new Date(),
}) {
  const parsed = new URL(url);
  const amzDate = date.toISOString().replace(/[-:]|\.\d{3}/g, "");
  const day = amzDate.slice(0, 8);
  const payloadHash = sha256(body);
  const all = {
    ...headers,
    host: parsed.host,
    "x-amz-date": amzDate,
    ...(service === "s3" ? { "x-amz-content-sha256": payloadHash } : {}),
    ...(credentials.sessionToken
      ? { "x-amz-security-token": credentials.sessionToken }
      : {}),
  };
  const names = Object.keys(all).sort();
  const canonicalHeaders = names
    .map((name) => `${name}:${String(all[name]).trim().replace(/\s+/g, " ")}\n`)
    .join("");
  const query = canonicalQuery(Object.fromEntries(parsed.searchParams));
  // Every service the probes call except S3 double-encodes the path; none of the paths needs it.
  const path = parsed.pathname
    .split("/")
    .map((segment) => encode(decodeURIComponent(segment)))
    .join("/");
  const canonical = [
    method,
    path || "/",
    query,
    canonicalHeaders,
    names.join(";"),
    payloadHash,
  ].join("\n");
  const scope = `${day}/${region}/${service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonical)].join(
    "\n",
  );
  const key = hmac(
    hmac(
      hmac(hmac(`AWS4${credentials.secretAccessKey}`, day), region),
      service,
    ),
    "aws4_request",
  );
  const signature = createHmac("sha256", key).update(toSign).digest("hex");
  return {
    ...all,
    authorization: `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`,
  };
}

const execute = (command, args) =>
  new Promise((done, fail) => {
    execFile(command, args, { timeout: 30_000 }, (error, stdout) =>
      error
        ? fail(new Error("The AWS CLI credential export failed"))
        : done(String(stdout)),
    );
  });

/**
 * Credentials from the environment (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, optional
 * `AWS_SESSION_TOKEN`: what `aws configure export-credentials --format env` prints), else, with a
 * profile, from `aws configure export-credentials --profile <p> --format process` (this is how an
 * SSO profile is honoured: the repository's code does not read SSO profiles itself).
 */
export async function resolveCredentials({ env = {}, profile, run = execute }) {
  if (env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY)
    return {
      accessKeyId: env.AWS_ACCESS_KEY_ID,
      secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
      ...(env.AWS_SESSION_TOKEN ? { sessionToken: env.AWS_SESSION_TOKEN } : {}),
    };
  if (!profile)
    throw new Error(
      "No AWS credentials: export AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY (for example from `aws configure export-credentials --format env`) or pass --profile",
    );
  let parsed;
  try {
    parsed = JSON.parse(
      await run("aws", [
        "configure",
        "export-credentials",
        "--profile",
        profile,
        "--format",
        "process",
      ]),
    );
  } catch {
    throw new Error(
      "Cannot export credentials for the profile (run `aws sso login --profile <profile>` first)",
    );
  }
  if (!parsed?.AccessKeyId || !parsed?.SecretAccessKey)
    throw new Error("The exported credentials are incomplete");
  return {
    accessKeyId: parsed.AccessKeyId,
    secretAccessKey: parsed.SecretAccessKey,
    ...(parsed.SessionToken ? { sessionToken: parsed.SessionToken } : {}),
  };
}

export class AwsError extends Error {
  constructor(service, operation, status, code) {
    super(
      `${service} ${operation} failed (${status}${code ? ` ${code}` : ""})`,
    );
    this.service = service;
    this.operation = operation;
    this.status = status;
    this.code = code;
  }
}

/** A minimal XML reader: element tree of `{ name, text, children }`; no attributes, no entities beyond the five. */
export function parseXml(text) {
  const root = { name: "#root", text: "", children: [] };
  const stack = [root];
  const token =
    /<!\[CDATA\[([\s\S]*?)\]\]>|<(\/?)([A-Za-z_][\w.:-]*)[^>]*?(\/?)>|([^<]+)/g;
  const unescapeXml = (value) =>
    value
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">")
      .replaceAll("&quot;", '"')
      .replaceAll("&apos;", "'")
      .replaceAll("&amp;", "&");
  for (const match of String(text)
    .replace(/<\?xml[^>]*\?>/, "")
    .matchAll(token)) {
    const [, cdata, closing, name, selfClosing, chars] = match;
    const top = stack[stack.length - 1];
    if (cdata !== undefined) top.text += cdata;
    else if (chars !== undefined) top.text += unescapeXml(chars);
    else if (closing) {
      if (stack.length > 1) stack.pop();
    } else {
      const node = { name, text: "", children: [] };
      top.children.push(node);
      if (!selfClosing) stack.push(node);
    }
  }
  return root;
}
/** Direct children named `name`. */
export const children = (node, name) =>
  (node?.children ?? []).filter((child) => child.name === name);
/** Follow a path of child names (`"A/B"`); the first match at each step. */
export function child(node, path) {
  let current = node;
  for (const name of path.split("/")) {
    current = children(current, name)[0];
    if (!current) return undefined;
  }
  return current;
}
export const textOf = (node, path) =>
  (path ? child(node, path) : node)?.text.trim();
/** Every descendant named `name` (document order). */
export function descendants(node, name, found = []) {
  for (const item of node?.children ?? []) {
    if (item.name === name) found.push(item);
    descendants(item, name, found);
  }
  return found;
}

const REGIONLESS = new Set(["iam"]);

/**
 * `createAws({ credentials, region, fetch })`: `json`, `query` and `rest` calls. Responses are
 * `{ status, json | xml, text }`; a non-2xx answer throws an `AwsError` carrying only the service,
 * operation, status and error code (never the response text, which can echo request data).
 */
export function createAws({
  credentials,
  region,
  fetch: fetcher = fetch,
  now = () => new Date(),
  timeoutMs = 30_000,
  retries = 0,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  const endpoint = (service, overrideRegion) => {
    const r = overrideRegion ?? region;
    if (REGIONLESS.has(service)) return `https://${service}.amazonaws.com`;
    return `https://${service}.${r}.amazonaws.com`;
  };
  /** Throttling and 5xx are retried with exponential backoff (IAM's simulator throttles at once). */
  async function send(service, operation, request) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await sendOnce(service, operation, request);
      } catch (error) {
        const retryable =
          error instanceof AwsError &&
          (/Throttl|TooManyRequests|RequestLimitExceeded/.test(error.code) ||
            error.status === 429 ||
            error.status >= 500);
        if (!retryable || attempt >= retries) throw error;
        await sleep(Math.min(20_000, 500 * 2 ** attempt));
      }
    }
  }
  async function sendOnce(
    service,
    operation,
    { method, url, headers, body, signRegion },
  ) {
    const signed = signRequest({
      method,
      url,
      headers,
      body,
      credentials,
      region: REGIONLESS.has(service) ? "us-east-1" : (signRegion ?? region),
      service,
      date: now(),
    });
    const { host: _host, ...sendHeaders } = signed;
    let response;
    try {
      response = await fetcher(url, {
        method,
        headers: sendHeaders,
        ...(method === "GET" || method === "HEAD" ? {} : { body }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new AwsError(service, operation, 0, "NetworkError");
    }
    const text = await response.text().catch(() => "");
    if (!response.ok) {
      let code = "";
      try {
        const parsed = JSON.parse(text);
        code = String(parsed.__type ?? parsed.code ?? parsed.Code ?? "")
          .split("#")
          .pop();
      } catch {
        code = textOf(descendants(parseXml(text), "Code")[0]) ?? "";
      }
      throw new AwsError(
        service,
        operation,
        response.status,
        code.slice(0, 80),
      );
    }
    return { status: response.status, text, headers: response.headers };
  }
  return {
    region,
    /** AWS JSON protocol (DynamoDB, SQS, CloudWatch Logs, Secrets Manager). */
    async json(service, target, payload, { version = "1.1", region: r } = {}) {
      const url = `${endpoint(service, r)}/`;
      const result = await send(service, target, {
        method: "POST",
        url,
        headers: {
          "content-type": `application/x-amz-json-${version}`,
          "x-amz-target": target,
        },
        body: JSON.stringify(payload ?? {}),
        signRegion: r,
      });
      return result.text ? JSON.parse(result.text) : {};
    },
    /** AWS Query protocol (IAM): form-encoded `Action`, XML response parsed to a tree. */
    async query(service, action, params = {}, { version = "2010-05-08" } = {}) {
      const body = canonicalQuery({
        Action: action,
        Version: version,
        ...params,
      });
      const result = await send(service, action, {
        method: "POST",
        url: `${endpoint(service)}/`,
        headers: {
          "content-type": "application/x-www-form-urlencoded; charset=utf-8",
        },
        body,
      });
      return parseXml(result.text);
    },
    /** REST (Lambda, S3). `query` is an object; the response is parsed by `as`. */
    async rest(
      service,
      method,
      path,
      { query = {}, as = "json", region: r } = {},
    ) {
      const qs = canonicalQuery(query);
      const url = `${endpoint(service, r)}${path}${qs ? `?${qs}` : ""}`;
      const result = await send(
        service,
        `${method} ${path.split("/")[1] ?? ""}`,
        {
          method,
          url,
          headers: {},
          body: "",
          signRegion: r,
        },
      );
      if (as === "xml") return parseXml(result.text);
      return result.text ? JSON.parse(result.text) : {};
    },
  };
}
