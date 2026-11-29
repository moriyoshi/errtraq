// Test-only Node preload of the notifier process in the GCP alerts proof (`--import`): the
// harness's stand-in for the two services no emulator provides. It answers Secret Manager
// `versions:access` from `ALERTS_PRELOAD_SECRETS` (a JSON map of secret resource name to value) and
// routes the https channel host to a local receiver (`ALERTS_PRELOAD_RECEIVER`, an http origin).
// Everything else (the metadata server, Firestore and Pub/Sub emulators) passes through. The
// bundle under test is the unmodified build output: it keeps its https-only sender policy.
const secrets = JSON.parse(process.env.ALERTS_PRELOAD_SECRETS ?? "{}");
const receiver = process.env.ALERTS_PRELOAD_RECEIVER;
const channelHost = process.env.ALERTS_PRELOAD_CHANNEL_HOST;
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(
    typeof input === "string" || input instanceof URL ? input : input.url,
  );
  if (url.hostname === "secretmanager.googleapis.com") {
    const match = url.pathname.match(
      /^\/v1\/(projects\/[^/]+\/secrets\/[^/]+)\/versions\/latest:access$/,
    );
    const value = match ? secrets[match[1]] : undefined;
    if (value === undefined) return new Response("{}", { status: 404 });
    return Response.json({
      payload: { data: Buffer.from(value).toString("base64") },
    });
  }
  if (receiver && url.hostname === channelHost)
    return realFetch(`${receiver}${url.pathname}`, init);
  return realFetch(input, init);
};
