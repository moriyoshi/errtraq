import type { Transaction, Write } from "@moriyoshi/errtraq-firestore-rest";

/**
 * The UTF-8 JSON request budget of one record commit. Firestore's request limit is 10 MiB; the
 * remaining 1 MiB is reserved for the service's undocumented index accounting (see
 * .agents-docs/LTM/FIRESTORE_TX_SIZE.md), a margin that cannot prove the transaction fits.
 */
export const COMMIT_BUDGET_BYTES = 9 * 1024 * 1024;

/** The document name prefix (`projects/<p>/databases/<d>/documents/`) the client prepends. */
const NAME_PREFIX_RESERVE = 160;
/** The transaction token and the `writes` envelope. */
const REQUEST_RESERVE = 1024;

const utf8 = (text: string) => new TextEncoder().encode(text).length;

/**
 * An upper-ish estimate of one write's share of the commit body: the exact JSON of its fields,
 * mask, transforms and precondition, with a reserve for the name prefix the client adds. It
 * mirrors the wire shape of `FirestoreRestClient.commit`; the client's own budget check on the
 * real body remains the backstop.
 */
export function writeBytes(write: Write): number {
  const precondition =
    write.precondition === undefined
      ? {}
      : { currentDocument: write.precondition };
  const wire =
    write.kind === "delete"
      ? { delete: "", ...precondition }
      : {
          update: { name: "", fields: write.fields },
          ...(write.mask ? { updateMask: { fieldPaths: write.mask } } : {}),
          ...(write.increments?.length
            ? {
                updateTransforms: write.increments.map((i) => ({
                  fieldPath: i.field,
                  increment: { integerValue: String(i.by) },
                })),
              }
            : {}),
          ...precondition,
        };
  // +1 for the separating comma in the `writes` array.
  return (
    utf8(JSON.stringify(wire)) + NAME_PREFIX_RESERVE + utf8(write.path) + 1
  );
}

/** The estimated commit body size of `writes`. */
export const commitBytes = (writes: readonly Write[]): number =>
  writes.reduce((n, write) => n + writeBytes(write), REQUEST_RESERVE);

/**
 * A transaction stand-in for building statistics writes only to measure them: no document
 * exists, which changes counter values but not the shape or size of any write.
 */
export const measuringTransaction = {
  batchGet: async (paths: readonly string[]) => paths.map(() => null),
} as unknown as Transaction;
