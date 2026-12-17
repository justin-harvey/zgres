/**
 * Escalation model seam for the two-tier online cascade (ADR-0004 ESC-1,
 * BUILD-PLAN M7). Same streaming contract as ChatModel, plus declared family
 * and endpointKind so cross-family checks and disclosure work across adapters.
 */
import {
  ChatError,
  type ChatMessage,
  type ChatModel,
  type ChatOptions,
  parseOpenAiSseLine,
  SSE_DONE,
  StubChat,
} from "./chat.ts";

export type EscalationEndpointKind = "openai_compatible" | "anthropic" | "stub";

export interface EscalationModel extends ChatModel {
  readonly family: string;
  readonly endpointKind: EscalationEndpointKind;
  /** Per-call timeout budget in milliseconds (ADR-0004 D7). */
  readonly timeoutMs?: number;
}

export type EscalationErrorCode =
  | "timeout"
  | "http_error"
  | "network_error"
  | "stream_error"
  | "invalid_response";

export class EscalationError extends ChatError {
  override name = "EscalationError";
  readonly code: EscalationErrorCode;

  constructor(code: EscalationErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export interface StubEscalationOptions {
  model?: string;
  family?: string;
  timeoutMs?: number;
}

/**
 * Deterministic escalation stand-in for tests and local verification.
 * Uses the same extractive context-quoting behaviour as StubChat so citation
 * parsing and the post-check gate exercise identical paths.
 */
export class StubEscalation implements EscalationModel {
  readonly model: string;
  readonly family: string;
  readonly endpointKind = "stub" as const;
  readonly timeoutMs?: number;
  private readonly inner = new StubChat();

  constructor(opts: StubEscalationOptions = {}) {
    this.model = opts.model ?? "stub-escalation-v1";
    this.family = opts.family ?? "stub";
    this.timeoutMs = opts.timeoutMs;
  }

  stream(messages: readonly ChatMessage[], opts?: ChatOptions): AsyncIterable<string> {
    return this.inner.stream(messages, opts);
  }
}

export interface OpenAiCompatibleEscalationOptions {
  /** Base URL, e.g. http://127.0.0.1:8083 or https://api.openai.com/v1. */
  baseUrl: string;
  model: string;
  family: string;
  apiKey?: string;
  /** Connect + idle timeout in milliseconds (default 15 000). */
  timeoutMs?: number;
  temperature?: number;
  fetch?: typeof fetch;
}

function completionsUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  if (trimmed.endsWith("/chat/completions")) return trimmed;
  if (trimmed.endsWith("/v1")) return `${trimmed}/chat/completions`;
  return new URL("/v1/chat/completions", `${trimmed}/`).toString();
}

/**
 * OpenAI-compatible streaming escalation adapter (llama.cpp, vLLM, Ollama,
 * OpenAI, Mistral, Gemini OpenAI-compat, OpenRouter). Redirects are refused
 * (ADR-0004 D5).
 */
export class OpenAiCompatibleEscalation implements EscalationModel {
  readonly model: string;
  readonly family: string;
  readonly endpointKind = "openai_compatible" as const;
  readonly timeoutMs: number;
  private readonly url: string;
  private readonly apiKey?: string;
  private readonly temperature: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: OpenAiCompatibleEscalationOptions) {
    this.url = completionsUrl(opts.baseUrl);
    this.model = opts.model;
    this.family = opts.family;
    this.apiKey = opts.apiKey;
    this.timeoutMs = opts.timeoutMs ?? 15_000;
    this.temperature = opts.temperature ?? 0.2;
    this.fetchImpl = opts.fetch ?? fetch;
  }

