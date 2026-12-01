// Temporary capture target for the ALB-b run (section 3 of .agents-docs/ALB_B_RUN_PLAN.md). It redacts the
// event it receives before anything is logged or returned: the raw event, the session assertion and the
// cookies never reach CloudWatch Logs or the response. It logs only the class of a failure. Plain Node, no
// dependencies. `/__capture/size?bytes=N` answers N bytes for the size matrix of check 5.8.
import { redactEvent } from "./redact.mjs";

const MAX_SIZE_BYTES = 3_000_000;

/** A response in the shape the target group asks for (multi-value headers when the event used them). */
function respond(event, statusCode, contentType, body) {
  const base = {
    statusCode,
    statusDescription: `${statusCode} ${statusCode === 200 ? "OK" : "Error"}`,
    isBase64Encoded: false,
    body,
  };
  return event?.multiValueHeaders != null
    ? { ...base, multiValueHeaders: { "content-type": [contentType] } }
    : { ...base, headers: { "content-type": contentType } };
}

export async function handler(event) {
  try {
    const path = typeof event?.path === "string" ? event.path : "";
    if (path === "/__capture/size") {
      const raw =
        event.queryStringParameters?.bytes ??
        event.multiValueQueryStringParameters?.bytes?.[0];
      const bytes = Number(raw);
      if (!/^\d{1,8}$/.test(String(raw ?? "")) || bytes > MAX_SIZE_BYTES)
        return respond(
          event,
          400,
          "application/json",
          '{"error":"bytes_out_of_range"}',
        );
      return respond(event, 200, "text/plain", "a".repeat(bytes));
    }
    if (!path.startsWith("/__capture/"))
      return respond(event, 404, "application/json", '{"error":"not_found"}');
    const result = redactEvent(event, {
      expectedSigner: process.env.EXPECTED_SIGNER ?? "",
      now: Date.now() / 1000,
    });
    return respond(
      event,
      200,
      "application/json",
      JSON.stringify(result, null, 2),
    );
  } catch (error) {
    // Class only: the message of a failure may quote the event.
    console.error(
      JSON.stringify({
        message: "capture failed",
        class: error?.constructor?.name ?? "Error",
      }),
    );
    return respond(
      event,
      500,
      "application/json",
      '{"error":"redaction_failed"}',
    );
  }
}
