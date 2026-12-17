/**
 * Streaming chat clients for recall synthesis (doc 04 §1.2). The online
 * student model is SmolLM3-3B behind llama.cpp (ADR-0001 D10); CI uses the
 * deterministic extractive stub.
 */

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface ChatOptions {
  maxTokens?: number;
  signal?: AbortSignal;
}

export interface ChatModel {
  readonly model: string;
  /** Yields answer text pieces as the model produces them. */
  stream(messages: readonly ChatMessage[], opts?: ChatOptions): AsyncIterable<string>;
}

export class ChatError extends Error {
  override name = "ChatError";
}

/**
 * Deterministic chat stand-in. Answers by quoting the first sentence of up to
 * three context blocks ("[n] (...)\n<content>") with their citation refs, in
 * small word pieces, so streaming and citation parsing are exercised.
 */
export class StubChat implements ChatModel {
  readonly model = "stub-extractive-v1";

  async *stream(messages: readonly ChatMessage[], opts: ChatOptions = {}): AsyncIterable<string> {
    const user = [...messages].reverse().find((m) => m.role === "user")?.content ?? "";
    const blocks = [...user.matchAll(/^\[(\d+)\] \([^)]*\)\n(.+)$/gm)].slice(0, 3);
    const text = blocks.length
      ? blocks
          .map(([, ref, body]) => {
            const first = (body as string).match(/^.*?[.!?](?=\s|$)/)?.[0] ?? (body as string);
            return `${first.trim()} [${ref}]`;
          })
          .join(" ")
      : "The stored memory does not cover this question.";
    let budget = opts.maxTokens ?? Number.POSITIVE_INFINITY;
    for (const piece of text.match(/\S+\s*/g) ?? []) {
      if (opts.signal?.aborted) return;
      if (budget-- <= 0) return;
      yield piece;
    }
  }
}

export interface LlamaCppChatOptions {
  /** Server root, e.g. http://localhost:8082 (the compose llm-chat service). */
  baseUrl: string;
  model?: string;
  /** Time allowed until the response headers arrive. */
  connectTimeoutMs?: number;
  /** Longest gap allowed between streamed chunks. */
  idleTimeoutMs?: number;
  temperature?: number;
  fetch?: typeof fetch;
}

/**
 * Client for llama.cpp's OpenAI-compatible POST /v1/chat/completions with
 * stream: true. Reasoning output (reasoning_content) is ignored: only answer
 * text is yielded.
 */
export class LlamaCppChat implements ChatModel {
  readonly model: string;
  private readonly url: string;
  private readonly connectTimeoutMs: number;
  private readonly idleTimeoutMs: number;
  private readonly temperature: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: LlamaCppChatOptions) {
    this.url = new URL("/v1/chat/completions", opts.baseUrl).toString();
    this.model = opts.model ?? "SmolLM3-3B";
    this.connectTimeoutMs = opts.connectTimeoutMs ?? 30_000;
    this.idleTimeoutMs = opts.idleTimeoutMs ?? 30_000;
    this.temperature = opts.temperature ?? 0.2;
    this.fetchImpl = opts.fetch ?? fetch;
  }

  async *stream(messages: readonly ChatMessage[], opts: ChatOptions = {}): AsyncIterable<string> {
    const ctrl = new AbortController();
    const onAbort = () => ctrl.abort(opts.signal?.reason);
    if (opts.signal?.aborted) return;
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    let timer: NodeJS.Timeout | undefined;
    const arm = (ms: number, what: string) => {
      clearTimeout(timer);
      timer = setTimeout(() => ctrl.abort(new ChatError(`${what} after ${ms} ms`)), ms);
    };
    try {
      arm(this.connectTimeoutMs, "chat server did not respond");
      let res: Response;
      try {
        res = await this.fetchImpl(this.url, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "text/event-stream" },
          body: JSON.stringify({
            model: this.model,
            messages,
            stream: true,
            temperature: this.temperature,
            ...(opts.maxTokens ? { max_tokens: opts.maxTokens } : {}),
          }),
          signal: ctrl.signal,
        });
      } catch (err) {
        if (opts.signal?.aborted) return;
        throw new ChatError(`chat request failed: ${reasonOf(ctrl, err)}`);
      }
      if (!res.ok || !res.body) {
        const body = (await res.text().catch(() => "")).slice(0, 200);
        throw new ChatError(`chat server returned ${res.status}: ${body}`);
      }
      const decoder = new TextDecoder();
      let buf = "";
      arm(this.idleTimeoutMs, "chat stream stalled");
      try {
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          arm(this.idleTimeoutMs, "chat stream stalled");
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
        throw new ChatError(`chat stream failed: ${reasonOf(ctrl, err)}`);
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

export const SSE_DONE = Symbol("done");

function reasonOf(ctrl: AbortController, err: unknown): string {
  const r = ctrl.signal.aborted ? ctrl.signal.reason : err;
  return r instanceof Error ? r.message : String(r);
}

/** One SSE line from an OpenAI-style stream: answer text, SSE_DONE, or null. */
export function parseOpenAiSseLine(line: string): string | typeof SSE_DONE | null {
  if (!line.startsWith("data:")) return null;
  const data = line.slice(5).trim();
  if (data === "[DONE]") return SSE_DONE;
  let json: unknown;
  try {
    json = JSON.parse(data);
  } catch {
    throw new ChatError("chat server sent invalid JSON");
  }
  const err = (json as { error?: { message?: string } }).error;
  if (err) throw new ChatError(`chat server error: ${err.message ?? "unknown"}`);
  const choice = (json as { choices?: { delta?: { content?: unknown } }[] }).choices?.[0];
  const content = choice?.delta?.content;
  return typeof content === "string" && content.length > 0 ? content : null;
}

/** Builds the chat model from env: ZG_CHAT_URL set means llama.cpp, else the stub. */
export function chatFromEnv(env: NodeJS.ProcessEnv = process.env): ChatModel {
  const url = env.ZG_CHAT_URL;
  if (!url) return new StubChat();
  const n = (v: string | undefined) => (v ? Number(v) : undefined);
  return new LlamaCppChat({
    baseUrl: url,
    connectTimeoutMs: n(env.ZG_CHAT_CONNECT_TIMEOUT_MS),
    idleTimeoutMs: n(env.ZG_CHAT_IDLE_TIMEOUT_MS),
  });
}
