import type { ProjectId, ReducedSubjectKey, SubjectField } from "./domain.js";
import { InvalidSubjectValueError } from "./errors.js";
import type { SecretSource, SubjectReducer } from "./ports.js";

/**
 * The normalization version recorded in every key's `version`. A change to any rule below needs a
 * new version, and the old one stays readable for as long as data reduced under it exists.
 */
export const SUBJECT_NORMALIZATION_VERSION = "n1";
const DOMAIN = "errtraq/subject-reducer/v1";
const MAX_VALUE_LENGTH = 1024;
const MAX_EMAIL_DOMAIN_LENGTH = 253;
const PEPPER_ID = /^[A-Za-z0-9_-]{1,32}$/;
const encoder = new TextEncoder();

/** One pepper: its id is part of the key `version`; the secret itself lives in the secret store. */
export interface SubjectPepper {
  id: string;
  /** The `SecretSource` identifier holding the pepper (never the pepper itself). */
  secretId: string;
}

/** Per-project reducer configuration (SUBJECT_INDEX_DESIGN.md "PII reducer"). */
export interface SubjectReducerConfig {
  /** `hmac` indexes the field; `none` or absent leaves it unsupported. */
  fields: Partial<Record<SubjectField, "hmac" | "none">>;
  /** Every pepper whose keys must stay findable (erasure reads all of them). */
  peppers: readonly SubjectPepper[];
  /** The pepper id new data is written under; one of `peppers`. */
  writePepper: string;
}

export interface HmacSubjectReducerOptions {
  secrets: Pick<SecretSource, "read">;
  /** `undefined` means the project has no reducer configured (every field unsupported). */
  config:
    | SubjectReducerConfig
    | undefined
    | ((
        projectId: ProjectId,
      ) =>
        | SubjectReducerConfig
        | undefined
        | Promise<SubjectReducerConfig | undefined>);
}

function invalid(field: SubjectField): never {
  // The message never includes the value.
  throw new InvalidSubjectValueError(`Invalid ${field} value`);
}

function parseIPv4(text: string): Uint8Array | null {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  const bytes = new Uint8Array(4);
  for (const [index, part] of parts.entries()) {
    if (!/^(0|[1-9][0-9]{0,2})$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    bytes[index] = value;
  }
  return bytes;
}

function parseIPv6(text: string): Uint8Array | null {
  if (!/^[0-9A-Fa-f:.]+$/.test(text)) return null;
  let work = text;
  let tail: Uint8Array | null = null;
  if (work.includes(".")) {
    const cut = work.lastIndexOf(":");
    if (cut < 0) return null;
    tail = parseIPv4(work.slice(cut + 1));
    if (!tail) return null;
    // Keep the colon so that "::1.2.3.4" still reads as a compression.
    work = `${work.slice(0, cut + 1)}0:0`;
  }
  const halves = work.split("::");
  if (halves.length > 2) return null;
  const groups = (part: string) => (part === "" ? [] : part.split(":"));
  const head = groups(halves[0] ?? "");
  const rest = halves.length === 2 ? groups(halves[1] ?? "") : [];
  const total = head.length + rest.length;
  if (halves.length === 1 ? total !== 8 : total > 7) return null;
  const all = [
    ...head,
    ...Array<string>(halves.length === 2 ? 8 - total : 0).fill("0"),
    ...rest,
  ];
  if (all.length !== 8 || !all.every((g) => /^[0-9A-Fa-f]{1,4}$/.test(g)))
    return null;
  const bytes = new Uint8Array(16);
  for (const [index, group] of all.entries()) {
    const value = Number.parseInt(group, 16);
    bytes[index * 2] = value >> 8;
    bytes[index * 2 + 1] = value & 0xff;
  }
  if (tail) bytes.set(tail, 12);
  return bytes;
}

const hexOf = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

/**
 * Canonical IP form: `4:` plus the four bytes, or `6:` plus the sixteen bytes, in lowercase hex.
 * An IPv4-mapped IPv6 address (`::ffff:a.b.c.d`) reduces to the IPv4 form, so one client matches
 * whichever notation the SDK or proxy reported. Zone ids, brackets, ports, CIDR suffixes and
 * non-canonical IPv4 notations (leading zeros, short forms) are rejected.
 */
function normalizeIp(text: string): string | null {
  const v4 = parseIPv4(text);
  if (v4) return `4:${hexOf(v4)}`;
  const v6 = parseIPv6(text);
  if (!v6) return null;
  const mapped =
    v6.subarray(0, 10).every((byte) => byte === 0) &&
    v6[10] === 0xff &&
    v6[11] === 0xff;
  return mapped ? `4:${hexOf(v6.subarray(12))}` : `6:${hexOf(v6)}`;
}

function hasSpaceOrControl(text: string): boolean {
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= 0x20 || code === 0x7f || /\s/u.test(character)) return true;
  }
  return false;
}

