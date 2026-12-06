import { defineCommand } from "just-bash";
import type { DemoBackend } from "../backend";

/**
 * `curl` for the demo shell. just-bash ships a curl only when its network layer is configured, and
 * the demo must not have a network, so this command talks to the in-memory backend instead: URLs
 * under `$ERRTRAQ_URL` go to `backend.fetch`, everything else fails like an unreachable host.
 */

const STATUS_TEXT: Record<number, string> = {
  200: "OK",
  201: "Created",
  202: "Accepted",
  204: "No Content",
  301: "Moved Permanently",
  302: "Found",
  304: "Not Modified",
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  409: "Conflict",
  412: "Precondition Failed",
  413: "Payload Too Large",
  415: "Unsupported Media Type",
  422: "Unprocessable Entity",
  429: "Too Many Requests",
  500: "Internal Server Error",
  502: "Bad Gateway",
  503: "Service Unavailable",
};

/** Options that take a value, by their short and long names. */
const VALUE_OPTIONS: Record<string, string> = {
  "-X": "request",
  "--request": "request",
  "-H": "header",
  "--header": "header",
  "-d": "data",
  "--data": "data",
  "--data-ascii": "data",
  "--data-raw": "data-raw",
  "--data-binary": "data-binary",
  "--json": "json",
  "-o": "output",
  "--output": "output",
  "-w": "write-out",
  "--write-out": "write-out",
  "-u": "user",
  "--user": "user",
  "-A": "user-agent",
  "--user-agent": "user-agent",
  "-e": "referer",
  "--referer": "referer",
  "--url": "url",
  "-m": "ignored",
  "--max-time": "ignored",
  "--connect-timeout": "ignored",
  "--retry": "ignored",
};

const FLAGS: Record<string, string> = {
  "-s": "silent",
  "--silent": "silent",
  "-S": "show-error",
  "--show-error": "show-error",
  "-i": "include",
  "--include": "include",
  "-I": "head",
  "--head": "head",
  "-f": "fail",
  "--fail": "fail",
  "--fail-with-body": "fail-with-body",
  "-v": "verbose",
  "--verbose": "verbose",
  "-O": "remote-name",
  "--remote-name": "remote-name",
  // Accepted and ignored: nothing to follow, compress, verify or measure in memory.
  "-L": "ignored",
  "--location": "ignored",
  "--compressed": "ignored",
  "-k": "ignored",
  "--insecure": "ignored",
  "-#": "ignored",
  "--progress-bar": "ignored",
  "--no-progress-meter": "ignored",
  "--http1.1": "ignored",
  "--http2": "ignored",
  "-g": "ignored",
  "--globoff": "ignored",
};

interface Options {
  method: string | undefined;
  headers: [string, string][];
  data: { kind: "data" | "raw" | "binary"; value: string }[];
  json: string[];
  output: string | undefined;
  writeOut: string | undefined;
  user: string | undefined;
  userAgent: string | undefined;
  referer: string | undefined;
  urls: string[];
  flags: Set<string>;
}

class UsageError extends Error {
  constructor(
    message: string,
    readonly exitCode = 2,
  ) {
    super(message);
  }
}

