// Nutrient Platform Document Storage 2.0 BlobStore adapter seam.
//
// Implements the content-addressed `BlobStore` contract (`put`, `get`, `has`, `delete`) over the
// Storage 2.0 HTTP API (`/v2/namespaces/{namespace}/blobs/{sha256}`), preserving:
// - Per-organisation namespace isolation (no cross-tenant dedupe oracle).
// - End-to-end SHA-256 + byte-length verification (`verifyBlob`) on every read.
// - Secret redaction: `STORAGE2_API_KEY` never appears in errors, logs, or Config.
// - Bounded request timeout and idempotent put/delete semantics.

import {
  assertNamespace,
  assertSha256,
  type BlobAddress,
  BlobNotFoundError,
  type BlobRef,
  type BlobStore,
  blobKey,
  type StoredBlob,
  sha256Hex,
  storageNamespace,
  verifyBlob,
} from "./types.js";

export const STORAGE2_ENV_VARS = ["STORAGE2_ENDPOINT", "STORAGE2_API_KEY", "STORAGE2_TENANT_ID"] as const;
export const STORAGE2_DEFAULT_TIMEOUT_MS = 30_000;

export class Storage2ConfigError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`invalid Storage 2.0 configuration: ${problems.join("; ")}`);
    this.name = "Storage2ConfigError";
  }
}

export class Storage2BlobStoreError extends Error {
  constructor(
    readonly operation: "put" | "get" | "has" | "delete",
    readonly status: number | null,
    message: string,
  ) {
    super(message);
    this.name = "Storage2BlobStoreError";
  }
}

export interface Storage2BlobStoreOptions {
  /** Base HTTPS URL of the Nutrient Storage 2.0 service (e.g. https://storage.example.com). */
  endpoint: string;
  /** Bearer API key read directly from STORAGE2_API_KEY (never persisted in Config or logs). */
  apiKey: string;
  /** Optional platform tenant identifier forwarded via `X-Nutrient-Tenant`. */
  tenantId?: string;
  /** Per-request timeout in ms (default 30 000). */
  timeoutMs?: number;
  /** Test seam. */
  fetch?: typeof fetch;
}

export class Storage2BlobStore implements BlobStore {
  readonly endpoint: string;
  readonly tenantId: string | undefined;
  readonly #apiKey: string;
  readonly #timeoutMs: number;
  readonly #fetch: typeof fetch;

