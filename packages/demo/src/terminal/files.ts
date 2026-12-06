import type { InitialFiles } from "just-bash";
import type { DemoBackend } from "../backend";

export const HOME = "/home/user";

/** What `errtraq validate --stack ~/stack.ts` reports for the demo stack (the CLI's format). */
export const DEMO_VALIDATION = `Valid stack: demo
Selection platform: browser
Selection store: store-memory
Selection queue: queue-memory
Selection blob: blob-memory
Selection kv: kv-memory
Function shared: ingest, api, consumer, cron
  Bindings: none
  Capabilities: store.key-read.primary, store.read.primary, store.write.primary, store.metadata-delete.primary, blob.write.primary, blob.delete.primary, blob.read.primary, blob.list.primary, kv.read.primary, kv.write.primary, queue.produce.memory, queue.consume.memory
Topics ingest: memory -> shared`;

export const DEMO_STACK_SOURCE = `// The stack this demo runs, written as a stack file. Errtraq is wired from one description like
// this: the same file picks the adapters at runtime and generates the Terraform that provisions
// them. In this demo every adapter keeps its data in the page's memory, so nothing is provisioned
// and reloading the page starts over. (The demo builds the same wiring in code; this file is
// here to read, and for \`errtraq validate\` and \`errtraq token mint\` to point at.)
import { memoryBlob } from "@moriyoshi/errtraq-blob-memory/stack";
import { defineStack } from "@moriyoshi/errtraq-core";
import { memoryKv } from "@moriyoshi/errtraq-kv-memory/stack";
import { browser } from "@moriyoshi/errtraq-platform-browser/stack";
import { memoryQueue } from "@moriyoshi/errtraq-queue-memory/stack";
import { memoryStore } from "@moriyoshi/errtraq-store-memory/stack";

export default defineStack({
  name: "demo",
  providers: {},
  platform: browser({
    // The issuer that signs the demo's API tokens: \`errtraq token mint\` uses its key.
    issuers: [{ preset: "errtraq", issuer: "errtraq:demo" }],
    roles: ["ingest", "api", "consumer", "cron"],
  }),
  store: memoryStore(),
  queue: memoryQueue(),
  blob: memoryBlob(),
  kv: memoryKv(),
  // Tighter than the defaults on purpose: \`errtraq project rate-limits\` can lower them per project.
  rateRejection: {
    issueRateLimit: { events: 1000, windowSec: 60 },
    newIssueCap: { issues: 100, windowSec: 60 },
  },
});
`;

export function readme(backend: DemoBackend): string {
  return `Welcome to the Errtraq demo
===========================

Everything here runs in this browser tab: the Errtraq API and ingest, the issue store, the
Errtraq UI on the left, the sample shop, and this shell. Nothing leaves the page and reload
starts a fresh demo ("Reset demo" does the same without reloading).

Four steps
----------
1. Mint an API token with the demo issuer's key:

     errtraq token mint --key ~/.errtraq/keys/errtraq-private.jwk --stack ~/stack.ts --org default

2. List the issues over the API with curl:

     curl -s -H "authorization: Bearer $ERRTRAQ_TOKEN" $ERRTRAQ_URL/api/0/projects/default/default/issues/ | head -c 400

3. Post an event to the ingest endpoint (a Sentry envelope; pick a new event_id each time).
   The public key is the user part of the DSN:

     KEY=$(echo $ERRTRAQ_DSN | sed 's#.*//\\(.*\\)@.*#\\1#')
     printf '{"event_id":"fc6d8c0c43fc4630ad850ee518f1b9d0"}\\n{"type":"event"}\\n{"message":"hello from the terminal","level":"info"}\\n' | curl -s -X POST "$ERRTRAQ_URL/api/1/envelope/?sentry_key=$KEY" --data-binary @-

   (or press a button in the sample app on the right: it sends real events through the
   Sentry SDK)

4. Watch it show up in the Errtraq UI on the left. The UI is signed in with the same token.

Environment
-----------
  ERRTRAQ_URL    ${backend.baseUrl}
  ERRTRAQ_DSN    the project's DSN (what the Sentry SDK is given)
  ERRTRAQ_TOKEN  an API token for the organization "default"

Files
-----
  ~/.errtraq/keys/errtraq-private.jwk      the demo issuer's private key (keep it secret)
  ~/.errtraq/keys/errtraq-public.jwks.json the matching public key set
  ~/stack.ts                               the demo stack, readable as a stack file

Commands: errtraq (keys, token, validate, project rate-limits, bootstrap), curl (only the
demo's own URL), and the usual coreutils, grep, sed, awk, jq... Type help for the list.
`;
}

export const HELP = `Errtraq demo shell (a bash running in your browser tab; there is no network)

Demo commands
  errtraq keys generate --out <dir>       a new ES256 key pair
  errtraq keys public --key <file>        the public key set of a private key
  errtraq token mint --key <file> --stack <file> --org <slug> [--scope <s>]... [--ttl 1h]
  errtraq token secret generate           a client secret and its hash
  errtraq validate --stack ~/stack.ts     validate the demo stack
  errtraq project rate-limits --stack ~/stack.ts --org default --project default [--issue-events N]
  errtraq bootstrap                       print the demo project's DSN
  curl [options] <url>                    talks to $ERRTRAQ_URL only
  clear                                   clear the screen (Ctrl+L)

Take the tour (cat ~/README for the details)
  1. errtraq token mint --key ~/.errtraq/keys/errtraq-private.jwk --stack ~/stack.ts --org default
  2. curl -s -H "authorization: Bearer $ERRTRAQ_TOKEN" $ERRTRAQ_URL/api/0/projects/default/default/issues/
  3. post an envelope with curl (see ~/README) or use the buttons in the sample app
  4. watch the issue arrive in the Errtraq UI on the left

Ctrl+C cancels the line, Up/Down browse the history.`;

export function banner(): string {
  return `Errtraq demo shell. Type \`help\` for the commands and a tour.
Everything is in memory; "Reset demo" starts over.`;
}

/** The demo's virtual file system: the home directory, the keys and the stack. */
export function demoFiles(backend: DemoBackend): InitialFiles {
  return {
    [`${HOME}/README`]: readme(backend),
    [`${HOME}/stack.ts`]: { content: DEMO_STACK_SOURCE, mode: 0o444 },
    [`${HOME}/.errtraq/keys/errtraq-private.jwk`]: {
      content: `${JSON.stringify(backend.privateJwk)}\n`,
      mode: 0o600,
    },
    [`${HOME}/.errtraq/keys/errtraq-public.jwks.json`]: {
      content: `${JSON.stringify(backend.publicJwks, null, 2)}\n`,
      mode: 0o644,
    },
  };
}