function parseArgs(args: readonly string[]): Options {
  const options: Options = {
    method: undefined,
    headers: [],
    data: [],
    json: [],
    output: undefined,
    writeOut: undefined,
    user: undefined,
    userAgent: undefined,
    referer: undefined,
    urls: [],
    flags: new Set(),
  };
  const apply = (kind: string, value: string) => {
    switch (kind) {
      case "request":
        options.method = value;
        break;
      case "header": {
        const colon = value.indexOf(":");
        // `-H 'Name;'` sends an empty header and `-H 'Name:'` removes one; neither is needed here.
        if (colon > 0)
          options.headers.push([
            value.slice(0, colon).trim(),
            value.slice(colon + 1).trim(),
          ]);
        break;
      }
      case "data":
        options.data.push({ kind: "data", value });
        break;
      case "data-raw":
        options.data.push({ kind: "raw", value });
        break;
      case "data-binary":
        options.data.push({ kind: "binary", value });
        break;
      case "json":
        options.json.push(value);
        break;
      case "output":
        options.output = value;
        break;
      case "write-out":
        options.writeOut = value;
        break;
      case "user":
        options.user = value;
        break;
      case "user-agent":
        options.userAgent = value;
        break;
      case "referer":
        options.referer = value;
        break;
      case "url":
        options.urls.push(value);
        break;
    }
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (arg === "--") {
      options.urls.push(...args.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = eq > 0 ? arg.slice(0, eq) : arg;
      const valueKind = VALUE_OPTIONS[name];
      const flag = FLAGS[name];
      if (valueKind) {
        let value: string | undefined;
        if (eq > 0) value = arg.slice(eq + 1);
        else {
          value = args[++i];
          if (value === undefined)
            throw new UsageError(`option ${name}: requires parameter`);
        }
        apply(valueKind, value);
      } else if (flag && eq < 0) options.flags.add(flag);
      else throw new UsageError(`option ${name}: is unknown`);
      continue;
    }
    if (arg.length > 1 && arg.startsWith("-")) {
      // A cluster of short options (`-sSf`, `-XPOST`, `-d@file`); a value option takes the rest.
      for (let j = 1; j < arg.length; j++) {
        const name = `-${arg[j]}`;
        const valueKind = VALUE_OPTIONS[name];
        const flag = FLAGS[name];
        if (valueKind) {
          let value = arg.slice(j + 1);
          if (!value) {
            const next = args[++i];
            if (next === undefined)
              throw new UsageError(`option ${name}: requires parameter`);
            value = next;
          }
          apply(valueKind, value);
          break;
        }
        if (flag) options.flags.add(flag);
        else throw new UsageError(`option ${name}: is unknown`);
      }
      continue;
    }
    options.urls.push(arg);
  }
  return options;
}

const latin1Bytes = (text: string): Uint8Array =>
  Uint8Array.from(text, (ch) => ch.charCodeAt(0) & 0xff);
const utf8 = new TextEncoder();

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** `%{name}` variables and `\n`-style escapes of `--write-out`. */
function expandWriteOut(format: string, vars: Record<string, string>): string {
  return format.replace(
    /%\{([a-z_]+)\}|%%|\\([nrt\\])/g,
    (match, name, escaped) => {
      if (match === "%%") return "%";
      if (escaped)
        return { n: "\n", r: "\r", t: "\t", "\\": "\\" }[
          escaped as string
        ] as string;
      return vars[name as string] ?? "";
    },
  );
}

/** Whether `url` is under the demo's base URL (same origin, path equal to or below the base path). */
function underBase(url: URL, base: URL): boolean {
  if (url.origin !== base.origin) return false;
  const prefix = base.pathname.replace(/\/+$/, "");
  return url.pathname === prefix || url.pathname.startsWith(`${prefix}/`);
}

export function createCurlCommand(getBackend: () => DemoBackend) {
  return defineCommand("curl", async (args, ctx) => {
    let stdout = "";
    let stderr = "";
    const text = new TextDecoder();
    let options: Options;
    try {
      options = parseArgs(args);
    } catch (error) {
      if (error instanceof UsageError)
        return {
          stdout: "",
          stderr: `curl: ${error.message}\ncurl: try 'curl --help' for more information\n`,
          exitCode: error.exitCode,
        };
      throw error;
    }
    const silent = options.flags.has("silent");
    const showErrors = !silent || options.flags.has("show-error");
    const fail = (message: string, code: number) => {
      if (showErrors) stderr += `curl: (${code}) ${message}\n`;
      return code;
    };
    if (options.urls.length === 0)
      return {
        stdout: "",
        stderr:
          "curl: no URL specified\ncurl: try 'curl --help' for more information\n",
        exitCode: 2,
      };
    const backend = getBackend();
    const base = new URL(backend.baseUrl);
    const resolvePath = (path: string) => ctx.fs.resolvePath(ctx.cwd, path);

    /** `-d` and friends: `@file` and `@-` read from the shell. */
    async function bodyOf(): Promise<Uint8Array | undefined> {
      const parts: Uint8Array[] = [];
      const pieces: { kind: Options["data"][number]["kind"]; value: string }[] =
        [
          ...options.data,
          ...options.json.map((value) => ({ kind: "binary" as const, value })),
        ];
      for (const piece of pieces) {
        let bytes: Uint8Array;
        if (piece.kind !== "raw" && piece.value.startsWith("@")) {
          const name = piece.value.slice(1);
          if (name === "-") bytes = latin1Bytes(ctx.stdin as unknown as string);
          else {
            try {
              bytes = await ctx.fs.readFileBuffer(resolvePath(name));
            } catch {
              throw new UsageError(
                `Failed to open/read local data from file/application`,
                26,
              );
            }
          }
          // `-d` drops line breaks of a file; `--data-binary` keeps it as is.
          if (piece.kind === "data")
            bytes = bytes.filter((byte) => byte !== 10 && byte !== 13);
        } else bytes = utf8.encode(piece.value);
        parts.push(bytes);
      }
      if (!parts.length) return undefined;
      // Several `-d` pieces are joined with `&`, as curl does.
      const joined: Uint8Array[] = [];
      parts.forEach((part, index) => {
        if (index) joined.push(utf8.encode("&"));
        joined.push(part);
      });
      return concat(joined);
    }

    let exitCode = 0;
    for (const rawUrl of options.urls) {
      const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(rawUrl)
        ? rawUrl
        : `http://${rawUrl}`;
      let url: URL;
      try {
        url = new URL(withScheme);
      } catch {
        exitCode = fail(`URL using bad/illegal format or missing URL`, 3);
        continue;
      }
      if (!underBase(url, base)) {
        exitCode = fail(`the demo has no network: ${url.host}`, 6);
        continue;
      }
      let body: Uint8Array | undefined;
      try {
        body = await bodyOf();
      } catch (error) {
        if (error instanceof UsageError) {
          exitCode = fail(error.message, error.exitCode);
          continue;
        }
        throw error;
      }
      const head = options.flags.has("head");
      const method = options.method ?? (head ? "HEAD" : body ? "POST" : "GET");
      const headers = new Headers();
      headers.set("accept", "*/*");
      headers.set("user-agent", options.userAgent ?? "curl/8.7.1");
      if (options.referer) headers.set("referer", options.referer);
      if (options.user)
        headers.set("authorization", `Basic ${btoa(options.user)}`);
      if (body && options.json.length) {
        headers.set("content-type", "application/json");
        headers.set("accept", "application/json");
      } else if (body)
        headers.set("content-type", "application/x-www-form-urlencoded");
      for (const [name, value] of options.headers) headers.set(name, value);
      const request = new Request(url, {
        method,
        headers,
        ...(body && method !== "GET" && method !== "HEAD"
          ? { body: body.slice() }
          : {}),
      });
      if (options.flags.has("verbose")) {
        stderr += `> ${method} ${url.pathname}${url.search} HTTP/1.1\n> Host: ${url.host}\n`;
        for (const [name, value] of headers) stderr += `> ${name}: ${value}\n`;
        if (body) stderr += `> content-length: ${body.length}\n`;
        stderr += ">\n";
      }
      let response: Response;
      try {
        response = await backend.fetch(request);
      } catch (error) {
        exitCode = fail(
          `Recv failure: ${error instanceof Error ? error.message : String(error)}`,
          56,
        );
        continue;
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      const statusLine =
        `HTTP/1.1 ${response.status} ${response.statusText || STATUS_TEXT[response.status] || ""}`.trimEnd();
      const headerLines = [...response.headers].map(
        ([name, value]) => `${name}: ${value}`,
      );
      if (options.flags.has("verbose")) {
        stderr += `< ${statusLine}\n`;
        for (const line of headerLines) stderr += `< ${line}\n`;
        stderr += "<\n";
      }
      const failed =
        response.status >= 400 &&
        (options.flags.has("fail") || options.flags.has("fail-with-body"));
      const showBody = !(failed && options.flags.has("fail")) && !head;
      if (options.flags.has("include") || head)
        stdout += `${statusLine}\r\n${headerLines.join("\r\n")}${headerLines.length ? "\r\n" : ""}\r\n`;
      if (showBody) {
        const target = options.output
          ? options.output
          : options.flags.has("remote-name")
            ? decodeURIComponent(
                url.pathname.split("/").filter(Boolean).pop() ?? "index.html",
              )
            : undefined;
        if (target && target !== "-") {
          if (target !== "/dev/null")
            await ctx.fs.writeFile(resolvePath(target), bytes);
        } else stdout += text.decode(bytes);
      }
      if (failed) {
        exitCode = fail(
          `The requested URL returned error: ${response.status}`,
          22,
        );
      }
      if (options.writeOut !== undefined)
        stdout += expandWriteOut(options.writeOut, {
          http_code: String(response.status).padStart(3, "0"),
          response_code: String(response.status).padStart(3, "0"),
          content_type: response.headers.get("content-type") ?? "",
          size_download: String(bytes.length),
          size_upload: String(body?.length ?? 0),
          url_effective: url.href,
          url: url.href,
          method,
          num_headers: String(headerLines.length),
        });
    }
    return { stdout, stderr, exitCode };
  });
}