function normalizeEmail(text: string): string | null {
  const at = text.lastIndexOf("@");
  if (at < 1 || at === text.length - 1) return null;
  const local = text.slice(0, at);
  const domain = text.slice(at + 1);
  if (hasSpaceOrControl(local)) return null;
  if (
    domain.length > MAX_EMAIL_DOMAIN_LENGTH ||
    hasSpaceOrControl(domain) ||
    /[/?#\\@:[\]%]/.test(domain)
  )
    return null;
  let ascii: string;
  try {
    // WHATWG host parsing is the IDNA step: it lowercases and punycodes the domain and rejects
    // what UTS 46 forbids. The local part is deliberately left alone (case-sensitive by default).
    ascii = new URL(`http://${domain}`).hostname;
  } catch {
    return null;
  }
  if (!ascii || ascii.length > MAX_EMAIL_DOMAIN_LENGTH) return null;
  return `${local}@${ascii}`;
}

/**
 * Normalization version `n1`: trim, then Unicode NFC. userId and username keep their case.
 * email: the domain goes through IDNA (lowercase, punycode) and the local part keeps its case.
 * ipAddress: canonical bytes (see `normalizeIp`). Empty values and invalid forms are rejected
 * with `InvalidSubjectValueError`; absence is the caller's concern (it does not call the reducer).
 */
/**
 * Whether a stored subject column (a `raw` field as the event carried it) is the normalized value
 * an erasure names. Anything that does not normalize (absent, empty, invalid) never matches.
 */
export function rawSubjectMatches(
  field: SubjectField,
  stored: unknown,
  normalized: string,
): boolean {
  if (typeof stored !== "string") return false;
  try {
    return normalizeSubjectValue(field, stored) === normalized;
  } catch {
    return false;
  }
}

export function normalizeSubjectValue(
  field: SubjectField,
  value: string,
): string {
  if (typeof value !== "string") return invalid(field);
  const text = value.trim().normalize("NFC");
  if (!text || text.length > MAX_VALUE_LENGTH) return invalid(field);
  if (field === "userId" || field === "username") return text;
  const result = field === "email" ? normalizeEmail(text) : normalizeIp(text);
  return result ?? invalid(field);
}

function frame(parts: readonly string[]): Uint8Array<ArrayBuffer> {
  const encoded = parts.map((part) => encoder.encode(part));
  const out = new Uint8Array(
    new ArrayBuffer(
      encoded.reduce((total, part) => total + 4 + part.length, 0),
    ),
  );
  const view = new DataView(out.buffer);
  let offset = 0;
  for (const part of encoded) {
    view.setUint32(offset, part.length);
    out.set(part, offset + 4);
    offset += 4 + part.length;
  }
  return out;
}

/**
 * HMAC-SHA-256 reducer: the digest is `HMAC(pepper, frame(domain, project, field, version,
 * normalized))`, so the same value under another project, field, normalization version or pepper
 * gives an unrelated digest. A digest is not encryption: while the pepper is secret it prevents
 * offline guessing, and index entries holding it remain personal data to erase. Rotation adds a
 * pepper and moves `writePepper`; every listed pepper stays in `readKeys`. A destroyed pepper
 * cannot be recomputed from a digest, so removing it from the config makes its keys unmatchable.
 */
export class HmacSubjectReducer implements SubjectReducer {
  private readonly keys = new Map<string, Promise<CryptoKey>>();
  constructor(private readonly options: HmacSubjectReducerOptions) {}

  private async configOf(projectId: ProjectId) {
    const { config } = this.options;
    const resolved =
      typeof config === "function" ? await config(projectId) : config;
    if (resolved) validateConfig(resolved);
    return resolved;
  }

  private key(pepper: SubjectPepper): Promise<CryptoKey> {
    let key = this.keys.get(pepper.secretId);
    if (!key) {
      key = this.options.secrets
        .read(pepper.secretId)
        .then((secret) =>
          crypto.subtle.importKey(
            "raw",
            encoder.encode(secret),
            { name: "HMAC", hash: "SHA-256" },
            false,
            ["sign"],
          ),
        );
      this.keys.set(pepper.secretId, key);
      // A failed read must not be cached.
      key.catch(() => this.keys.delete(pepper.secretId));
    }
    return key;
  }

  private async digest(
    projectId: ProjectId,
    field: SubjectField,
    normalized: string,
    pepper: SubjectPepper,
  ): Promise<ReducedSubjectKey> {
    const version = `${SUBJECT_NORMALIZATION_VERSION}.${pepper.id}`;
    const signature = await crypto.subtle.sign(
      "HMAC",
      await this.key(pepper),
      frame([DOMAIN, projectId, field, version, normalized]),
    );
    return { field, version, digest: hexOf(new Uint8Array(signature)) };
  }

  async supports(projectId: ProjectId, field: SubjectField) {
    return (await this.configOf(projectId))?.fields[field] === "hmac";
  }

  async writeVersion(projectId: ProjectId, field: SubjectField) {
    const config = await this.configOf(projectId);
    if (config?.fields[field] !== "hmac") return null;
    return `${SUBJECT_NORMALIZATION_VERSION}.${config.writePepper}`;
  }

  /**
   * Every version label a digest of this field may carry (one per configured pepper); empty when
   * the field is not indexed. A reduced stored digest does not record its pepper, so duplicate
   * repair indexes it under all of them.
   */
  async readVersions(
    projectId: ProjectId,
    field: SubjectField,
  ): Promise<readonly string[]> {
    const config = await this.configOf(projectId);
    if (config?.fields[field] !== "hmac") return [];
    return config.peppers.map(
      (pepper) => `${SUBJECT_NORMALIZATION_VERSION}.${pepper.id}`,
    );
  }

  async readKeys(projectId: ProjectId, field: SubjectField, value: string) {
    const config = await this.configOf(projectId);
    if (config?.fields[field] !== "hmac") return [];
    const normalized = normalizeSubjectValue(field, value);
    return Promise.all(
      config.peppers.map((pepper) =>
        this.digest(projectId, field, normalized, pepper),
      ),
    );
  }

  async writeKey(projectId: ProjectId, field: SubjectField, value: string) {
    const config = await this.configOf(projectId);
    if (config?.fields[field] !== "hmac") return null;
    const pepper = config.peppers.find((p) => p.id === config.writePepper);
    if (!pepper) throw new Error("The write pepper is not configured");
    return this.digest(
      projectId,
      field,
      normalizeSubjectValue(field, value),
      pepper,
    );
  }
}

function validateConfig(config: SubjectReducerConfig) {
  const ids = new Set<string>();
  for (const pepper of config.peppers) {
    if (!PEPPER_ID.test(pepper.id) || !pepper.secretId)
      throw new Error("Invalid subject pepper configuration");
    if (ids.has(pepper.id)) throw new Error("Duplicate subject pepper id");
    ids.add(pepper.id);
  }
  const indexed = Object.values(config.fields).some((mode) => mode === "hmac");
  if (indexed && !ids.has(config.writePepper))
    throw new Error("The write pepper is not configured");
}
