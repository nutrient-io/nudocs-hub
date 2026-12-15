// The `ai` bridge capability: lets an approved interactive
// working-class HTML artifact ask a model via `hub.call("ai.ask", ...)` through the Nutrient DWS
// AI Gateway without exposing an API key, caller identity, or open network access.
//
// Invariants:
// - `ai.ask` is a `BridgeExternalMethod` (`external: true`, `writes: false`): it NEVER receives a
//   database transaction or any caller identity, and NEVER sends org/item/version/user identifiers
//   upstream.
// - Strict parameter validation happens in `parse()` before Phase 1/2: unknown keys, lone
//   surrogates, non-plain objects, supplying both `prompt` and `messages`, empty inputs, invalid
//   roles, disallowed models, out-of-range `max_tokens`/`temperature`, and oversized inputs are
//   refused locally with `BridgeError("invalid_params")` or `BridgeError("too_large")`.
// - The audit detail returned for `bridge.ai_call` carries ONLY `{model, promptTokens,
//   completionTokens, totalTokens}` (the dispatcher adds `method` and `renderId`) — never prompt
//   text, completion text, or credentials.

import {
  AI_MESSAGE_ROLES,
  AI_MODEL_NAME_PATTERN,
  type AiCompletionMessage,
  type AiGatewayProvider,
  type AiMessageRole,
} from "../aigateway/types.js";
import { BridgeError, type BridgeExternalMethod, type BridgeModule } from "./bridge.js";

export interface AiCapabilityLimits {
  /** Maximum value accepted for `max_tokens` (and ceiling sent upstream). Default 2048. */
  maxOutputTokens: number;
  /** Maximum combined UTF-16 character length across system + prompt/messages. Default 32_768. */
  maxInputChars: number;
  /** Maximum number of entries in `messages`. Default 64. */
  maxMessages?: number;
}

export const DEFAULT_AI_CAPABILITY_LIMITS: Readonly<Required<AiCapabilityLimits>> = Object.freeze({
  maxOutputTokens: 2048,
  maxInputChars: 32_768,
  maxMessages: 64,
});

const ALLOWED_KEYS = ["prompt", "messages", "system", "model", "max_tokens", "temperature"] as const;
const MESSAGE_KEYS = ["role", "content"] as const;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const invalid = () => new BridgeError("invalid_params");

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function assertCleanString(v: unknown): string {
  if (typeof v !== "string") throw invalid();
  if (v.trim().length === 0) throw invalid();
  if (LONE_SURROGATE.test(v)) throw invalid();
  return v;
}

interface ParsedAiAsk {
  readonly messages: readonly AiCompletionMessage[];
  readonly model: string;
  readonly maxTokens: number;
  readonly temperature?: number;
}

/**
 * Builds the `ai` bridge module exposing `ai.ask`, bound to the configured `AiGatewayProvider` and
 * parameter ceilings. Only registered by the hub when an `AiGatewayProvider` is configured.
 */
