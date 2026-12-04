export class UnsupportedQueryError extends Error {
  override name = "UnsupportedQueryError";
}
export class VersionConflictError extends Error {
  override name = "VersionConflictError";
}

/** A fenced operation was refused because the caller's archive lease is no longer current. */
export class SubjectLeaseLostError extends Error {
  override name = "SubjectLeaseLostError";
}

export class NotFoundError extends Error {
  override name = "NotFoundError";
}

export class InvalidCursorError extends Error {
  override name = "InvalidCursorError";
}

/** A distinct record already owns a unique natural key. */
export class ConflictError extends Error {
  override name = "ConflictError";
}

/** The group cannot fit one atomic store request; no writes were attempted. */
export class RecordGroupTooLarge extends Error {
  override name = "RecordGroupTooLarge";
  /**
   * `fitCount` is an optional hint: the store measured the group and found that its first
   * `fitCount` inputs (1 <= fitCount < groupLength) fit one request, so a caller can split there
   * rather than blindly in half. Without it the caller halves.
   */
  constructor(
    readonly groupLength: number,
    readonly fitCount?: number,
  ) {
    super(
      `Record group of ${groupLength} exceeds the store transaction budget`,
    );
  }
}

/** Blob backend failures carry the provider's error code where one is available. */
export class BlobError extends Error {
  override name = "BlobError";
  constructor(
    message: string,
    readonly providerCode?: string,
  ) {
    super(message);
  }
}

/** Stored blob bytes or metadata are corrupt. */
export class BlobCorruptError extends BlobError {
  override name = "BlobCorruptError";
}

/** KV counter contains a non-decimal or unsafe integer. */
export class InvalidCounterError extends Error {
  override name = "InvalidCounterError";
}

/** Database schema is newer than this implementation understands. */
export class UnsupportedSchemaVersionError extends Error {
  override name = "UnsupportedSchemaVersionError";
}

export class BlobAccessDeniedError extends BlobError {
  override name = "BlobAccessDeniedError";
}
export class BlobThrottledError extends BlobError {
  override name = "BlobThrottledError";
}
export class BlobPreconditionError extends BlobError {
  override name = "BlobPreconditionError";
}
export class BlobInvalidKeyError extends BlobError {
  override name = "BlobInvalidKeyError";
}
export class BlobUnavailableError extends BlobError {
  override name = "BlobUnavailableError";
}
export class BlobBucketNotFoundError extends BlobError {
  override name = "BlobBucketNotFoundError";
}

/** DynamoDB or other remote KV backend failure, excluding invalid counter contents. */
export class KVError extends Error {
  override name = "KVError";
  constructor(
    message: string,
    readonly providerCode?: string,
    readonly ambiguous = false,
  ) {
    super(message);
  }
}
export class KVUnavailableError extends KVError {
  override name = "KVUnavailableError";
}
export class KVThrottledError extends KVError {
  override name = "KVThrottledError";
}
export class KVAccessDeniedError extends KVError {
  override name = "KVAccessDeniedError";
}
export class KVInvalidKeyError extends KVError {
  override name = "KVInvalidKeyError";
}

/** A port identifier or indexed text value violates the shared store limits (see identifier-limits). */
export class InvalidIdentifierError extends Error {
  override name = "InvalidIdentifierError";
}

/** A subject value cannot be normalized for its field. Never carries the value. */
export class InvalidSubjectValueError extends Error {
  override name = "InvalidSubjectValueError";
}