  async *stream(messages: readonly ChatMessage[], opts: ChatOptions = {}): AsyncIterable<string> {
    const ctrl = new AbortController();
    const onAbort = () => ctrl.abort(opts.signal?.reason);
    if (opts.signal?.aborted) return;
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    let timer: NodeJS.Timeout | undefined;
    let timedOut = false;
    const arm = (what: string) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        timedOut = true;
        ctrl.abort(new EscalationError("timeout", `${what} after ${this.timeoutMs} ms`));
      }, this.timeoutMs);
    };
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "text/event-stream",
    };
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;

    try {
      arm("escalation server did not respond");
      let res: Response;
      try {
        res = await this.fetchImpl(this.url, {
          method: "POST",
          headers,
          body: JSON.stringify({
            model: this.model,
            messages,
            stream: true,
            temperature: this.temperature,
            ...(opts.maxTokens ? { max_tokens: opts.maxTokens } : {}),
          }),
          redirect: "error",
          signal: ctrl.signal,
        });
      } catch (err) {
        if (opts.signal?.aborted) return;
        if (timedOut) {
          throw new EscalationError("timeout", `escalation timed out after ${this.timeoutMs} ms`);
        }
        throw new EscalationError(
          "network_error",
          `escalation request failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (!res.ok || !res.body) {
        const body = (await res.text().catch(() => "")).slice(0, 200);
        throw new EscalationError(
          "http_error",
          `escalation server returned ${res.status}: ${body}`,
        );
      }
      const decoder = new TextDecoder();
      let buf = "";
      arm("escalation stream stalled");
      try {
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          arm("escalation stream stalled");
          buf += decoder.decode(chunk, { stream: true });
          let nl = buf.indexOf("\n");
          while (nl >= 0) {
            const line = buf.slice(0, nl).replace(/\r$/, "");
            buf = buf.slice(nl + 1);
            nl = buf.indexOf("\n");
            const piece = parseOpenAiSseLine(line);
            if (piece === SSE_DONE) return;
            if (piece) yield piece;
          }
        }
      } catch (err) {
        if (opts.signal?.aborted) return;
        if (timedOut) {
          throw new EscalationError(
            "timeout",
            `escalation stream timed out after ${this.timeoutMs} ms`,
          );
        }
        if (err instanceof EscalationError) throw err;
        throw new EscalationError(
          "stream_error",
          `escalation stream failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      const tail = parseOpenAiSseLine(buf.trim());
      if (tail && tail !== SSE_DONE) yield tail;
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      if (!ctrl.signal.aborted) ctrl.abort();
    }
  }
}

export interface AnthropicEscalationOptions {
  /** Base URL, default https://api.anthropic.com. */
  baseUrl?: string;
  model: string;
  family?: string;
  apiKey?: string;
  timeoutMs?: number;
  maxTokens?: number;
  fetch?: typeof fetch;
}

function anthropicMessagesUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  if (trimmed.endsWith("/v1/messages")) return trimmed;
  if (trimmed.endsWith("/v1")) return `${trimmed}/messages`;
  return new URL("/v1/messages", `${trimmed}/`).toString();
}

/**
 * Native Anthropic Messages API streaming escalation adapter (ADR-0004 D1).
 * Only permitted when the tenant's sleep-cycle teacher is NOT Claude (D3).
 * Redirects are refused (D5).
 */
