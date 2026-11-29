import {
  encodeValue,
  type FirestoreClient,
  NAME_FIELD,
  type Query,
  type Write,
} from "@moriyoshi/errtraq-firestore-rest";
import { commitChunked, field, remove, segment } from "./base.js";
import { markerPath } from "./projects.js";

const PAGE = 200;

export interface LegacyTokenPurge {
  /** Token ids found (ids only; hashes and secrets are never read). */
  tokenIds: string[];
  /** Tokens whose documents were deleted (0 unless `execute`). */
  deleted: number;
}

/**
 * List (and, with `execute`, delete) the inert pre-AUTH-a `tokens/*` documents of one
 * organization and their `markers/token-id|<id>` markers. A single-field equality query on
 * `orgId`, paged by document name; idempotent. Deletes go in bounded commits.
 */
export async function purgeLegacyTokens(
  client: FirestoreClient,
  orgId: string,
  options: { execute: boolean },
): Promise<LegacyTokenPurge> {
  const result: LegacyTokenPurge = { tokenIds: [], deleted: 0 };
  let after: string | undefined;
  for (;;) {
    const query: Query = {
      parent: "",
      collection: "tokens",
      where: [{ field: "orgId", op: "EQUAL", value: encodeValue(orgId) }],
      orderBy: [{ field: NAME_FIELD, direction: "ASC" }],
      ...(after ? { startAfter: [{ docPath: after }] } : {}),
      limit: PAGE,
    };
    const docs = await client.runQuery(query);
    const writes: Write[] = [];
    for (const doc of docs) {
      const id = field(doc, "id");
      result.tokenIds.push(typeof id === "string" ? id : doc.path);
      writes.push(remove(doc.path));
      if (typeof id === "string")
        writes.push(remove(markerPath("token-id", segment(id))));
    }
    if (options.execute && writes.length) {
      await commitChunked(client, writes);
      result.deleted += docs.length;
    }
    const last = docs.at(-1);
    if (docs.length < PAGE || !last) break;
    after = last.path;
  }
  return result;
}