export function createAiBridgeModule(
  provider: AiGatewayProvider,
  limits: Partial<AiCapabilityLimits> = {},
): BridgeModule<BridgeExternalMethod> {
  const maxOutputTokens = limits.maxOutputTokens ?? DEFAULT_AI_CAPABILITY_LIMITS.maxOutputTokens;
  const maxInputChars = limits.maxInputChars ?? DEFAULT_AI_CAPABILITY_LIMITS.maxInputChars;
  const maxMessages = limits.maxMessages ?? DEFAULT_AI_CAPABILITY_LIMITS.maxMessages;
  for (const [name, n] of [
    ["maxOutputTokens", maxOutputTokens],
    ["maxInputChars", maxInputChars],
    ["maxMessages", maxMessages],
  ] as const) {
    if (!Number.isSafeInteger(n) || n < 1) {
      throw new TypeError(`createAiBridgeModule: ${name} must be a positive integer`);
    }
  }

  const ask: BridgeExternalMethod<ParsedAiAsk> = {
    name: "ai.ask",
    external: true,
    writes: false,
    parse(params) {
      if (!isPlainObject(params)) throw invalid();
      for (const k of Reflect.ownKeys(params)) {
        if (typeof k !== "string" || !(ALLOWED_KEYS as readonly string[]).includes(k)) throw invalid();
      }

      const hasPrompt = Object.hasOwn(params, "prompt");
      const hasMessages = Object.hasOwn(params, "messages");
      if (hasPrompt === hasMessages) throw invalid();

      let system: string | undefined;
      if (Object.hasOwn(params, "system")) {
        system = assertCleanString(params.system);
      }

      const messages: AiCompletionMessage[] = [];
      if (system !== undefined) {
        messages.push({ role: "system", content: system });
      }

      if (hasPrompt) {
        const prompt = assertCleanString(params.prompt);
        messages.push({ role: "user", content: prompt });
      } else {
        const rawMessages = params.messages;
        if (!Array.isArray(rawMessages) || rawMessages.length === 0 || rawMessages.length > maxMessages) {
          throw invalid();
        }
        for (const entry of rawMessages) {
          if (!isPlainObject(entry)) throw invalid();
          const entryKeys = Reflect.ownKeys(entry);
          if (
            entryKeys.length !== MESSAGE_KEYS.length ||
            !MESSAGE_KEYS.every((k) => Object.hasOwn(entry, k))
          ) {
            throw invalid();
          }
          const role = entry.role;
          if (typeof role !== "string" || !(AI_MESSAGE_ROLES as readonly string[]).includes(role)) {
            throw invalid();
          }
          const content = assertCleanString(entry.content);
          messages.push({ role: role as AiMessageRole, content });
        }
      }

      let model = provider.defaultModel;
      if (Object.hasOwn(params, "model")) {
        const requested = assertCleanString(params.model);
        if (!provider.allowedModels.includes(requested)) throw invalid();
        model = requested;
      }

      let maxTokens = maxOutputTokens;
      if (Object.hasOwn(params, "max_tokens")) {
        const v = params.max_tokens;
        if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1 || v > maxOutputTokens) {
          throw invalid();
        }
        maxTokens = v;
      }

      let temperature: number | undefined;
      if (Object.hasOwn(params, "temperature")) {
        const v = params.temperature;
        if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 2) {
          throw invalid();
        }
        temperature = v;
      }

      let totalChars = 0;
      for (const m of messages) totalChars += m.content.length;
      if (totalChars > maxInputChars) throw new BridgeError("too_large");

      return {
        messages,
        model,
        maxTokens,
        ...(temperature !== undefined ? { temperature } : {}),
      };
    },
    async runExternal(_scope, parsed, signal) {
      const completion = await provider.complete(
        {
          messages: parsed.messages,
          model: parsed.model,
          maxTokens: parsed.maxTokens,
          ...(parsed.temperature !== undefined ? { temperature: parsed.temperature } : {}),
        },
        signal,
      );
      const responseModel = AI_MODEL_NAME_PATTERN.test(completion.model) ? completion.model : parsed.model;
      return {
        result: {
          text: completion.text,
          model: responseModel,
          finish_reason: completion.finishReason,
          usage: {
            prompt_tokens: completion.usage.promptTokens,
            completion_tokens: completion.usage.completionTokens,
            total_tokens: completion.usage.totalTokens,
          },
        },
        tokensUsed: completion.usage.totalTokens,
        audit: {
          action: "bridge.ai_call",
          detail: {
            model: responseModel,
            promptTokens: completion.usage.promptTokens,
            completionTokens: completion.usage.completionTokens,
            totalTokens: completion.usage.totalTokens,
          },
        },
      };
    },
  };

  return Object.freeze({
    capability: "ai",
    methods: Object.freeze([ask]) as readonly BridgeExternalMethod[],
  });
}