  constructor(options: Storage2BlobStoreOptions) {
    let base: URL;
    try {
      base = new URL(options.endpoint);
    } catch {
      throw new Storage2ConfigError(["STORAGE2_ENDPOINT must be a valid URL"]);
    }
    if (base.protocol !== "https:" && base.protocol !== "http:") {
      throw new Storage2ConfigError(["STORAGE2_ENDPOINT must use http(s)"]);
    }
    const key = options.apiKey?.trim() ?? "";
    if (!key) throw new Storage2ConfigError(["missing STORAGE2_API_KEY"]);
    const timeoutMs = options.timeoutMs ?? STORAGE2_DEFAULT_TIMEOUT_MS;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
      throw new TypeError("Storage2BlobStore: timeoutMs must be a positive integer");
    }
    this.endpoint = base.origin + base.pathname.replace(/\/+$/, "");
    this.tenantId = options.tenantId?.trim() || undefined;
    this.#apiKey = key;
    this.#timeoutMs = timeoutMs;
    this.#fetch = options.fetch ?? fetch;
  }

  #url(address: BlobAddress): string {
    assertNamespace(address.namespace);
    assertSha256(address.sha256);
    return `${this.endpoint}/v2/namespaces/${encodeURIComponent(storageNamespace(address.namespace))}/blobs/${address.sha256}`;
  }

  #headers(extra?: Record<string, string>): Record<string, string> {
    return {
      Authorization: `Bearer ${this.#apiKey}`,
      ...(this.tenantId ? { "X-Nutrient-Tenant": this.tenantId } : {}),
      ...extra,
    };
  }

  #redact(text: string): string {
    return text.split(this.#apiKey).join("[redacted]");
  }

  async #call(
    op: "put" | "get" | "has" | "delete",
    method: "PUT" | "GET" | "HEAD" | "DELETE",
    address: BlobAddress,
    init: { body?: Uint8Array; headers?: Record<string, string> } = {},
  ): Promise<Response> {
    try {
      return await this.#fetch(this.#url(address), {
        method,
        headers: this.#headers(init.headers),
        ...(init.body ? { body: init.body as Uint8Array<ArrayBuffer> } : {}),
        signal: AbortSignal.timeout(this.#timeoutMs),
        redirect: "error",
      });
    } catch (err) {
      const msg = this.#redact(err instanceof Error ? err.message : String(err));
      throw new Storage2BlobStoreError(op, null, `storage2 ${op} network error: ${msg}`);
    }
  }

  async put(namespace: string, bytes: Uint8Array, mediaType: string): Promise<StoredBlob> {
    assertNamespace(namespace);
    const sha256 = sha256Hex(bytes);
    const address = { namespace, sha256 };
    const key = blobKey(address);
    const res = await this.#call("put", "PUT", address, {
      body: bytes,
      headers: {
        "Content-Type": mediaType || "application/octet-stream",
        "Content-Length": String(bytes.byteLength),
        "X-Content-Sha256": sha256,
        "If-None-Match": "*",
      },
    });
    // 200/201 stored, 409/412 already stored with identical content-addressed digest (idempotent).
    if (res.status === 200 || res.status === 201 || res.status === 409 || res.status === 412) {
      await res.body?.cancel().catch(() => {});
      return { namespace, sha256, size: bytes.byteLength, key };
    }
    const detail = this.#redact((await res.text().catch(() => "")).slice(0, 200));
    throw new Storage2BlobStoreError(
      "put",
      res.status,
      `storage2 put failed (HTTP ${res.status}): ${detail}`,
    );
  }

  async get(ref: BlobRef): Promise<Uint8Array> {
    const key = blobKey(ref);
    const res = await this.#call("get", "GET", ref);
    if (res.status === 404) {
      await res.body?.cancel().catch(() => {});
      throw new BlobNotFoundError(key);
    }
    if (res.status !== 200) {
      const detail = this.#redact((await res.text().catch(() => "")).slice(0, 200));
      throw new Storage2BlobStoreError(
        "get",
        res.status,
        `storage2 get failed (HTTP ${res.status}): ${detail}`,
      );
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    return verifyBlob(ref, bytes);
  }

  async has(address: BlobAddress): Promise<boolean> {
    const res = await this.#call("has", "HEAD", address);
    await res.body?.cancel().catch(() => {});
    if (res.status === 200) return true;
    if (res.status === 404) return false;
    throw new Storage2BlobStoreError("has", res.status, `storage2 has failed (HTTP ${res.status})`);
  }

  async delete(address: BlobAddress): Promise<boolean> {
    const res = await this.#call("delete", "DELETE", address);
    await res.body?.cancel().catch(() => {});
    if (res.status === 200 || res.status === 204) return true;
    if (res.status === 404) return false;
    throw new Storage2BlobStoreError("delete", res.status, `storage2 delete failed (HTTP ${res.status})`);
  }
}

export function storage2BlobStoreFromEnv(
  env: Record<string, string | undefined>,
  options: Omit<Storage2BlobStoreOptions, "endpoint" | "apiKey" | "tenantId"> = {},
): Storage2BlobStore {
  const endpoint = env.STORAGE2_ENDPOINT?.trim() ?? "";
  const apiKey = env.STORAGE2_API_KEY?.trim() ?? "";
  const tenantId = env.STORAGE2_TENANT_ID?.trim() || undefined;
  const problems: string[] = [];
  if (!endpoint) problems.push("missing STORAGE2_ENDPOINT");
  if (!apiKey) problems.push("missing STORAGE2_API_KEY");
  if (problems.length > 0) throw new Storage2ConfigError(problems);
  return new Storage2BlobStore({
    ...options,
    endpoint,
    apiKey,
    ...(tenantId ? { tenantId } : {}),
  });
}