export class AnthropicEscalation implements EscalationModel {
  readonly model: string;
  readonly family: string;
  readonly endpointKind = "anthropic" as const;
  readonly timeoutMs: number;
  private readonly url: string;
  private readonly apiKey?: string;
  private readonly defaultMaxTokens: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: AnthropicEscalationOptions) {
    this.url = anthropicMessagesUrl(opts.baseUrl ?? "https://api.anthropic.com");
    this.model = opts.model;
    this.family = (opts.family?.trim() || "claude").toLowerCase();
    this.apiKey = opts.apiKey;
    this.timeoutMs = opts.timeoutMs ?? 15_000;
    this.defaultMaxTokens = opts.maxTokens ?? 512;
    this.fetchImpl = opts.fetch ?? fetch;
  }

  async *stream(messages: readonly ChatMessage[], opts: ChatOptions = {}): AsyncIterable<string> {
    const ctrl = new AbortController();
    const onAbort = () => ctrl.abort(opts.signal?.reason);
    if (opts.signal?.aborted) return;
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    let timer: NodeJS.Timeout | undefined;
    let timedOut = false;
    const arm = (what: string) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        timedOut = true;
        ctrl.abort(new EscalationError("timeout", `${what} after ${this.timeoutMs} ms`));
      }, this.timeoutMs);
    };

    const systemParts = messages.filter((m) => m.role === "system").map((m) => m.content);
    const nonSystem = messages
      .filter((m) => m.role !== "system")
      .map((m) => ({ role: m.role, content: m.content }));
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "text/event-stream",
      "anthropic-version": "2023-06-01",
    };
    if (this.apiKey) headers["x-api-key"] = this.apiKey;

    try {
      arm("anthropic escalation server did not respond");
      let res: Response;
      try {
        res = await this.fetchImpl(this.url, {
          method: "POST",
          headers,
          body: JSON.stringify({
            model: this.model,
            max_tokens: opts.maxTokens ?? this.defaultMaxTokens,
            stream: true,
            ...(systemParts.length ? { system: systemParts.join("\n\n") } : {}),
            messages: nonSystem.length ? nonSystem : [{ role: "user", content: "" }],
          }),
          redirect: "error",
          signal: ctrl.signal,
        });
      } catch (err) {
        if (opts.signal?.aborted) return;
        if (timedOut) {
          throw new EscalationError("timeout", `escalation timed out after ${this.timeoutMs} ms`);
        }
        throw new EscalationError(
          "network_error",
          `anthropic escalation request failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (!res.ok || !res.body) {
        const body = (await res.text().catch(() => "")).slice(0, 200);
        throw new EscalationError(
          "http_error",
          `anthropic escalation server returned ${res.status}: ${body}`,
        );
      }
      const decoder = new TextDecoder();
      let buf = "";
      arm("anthropic escalation stream stalled");
      try {
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          arm("anthropic escalation stream stalled");
          buf += decoder.decode(chunk, { stream: true });
          let nl = buf.indexOf("\n");
          while (nl >= 0) {
            const line = buf.slice(0, nl).replace(/\r$/, "");
            buf = buf.slice(nl + 1);
            nl = buf.indexOf("\n");
            if (!line.startsWith("data:")) continue;
            const payload = line.slice(5).trim();
            if (!payload || payload === "[DONE]") continue;
            let ev: { type?: string; delta?: { type?: string; text?: string } };
            try {
              ev = JSON.parse(payload);
            } catch {
              continue;
            }
            if (ev.type === "message_stop") return;
            if (
              ev.type === "content_block_delta" &&
              ev.delta?.type === "text_delta" &&
              ev.delta.text
            ) {
              yield ev.delta.text;
            }
          }
        }
      } catch (err) {
        if (opts.signal?.aborted) return;
        if (timedOut) {
          throw new EscalationError(
            "timeout",
            `anthropic escalation stream timed out after ${this.timeoutMs} ms`,
          );
        }
        if (err instanceof EscalationError) throw err;
        throw new EscalationError(
          "stream_error",
          `anthropic escalation stream failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      if (!ctrl.signal.aborted) ctrl.abort();
    }
  }
}

// ---------------------------------------------------------------------------
// Endpoint safety (ADR-0004 D5), family consistency, factory, & canary test
// ---------------------------------------------------------------------------

export const DEFAULT_ALLOWED_ESCALATION_HOSTS = [
  "localhost",
  "127.0.0.1",
  "::1",
  "llm-chat",
  "llm-embed",
  "ollama",
  "vllm",
  "llama-cpp",
  "zettel-llm",
] as const;

export function parseAllowedEscalationHosts(envValue?: string | null): string[] {
  const hosts = new Set<string>(DEFAULT_ALLOWED_ESCALATION_HOSTS);
  if (envValue) {
    for (const part of envValue.split(",")) {
      const h = part.trim().toLowerCase();
      if (h) hosts.add(h);
    }
  }
  return [...hosts];
}

function normalizeHostname(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, "").toLowerCase();
}

export function isLocalEscalationEndpoint(url?: string | null): boolean {
  if (!url || !url.trim()) return true;
  try {
    const parsed = new URL(url.trim());
    const host = normalizeHostname(parsed.hostname);
    return (
      (DEFAULT_ALLOWED_ESCALATION_HOSTS as readonly string[]).includes(host) ||
      host === "0.0.0.0" ||
      host.endsWith(".local") ||
      host.endsWith(".internal")
    );
  } catch {
    return false;
  }
}

export type EndpointValidationResult =
  | { ok: true; hostname: string; isLocal: boolean }
  | {
      ok: false;
      reason: "invalid_url" | "disallowed_scheme" | "embedded_credentials" | "host_not_allowed";
      message: string;
    };

