import { createServer } from "node:http";

/** Translate a Node HTTP request into the Lambda Function URL v2 event shape. */
export async function functionUrlEvent(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const body = Buffer.concat(chunks);
  const raw = request.url ?? "/";
  const question = raw.indexOf("?");
  const rawPath = question < 0 ? raw : raw.slice(0, question);
  const rawQueryString = question < 0 ? "" : raw.slice(question + 1);
  const host = request.headers.host ?? "localhost";
  const queryStringParameters = Object.fromEntries(
    new URLSearchParams(rawQueryString),
  );
  const headers = {};
  for (const [name, value] of Object.entries(request.headers)) {
    if (name !== "cookie" && value !== undefined)
      headers[name] = Array.isArray(value) ? value.join(",") : value;
  }
  return {
    version: "2.0",
    routeKey: "$default",
    rawPath,
    rawQueryString,
    ...(Object.keys(queryStringParameters).length
      ? { queryStringParameters }
      : {}),
    headers,
    ...(request.headers.cookie
      ? { cookies: request.headers.cookie.split(/;\s*/) }
      : {}),
    requestContext: {
      accountId: "000000000000",
      apiId: "local",
      domainName: host,
      domainPrefix: "local",
      http: {
        method: request.method,
        path: rawPath,
        protocol: `HTTP/${request.httpVersion}`,
        sourceIp: request.socket.remoteAddress ?? "127.0.0.1",
        userAgent: request.headers["user-agent"] ?? "",
      },
      requestId: crypto.randomUUID(),
      routeKey: "$default",
      stage: "$default",
      time: "",
      timeEpoch: Date.now(),
    },
    ...(body.length
      ? { body: body.toString("base64"), isBase64Encoded: true }
      : { isBase64Encoded: false }),
  };
}

/** Loopback-only Function URL emulator. */
export function functionUrlServer(handler) {
  return createServer(async (request, response) => {
    try {
      const result = await handler(await functionUrlEvent(request));
      response.statusCode = result.statusCode ?? 200;
      for (const [key, value] of Object.entries(result.headers ?? {}))
        if (value !== undefined) response.setHeader(key, value);
      for (const [key, value] of Object.entries(result.multiValueHeaders ?? {}))
        if (value !== undefined) response.setHeader(key, value);
      if (result.cookies?.length)
        response.setHeader("set-cookie", result.cookies);
      response.end(
        result.isBase64Encoded
          ? Buffer.from(result.body ?? "", "base64")
          : (result.body ?? ""),
      );
    } catch (error) {
      console.error("Function URL request failed", error);
      response.writeHead(500).end();
    }
  });
}
