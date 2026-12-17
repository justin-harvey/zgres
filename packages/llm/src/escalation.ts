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