export function validateEscalationEndpoint(
  url: string,
  allowedHosts: readonly string[] = DEFAULT_ALLOWED_ESCALATION_HOSTS,
): EndpointValidationResult {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return {
      ok: false,
      reason: "invalid_url",
      message: "Endpoint URL must be a valid http or https URL.",
    };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      ok: false,
      reason: "disallowed_scheme",
      message: "Endpoint URL must use http or https.",
    };
  }
  if (parsed.username || parsed.password) {
    return {
      ok: false,
      reason: "embedded_credentials",
      message: "Endpoint URL must not contain embedded credentials.",
    };
  }
  const host = normalizeHostname(parsed.hostname);
  const allowed = allowedHosts.some((pattern) => {
    const p = normalizeHostname(pattern.trim());
    if (!p) return false;
    if (p.startsWith("*.")) {
      const suffix = p.slice(1); // ".example.com"
      return host.endsWith(suffix) && host.length > suffix.length;
    }
    return host === p;
  });
  if (!allowed) {
    return {
      ok: false,
      reason: "host_not_allowed",
      message: `Host "${host}" is not in ZG_ESCALATION_ALLOWED_HOSTS (ADR-0004 D5).`,
    };
  }
  return { ok: true, hostname: host, isLocal: isLocalEscalationEndpoint(url) };
}

const KNOWN_FAMILY_PATTERNS: readonly [string, RegExp][] = [
  ["claude", /\bclaude\b|claude[-_]/i],
  ["qwen", /\bqwen\b|qwen[-_0-9]/i],
  ["mistral", /\bmistral\b|\bmixtral\b|\bcodestral\b/i],
  ["gemma", /\bgemma\b|gemma[-_0-9]/i],
  ["llama", /\bllama\b|llama[-_0-9]/i],
  ["gpt", /\bgpt[-_]|^o[134](-|$)/i],
  ["gemini", /\bgemini\b|gemini[-_]/i],
  ["deepseek", /\bdeepseek\b/i],
  ["smollm", /\bsmollm\b/i],
];

export function detectModelFamily(modelId: string): string | null {
  for (const [family, re] of KNOWN_FAMILY_PATTERNS) {
    if (re.test(modelId)) return family;
  }
  return null;
}

export function checkModelFamilyConsistency(
  modelId: string,
  declaredFamily: string,
): { ok: true } | { ok: false; detectedFamily: string; message: string } {
  const detected = detectModelFamily(modelId);
  const declared = declaredFamily.trim().toLowerCase();
  if (detected && declared && detected !== declared && !declared.includes(detected)) {
    return {
      ok: false,
      detectedFamily: detected,
      message: `Model ID "${modelId}" appears to belong to family "${detected}", which conflicts with declared family "${declared}".`,
    };
  }
  return { ok: true };
}

export interface BuildEscalationModelOptions {
  endpointKind: EscalationEndpointKind;
  endpointUrl?: string | null;
  modelId: string;
  modelFamily: string;
  apiKey?: string;
  timeoutMs?: number;
  maxTokens?: number;
  fetch?: typeof fetch;
}

export function buildEscalationModel(opts: BuildEscalationModelOptions): EscalationModel {
  if (opts.endpointKind === "stub") {
    return new StubEscalation({
      model: opts.modelId || "stub-escalation-v1",
      family: opts.modelFamily || "stub",
      timeoutMs: opts.timeoutMs,
    });
  }
  if (opts.endpointKind === "anthropic") {
    return new AnthropicEscalation({
      baseUrl: opts.endpointUrl || "https://api.anthropic.com",
      model: opts.modelId,
      family: opts.modelFamily || "claude",
      apiKey: opts.apiKey,
      timeoutMs: opts.timeoutMs,
      maxTokens: opts.maxTokens,
      fetch: opts.fetch,
    });
  }
  if (!opts.endpointUrl) {
    throw new EscalationError("invalid_response", "endpointUrl is required for openai_compatible");
  }
  return new OpenAiCompatibleEscalation({
    baseUrl: opts.endpointUrl,
    model: opts.modelId,
    family: opts.modelFamily,
    apiKey: opts.apiKey,
    timeoutMs: opts.timeoutMs,
    fetch: opts.fetch,
  });
}

export interface EscalationTestResult {
  ok: boolean;
  model_id: string;
  family: string;
  endpoint_kind: EscalationEndpointKind;
  streaming: boolean;
  ttft_ms: number | null;
  total_ms: number;
  approx_tokens: number;
  tokens_per_sec: number | null;
  output_preview: string;
  error?: string;
}

