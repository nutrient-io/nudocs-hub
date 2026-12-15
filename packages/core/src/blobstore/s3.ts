import {
  DeleteObjectCommand,
  GetObjectCommand,
  type GetObjectCommandOutput,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import {
  type BlobAddress,
  BlobIntegrityError,
  BlobNotFoundError,
  type BlobRef,
  type BlobStore,
  blobKey,
  type StoredBlob,
  sha256Hex,
  verifyBlob,
} from "./types.js";

/**
 * The environment variables `s3BlobStoreFromEnv` reads, and the only ones: the names Fly
 * stages for a Tigris bucket. Nothing else (profiles, shared files, instance metadata) is
 * consulted.
 */
export const S3_ENV_VARS = [
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_ENDPOINT_URL_S3",
  "AWS_REGION",
  "BUCKET_NAME",
] as const;

export interface S3BlobStoreOptions {
  bucket: string;
  region: string;
  /** e.g. `https://fly.storage.tigris.dev`. */
  endpoint: string;
  credentials: { accessKeyId: string; secretAccessKey: string };
  /** Path-style addressing (`<endpoint>/<bucket>/<key>`). Off by default; local test stores need it. */
  forcePathStyle?: boolean;
  /** TCP connect timeout per attempt. Default 5 000 ms. */
  connectTimeoutMs?: number;
  /** Time to response headers per attempt for metadata calls (HEAD, DELETE). Default 15 000 ms. */
  metadataTimeoutMs?: number;
  /** Time to response headers per attempt for PUT and GET (a PUT sends its whole body first). Default 120 000 ms. */
  dataTimeoutMs?: number;
  /** A socket idle for this long is closed, including while a GET body is being read. Default 30 000 ms. */
  idleTimeoutMs?: number;
  /** Attempts per call, including the first (SDK "standard" retry mode). Default 3. */
  maxAttempts?: number;
}

/**
 * A storage call that failed for a reason other than "the object does not exist": refused
 * credentials, a missing bucket, a network failure, a timeout, a 5xx. Never treated as missing.
 * The message never contains the access key id or the secret.
 */
export class BlobStoreError extends Error {
  constructor(
    readonly operation: string,
    readonly key: string | null,
    readonly code: string,
    readonly status: number | null,
    message: string,
  ) {
    super(message);
    this.name = "BlobStoreError";
  }
}

const DEFAULTS = {
  connectTimeoutMs: 5_000,
  metadataTimeoutMs: 15_000,
  dataTimeoutMs: 120_000,
  idleTimeoutMs: 30_000,
  maxAttempts: 3,
};

/**
 * The SDK's longest wait between two attempts in "standard" retry mode (MAXIMUM_RETRY_DELAY in
 * @smithy/core's retry module, 20 s; read in node_modules on 2026-11-26).
 */
export const S3_MAX_RETRY_DELAY_MS = 20_000;

/**
 * The longest one `put` can take before the driver gives up, with the given timeouts (default:
 * the driver's own): a HEAD, then a PUT, each up to `maxAttempts` attempts of connect plus time
 * to response headers, with the longest retry wait between attempts. Derived from the options,
 * not measured. With the defaults: 100 s + 415 s = 515 s, about 8.6 minutes.
 * `put` enforces it as a wall-clock limit (an abort signal), so a response body that keeps
 * trickling after its headers cannot stretch a put past it.
 * services/uploads.ts ties its upload deadline to this (a test fails if the numbers drift).
 */
export function s3WorstCasePutMs(
  o: Pick<
    Required<S3BlobStoreOptions>,
    "connectTimeoutMs" | "metadataTimeoutMs" | "dataTimeoutMs" | "maxAttempts"
  > = DEFAULTS,
): number {
  const call = (timeoutMs: number) =>
    o.maxAttempts * (o.connectTimeoutMs + timeoutMs) + (o.maxAttempts - 1) * S3_MAX_RETRY_DELAY_MS;
  return call(o.metadataTimeoutMs) + call(o.dataTimeoutMs);
}

interface Head {
  size: number;
  contentType: string | undefined;
  etag: string | undefined;
  lastModified: Date | undefined;
}

/**
 * S3-compatible driver (Tigris on Fly; any S3 API). Object key = `blobKey(address)`, the same
 * layout as the filesystem driver; the media type is stored as the object's Content-Type.
 *
 * Semantics match `FsBlobStore`:
 * - `put` is content-addressed: when an object with the right size already exists under the
 *   key it is not uploaded again (one HEAD); otherwise one PutObject (no multipart: uploads are
 *   capped at MAX_UPLOAD_BYTES).
 * - `get` buffers the object and verifies digest and size with `verifyBlob`.
 * - Only an HTTP 404 for the object means "missing". Every other failure, including 403 and
 *   timeouts, throws `BlobStoreError`, so the purge logic can never conclude bytes are gone
 *   because the store could not be asked.
 *
 * Credentials are passed to the SDK explicitly, so its ambient credential chain (environment,
 * profiles, shared files, instance metadata) is never consulted.
 */
export class S3BlobStore implements BlobStore {
  /** Exposed for tests (middleware to count requests) and diagnostics. */
  readonly client: S3Client;
  readonly bucket: string;
  readonly endpointHost: string;
  readonly #secrets: string[];
  readonly #metadataTimeoutMs: number;
  readonly #dataTimeoutMs: number;
  readonly #putBudgetMs: number;

  constructor(options: S3BlobStoreOptions) {
    const missing = [
      ["bucket", options.bucket],
      ["region", options.region],
      ["endpoint", options.endpoint],
      ["credentials.accessKeyId", options.credentials?.accessKeyId],
      ["credentials.secretAccessKey", options.credentials?.secretAccessKey],
    ]
      .filter(([, v]) => typeof v !== "string" || v.trim() === "")
      .map(([name]) => name);
    if (missing.length > 0) throw new TypeError(`S3BlobStore: missing ${missing.join(", ")}`);
    let endpoint: URL;
    try {
      endpoint = new URL(options.endpoint);
    } catch {
      throw new TypeError("S3BlobStore: endpoint is not a URL");
    }
    const o = { ...DEFAULTS, ...definedOnly(options) };
    this.bucket = options.bucket;
    this.endpointHost = endpoint.host;
    this.#secrets = [options.credentials.accessKeyId, options.credentials.secretAccessKey].filter(
      (s) => s.length >= 4,
    );
    this.#metadataTimeoutMs = o.metadataTimeoutMs;
    this.#dataTimeoutMs = o.dataTimeoutMs;
    this.#putBudgetMs = s3WorstCasePutMs(o);
    this.client = new S3Client({
      region: options.region,
      endpoint: options.endpoint,
      forcePathStyle: options.forcePathStyle ?? false,
      credentials: {
        accessKeyId: options.credentials.accessKeyId,
        secretAccessKey: options.credentials.secretAccessKey,
      },
      // Recent SDKs add CRC32 request checksums and validate response checksums by default.
      // Tigris's docs do not say it accepts them, and some S3-compatible stores reject them;
      // integrity is enforced by our own sha256 check on every read instead.
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
      maxAttempts: o.maxAttempts,
      retryMode: "standard",
      requestHandler: {
        connectionTimeout: o.connectTimeoutMs,
        requestTimeout: o.metadataTimeoutMs,
        throwOnRequestTimeout: true,
        socketTimeout: o.idleTimeoutMs,
      },
    });
  }

  async put(namespace: string, bytes: Uint8Array, mediaType: string): Promise<StoredBlob> {
    const sha256 = sha256Hex(bytes);
    const key = blobKey({ namespace, sha256 });
    const ref = { namespace, sha256, size: bytes.byteLength, key };
    // The SDK's requestTimeout stops at response headers, and a body that keeps trickling never
    // trips the idle timeout; this signal holds the whole put (HEAD, PUT, retries, response
    // bodies) to s3WorstCasePutMs, which the upload deadline in services/uploads.ts relies on.
    const signal = AbortSignal.timeout(this.#putBudgetMs);
    const existing = await this.#head(key, signal);
    // Same key means same digest; a wrong size can only be a damaged object, which is replaced.
    if (existing && existing.size === bytes.byteLength) return ref;
    await this.#send(
      "PutObject",
      key,
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: bytes,
        ContentLength: bytes.byteLength,
        ContentType: mediaType,
      }),
      this.#dataTimeoutMs,
      signal,
    );
    return ref;
  }

  async get(ref: BlobRef): Promise<Uint8Array> {
    const key = blobKey(ref);
    let out: GetObjectCommandOutput;
    try {
      out = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }), {
        requestTimeout: this.#dataTimeoutMs,
      });
    } catch (err) {
      if (isObjectMissing(err)) throw new BlobNotFoundError(key);
      throw this.#error("GetObject", key, err);
    }
    // Refuse a mismatched object before buffering it (it could be any size).
    if (typeof out.ContentLength === "number" && out.ContentLength !== ref.size) {
      (out.Body as { destroy?: () => void } | undefined)?.destroy?.();
      throw new BlobIntegrityError(key, `size ${out.ContentLength} != expected ${ref.size}`);
    }
    let bytes: Uint8Array;
    try {
      bytes = out.Body ? await out.Body.transformToByteArray() : new Uint8Array(0);
    } catch (err) {
      throw this.#error("GetObject", key, err);
    }
    return verifyBlob(ref, bytes);
  }

  async has(address: BlobAddress): Promise<boolean> {
    const key = blobKey(address);
    if (await this.#head(key)) return true;
    // A HEAD 404 cannot say whether the object or the bucket is missing; a missing bucket is an error.
    await this.verifyBucket();
    return false;
  }

  async delete(address: BlobAddress): Promise<boolean> {
    const key = blobKey(address);
    const existed = (await this.#head(key)) !== null;
    // Always sent: S3 answers 204 for a missing key, but an error for a missing bucket or bad credentials.
    await this.#send("DeleteObject", key, new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
    return existed;
  }

  /** One HeadBucket: throws BlobStoreError unless the bucket exists and the credentials are accepted. */
  async verifyBucket(): Promise<void> {
    await this.#send("HeadBucket", null, new HeadBucketCommand({ Bucket: this.bucket }));
  }

  /** The object's metadata, or null when it does not exist (test and diagnostics helper). */
  async head(address: BlobAddress): Promise<Head | null> {
    return this.#head(blobKey(address));
  }

  async #head(key: string, abortSignal?: AbortSignal): Promise<Head | null> {
    try {
      const out = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }), {
        requestTimeout: this.#metadataTimeoutMs,
        abortSignal,
      });
      return {
        size: out.ContentLength ?? 0,
        contentType: out.ContentType,
        etag: out.ETag,
        lastModified: out.LastModified,
      };
    } catch (err) {
      if (isObjectMissing(err)) return null;
      throw this.#error("HeadObject", key, err);
    }
  }

  async #send(
    operation: string,
    key: string | null,
    // biome-ignore lint/suspicious/noExplicitAny: any S3 command
    command: any,
    timeoutMs?: number,
    abortSignal?: AbortSignal,
  ): Promise<void> {
    try {
      await this.client.send(command, { requestTimeout: timeoutMs ?? this.#metadataTimeoutMs, abortSignal });
    } catch (err) {
      throw this.#error(operation, key, err);
    }
  }

  #error(operation: string, key: string | null, err: unknown): BlobStoreError {
    const e = (err ?? {}) as {
      name?: unknown;
      code?: unknown;
      message?: unknown;
      $metadata?: { httpStatusCode?: number; requestId?: string };
    };
    const status = typeof e.$metadata?.httpStatusCode === "number" ? e.$metadata.httpStatusCode : null;
    const code =
      typeof e.code === "string" && e.code ? e.code : typeof e.name === "string" && e.name ? e.name : "Error";
    const detail = this.#redact(typeof e.message === "string" ? e.message : String(err)).slice(0, 300);
    const where = key ? `${operation} ${key}` : `${operation} bucket ${this.bucket}`;
    const requestId = e.$metadata?.requestId ? `, request id ${e.$metadata.requestId}` : "";
    return new BlobStoreError(
      operation,
      key,
      code,
      status,
      `object storage ${where} failed: ${code}${status ? ` (HTTP ${status}${requestId})` : ""}: ${detail}`,
    );
  }

  #redact(text: string): string {
    let out = text;
    for (const s of this.#secrets) out = out.split(s).join("[redacted]");
    return out;
  }
}

