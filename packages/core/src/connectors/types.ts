// Generic read-only connector seam for `connector:<system>` bridge capabilities (Milestone 8,
//). External connectors implement `ConnectorProvider`, throw
// redacted `ConnectorError` values on failure, and register in `ConnectorRegistry` under a
// validated system identifier matching `CAPABILITY_NAME_PATTERN`'s `connector:<system>` suffix.

/** Valid connector system identifier, matching the suffix of `connector:<system>` capabilities. */
export const CONNECTOR_SYSTEM_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

export type ConnectorErrorKind =
  | "auth"
  | "not_found"
  | "rate_limited"
  | "invalid_request"
  | "too_large"
  | "unavailable"
  | "aborted";

export interface ConnectorErrorOptions {
  system: string;
  operation: string;
  kind: ConnectorErrorKind;
  /** Must already be redacted by the provider before construction. */
  message: string;
  status?: number | null;
  retryAfterMs?: number | null;
  cause?: unknown;
}

/**
 * A failed external connector call. Messages are always redacted by the provider before
 * construction so credentials, tokens, and auth headers never leak into logs or responses.
 */
export class ConnectorError extends Error {
  readonly system: string;
  readonly operation: string;
  readonly kind: ConnectorErrorKind;
  readonly status: number | null;
  readonly retryAfterMs: number | null;

  constructor(opts: ConnectorErrorOptions) {
    super(opts.message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = "ConnectorError";
    this.system = opts.system;
    this.operation = opts.operation;
    this.kind = opts.kind;
    this.status = opts.status ?? null;
    this.retryAfterMs = opts.retryAfterMs ?? null;
  }
}

/**
 * Contract for any read-only external connector provider. Implementations hold their own
 * credentials privately and never expose them through config, logs, errors, or DTOs.
 */
export interface ConnectorProvider {
  readonly system: string;
  /** Removes this connector's credentials and auth-token patterns from `text`. */
  redact(text: string): string;
}

/**
 * Process-level registry of configured read-only connector providers keyed by `system`.
 * Fails closed on invalid or duplicate system names.
 */
export class ConnectorRegistry {
  readonly #providers = new Map<string, ConnectorProvider>();

  register<T extends ConnectorProvider>(provider: T): this {
    if (!CONNECTOR_SYSTEM_PATTERN.test(provider.system)) {
      throw new Error(`invalid connector system name: ${provider.system}`);
    }
    if (this.#providers.has(provider.system)) {
      throw new Error(`connector ${provider.system} registered twice`);
    }
    this.#providers.set(provider.system, provider);
    return this;
  }

  get(system: string): ConnectorProvider | undefined {
    return this.#providers.get(system);
  }

  has(system: string): boolean {
    return this.#providers.has(system);
  }

  list(): ConnectorProvider[] {
    return [...this.#providers.values()];
  }

  /** Sorted registered system names (for example `["linear"]`). */
  systems(): string[] {
    return [...this.#providers.keys()].sort();
  }

  /** Redacts `text` through every registered provider. */
  redact(text: string): string {
    let out = text;
    for (const provider of this.#providers.values()) {
      out = provider.redact(out);
    }
    return out;
  }
}