/**
 * Runs a single canary streaming prompt against an EscalationModel (ADR-0004 D6 step 3).
 * Measures reachability, auth, streaming, TTFT, and tokens/sec.
 */
export async function testEscalationConnection(
  model: EscalationModel,
  opts: { timeoutMs?: number; maxTokens?: number } = {},
): Promise<EscalationTestResult> {
  const t0 = performance.now();
  const timeoutMs = opts.timeoutMs ?? model.timeoutMs ?? 15_000;
  const ctrl = new AbortController();
  const timer = setTimeout(
    () => ctrl.abort(new EscalationError("timeout", "canary timed out")),
    timeoutMs,
  );
  let ttftMs: number | null = null;
  let chunks = 0;
  let output = "";
  const canaryMessages: ChatMessage[] = [
    {
      role: "system",
      content: "You are running a connectivity canary check. Reply briefly and cite [n1].",
    },
    {
      role: "user",
      content:
        "[n1] Zettel-Gres escalation connectivity check.\nQuestion: Confirm connectivity in one short sentence.",
    },
  ];
  try {
    for await (const piece of model.stream(canaryMessages, {
      maxTokens: opts.maxTokens ?? 48,
      signal: ctrl.signal,
    })) {
      if (!piece) continue;
      ttftMs ??= performance.now() - t0;
      chunks++;
      output += piece;
    }
    const totalMs = Math.max(1, Math.round(performance.now() - t0));
    const approxTokens = Math.max(1, Math.ceil(output.trim().length / 4));
    const genSec = Math.max(0.001, (totalMs - (ttftMs ?? 0)) / 1000);
    return {
      ok: output.trim().length > 0,
      model_id: model.model,
      family: model.family,
      endpoint_kind: model.endpointKind,
      streaming: chunks >= 1,
      ttft_ms: ttftMs === null ? null : Math.round(ttftMs),
      total_ms: totalMs,
      approx_tokens: output.trim().length > 0 ? approxTokens : 0,
      tokens_per_sec:
        output.trim().length > 0 ? Math.round((approxTokens / genSec) * 10) / 10 : null,
      output_preview: output.trim().slice(0, 120),
      ...(output.trim().length === 0 ? { error: "empty_response" } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      model_id: model.model,
      family: model.family,
      endpoint_kind: model.endpointKind,
      streaming: chunks >= 1,
      ttft_ms: ttftMs === null ? null : Math.round(ttftMs),
      total_ms: Math.max(1, Math.round(performance.now() - t0)),
      approx_tokens: 0,
      tokens_per_sec: null,
      output_preview: output.trim().slice(0, 120),
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Builds the escalation model from env (ADR-0004 ESC-1):
 *   ZG_ESCALATION_URL        unset -> null (none, no cascade); "stub" -> StubEscalation
 *   ZG_ESCALATION_MODEL      model id sent to the endpoint
 *   ZG_ESCALATION_FAMILY     declared model family (e.g. qwen, mistral, gpt)
 *   ZG_ESCALATION_API_KEY    optional Bearer token
 *   ZG_ESCALATION_TIMEOUT_MS optional per-call timeout (default 15000)
 */
export function escalationFromEnv(env: NodeJS.ProcessEnv = process.env): EscalationModel | null {
  const url = env.ZG_ESCALATION_URL?.trim();
  if (!url) return null;
  const timeoutMs = env.ZG_ESCALATION_TIMEOUT_MS ? Number(env.ZG_ESCALATION_TIMEOUT_MS) : undefined;
  if (url === "stub") {
    return new StubEscalation({
      model: env.ZG_ESCALATION_MODEL?.trim() || undefined,
      family: env.ZG_ESCALATION_FAMILY?.trim() || undefined,
      timeoutMs,
    });
  }
  return new OpenAiCompatibleEscalation({
    baseUrl: url,
    model: env.ZG_ESCALATION_MODEL?.trim() || "escalation-default",
    family: env.ZG_ESCALATION_FAMILY?.trim() || "unknown",
    apiKey: env.ZG_ESCALATION_API_KEY?.trim() || undefined,
    timeoutMs,
  });
}
