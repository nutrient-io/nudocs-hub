// The AI Gateway provider seam.
// Core services and the hub depend on AiGatewayProvider; DwsAiGatewayClient speaks the
// Nutrient DWS AI Gateway OpenAI-compatible protocol; tests run against FakeAiGateway.

export const AI_MESSAGE_ROLES = ["user", "assistant", "system"] as const;
export type AiMessageRole = (typeof AI_MESSAGE_ROLES)[number];

/** Allowed model identifier shape: ASCII alphanumerics and `._:/-`, 1 to 100 characters. */
export const AI_MODEL_NAME_PATTERN = /^[a-zA-Z0-9._:/-]{1,100}$/;

export interface AiCompletionMessage {
  readonly role: AiMessageRole;
  readonly content: string;
}

export interface AiCompletionRequest {
  readonly messages: readonly AiCompletionMessage[];
  /** Optional managed model alias; defaults to provider.defaultModel. */
  readonly model?: string;
  /** Optional output token ceiling. */
  readonly maxTokens?: number;
  /** Optional sampling temperature in [0, 2]. */
  readonly temperature?: number;
}

export interface AiTokenUsage {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
}

export interface AiCompletionResult {
  readonly text: string;
  readonly model: string;
  readonly finishReason: string | null;
  readonly usage: AiTokenUsage;
}

export const AI_GATEWAY_ERROR_KINDS = [
  "auth",
  "rate_limited",
  "unavailable",
  "invalid_request",
  "too_large",
  "aborted",
] as const;
export type AiGatewayErrorKind = (typeof AI_GATEWAY_ERROR_KINDS)[number];

/** A failed AI Gateway call. Messages never contain API keys or Bearer tokens. */
export class AiGatewayError extends Error {
  constructor(
    readonly kind: AiGatewayErrorKind,
    readonly status: number | null,
    message: string,
    readonly retryAfterMs: number | null = null,
  ) {
    super(message);
    this.name = "AiGatewayError";
  }
}

export interface AiGatewayProvider {
  readonly defaultModel: string;
  readonly allowedModels: readonly string[];
  complete(request: AiCompletionRequest, signal?: AbortSignal): Promise<AiCompletionResult>;
  /** Removes the configured key and Bearer/API-key token shapes from text before logging. */
  redact(text: string): string;
}