/** Only an HTTP 404 that is not "no such bucket" means the object does not exist. */
function isObjectMissing(err: unknown): boolean {
  const e = err as { name?: unknown; code?: unknown; $metadata?: { httpStatusCode?: number } } | null;
  if (e?.$metadata?.httpStatusCode !== 404) return false;
  return e.name !== "NoSuchBucket" && e.code !== "NoSuchBucket";
}

function definedOnly<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/** Thrown by `s3BlobStoreFromEnv`; lists every missing or malformed variable by name, never a value. */
export class S3ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`object storage configuration: ${problems.join("; ")}`);
    this.name = "S3ConfigError";
  }
}

/**
 * Builds an `S3BlobStore` from exactly the five variables in `S3_ENV_VARS`. Every missing name
 * is listed in one error; no value is ever included. Path-style addressing and timeouts are
 * not read from the environment.
 */
export function s3BlobStoreFromEnv(env: Record<string, string | undefined>): S3BlobStore {
  const value = (name: (typeof S3_ENV_VARS)[number]) => {
    const v = env[name];
    return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
  };
  const missing = S3_ENV_VARS.filter((n) => value(n) === undefined);
  const problems: string[] = [];
  if (missing.length > 0) problems.push(`missing ${missing.join(", ")}`);
  const endpoint = value("AWS_ENDPOINT_URL_S3");
  if (endpoint !== undefined) {
    try {
      const u = new URL(endpoint);
      if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error();
    } catch {
      problems.push("AWS_ENDPOINT_URL_S3 must be an http(s) URL");
    }
  }
  if (problems.length > 0) throw new S3ConfigError(problems);
  return new S3BlobStore({
    bucket: value("BUCKET_NAME") as string,
    region: value("AWS_REGION") as string,
    endpoint: endpoint as string,
    credentials: {
      accessKeyId: value("AWS_ACCESS_KEY_ID") as string,
      secretAccessKey: value("AWS_SECRET_ACCESS_KEY") as string,
    },
  });
}
