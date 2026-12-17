/**
 * Model clients for Zettel-Gres.
 *
 * Online embedder: Qwen3-Embedding-0.6B behind a llama.cpp server
 * (ADR-0001 D10), 1024-d. Online chat (M3): SmolLM3-3B behind a second
 * llama.cpp server. CI and DB tests use the deterministic stubs.
 */
import { createHash } from "node:crypto";

/** Width of atomic_notes.embedding (VECTOR(1024)). */
export const EMBEDDING_DIMS = 1024;

export interface Embedder {
  /** Stable model id, recorded on each note's metadata. */
  readonly model: string;
  readonly dims: number;
  /** Document embeddings, one unit-length vector per input, same order. */
  embed(texts: readonly string[]): Promise<number[][]>;
  /** Query embedding for recall; defaults to embed([query]) when absent. */
  embedQuery?(query: string): Promise<number[]>;
}

/** The recall-side embedding of a query, using the model's query form when it has one. */
export async function embedQuery(embedder: Embedder, query: string): Promise<number[]> {
  if (embedder.embedQuery) return embedder.embedQuery(query);
  const [v] = await embedder.embed([query]);
  if (!v) throw new EmbeddingError("embedder returned no vector for the query");
  return v;
}

export class EmbeddingError extends Error {
  override name = "EmbeddingError";
}

/** Scales v to unit length; a zero vector is returned unchanged. */
export function l2normalize(v: readonly number[]): number[] {
  let sum = 0;
  for (const x of v) sum += x * x;
  const norm = Math.sqrt(sum);
  return norm === 0 ? [...v] : v.map((x) => x / norm);
}

export function cosine(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length) throw new RangeError("vector length mismatch");
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] as number;
    const y = b[i] as number;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

/** pgvector text literal, e.g. "[0.1,0.2]". */
export function toVectorLiteral(v: readonly number[]): string {
  for (const x of v)
    if (!Number.isFinite(x)) throw new EmbeddingError("non-finite vector component");
  return `[${v.join(",")}]`;
}

function checkVector(v: unknown, dims: number): number[] {
  if (!Array.isArray(v) || v.length !== dims || !v.every((x) => Number.isFinite(x))) {
    throw new EmbeddingError(
      `expected a ${dims}-d numeric vector, got ${Array.isArray(v) ? `${v.length} items` : typeof v}`,
    );
  }
  return v as number[];
}

/**
 * Deterministic CI embedder: a signed feature-hashing bag of lowercase word
 * tokens (weight 1) and character trigrams (weight 0.5), L2-normalised.
 * Texts that share words land close together, so likeness and kNN tests have
 * meaningful geometry without a model.
 */
export class StubEmbedder implements Embedder {
  readonly model = "stub-hash-v1";
  readonly dims: number;
  constructor(dims = EMBEDDING_DIMS) {
    this.dims = dims;
  }

  async embed(texts: readonly string[]): Promise<number[][]> {
    return texts.map((t) => this.embedOne(t));
  }

  private embedOne(text: string): number[] {
    const v = new Array<number>(this.dims).fill(0);
    const add = (feature: string, weight: number) => {
      const h = createHash("sha256").update(feature).digest();
      const idx = h.readUInt32BE(0) % this.dims;
      v[idx] = (v[idx] as number) + ((h[4] as number) & 1 ? weight : -weight);
    };
    const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
    for (const w of words) {
      add(`w:${w}`, 1);
      const padded = ` ${w} `;
      for (let i = 0; i + 3 <= padded.length; i++) add(`c:${padded.slice(i, i + 3)}`, 0.5);
    }
    return l2normalize(v);
  }
}

export interface LlamaCppEmbedderOptions {
  /** Server root, e.g. http://localhost:8081 (the compose llm-embed service). */
  baseUrl: string;
  model?: string;
  dims?: number;
  timeoutMs?: number;
  fetch?: typeof fetch;
  /**
   * Task instruction prefixed to queries (Qwen3-Embedding's asymmetric form,
   * "Instruct: <task>\nQuery:<query>"). Documents are embedded bare. Set to
   * null for a symmetric model.
   */
  queryInstruction?: string | null;
}

export const QWEN3_QUERY_INSTRUCTION = "Given a question, retrieve memory notes that answer it";

/**
 * Client for llama.cpp's OpenAI-compatible POST /v1/embeddings. The server
 * must run with --embedding --pooling last for Qwen3-Embedding. Documents are
 * embedded without the query instruction prefix (that belongs to recall, M3).
 */
export class LlamaCppEmbedder implements Embedder {
  readonly model: string;
  readonly dims: number;
  private readonly url: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly queryInstruction: string | null;

  constructor(opts: LlamaCppEmbedderOptions) {
    this.url = new URL("/v1/embeddings", opts.baseUrl).toString();
    this.model = opts.model ?? "Qwen3-Embedding-0.6B";
    this.dims = opts.dims ?? EMBEDDING_DIMS;
    this.timeoutMs = opts.timeoutMs ?? 15_000;
    this.fetchImpl = opts.fetch ?? fetch;
    this.queryInstruction =
      opts.queryInstruction === undefined ? QWEN3_QUERY_INSTRUCTION : opts.queryInstruction;
  }

  async embedQuery(query: string): Promise<number[]> {
    const text = this.queryInstruction
      ? `Instruct: ${this.queryInstruction}\nQuery:${query}`
      : query;
    const [v] = await this.embed([text]);
    return v as number[];
  }

  async embed(texts: readonly string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    let res: Response;
    try {
      res = await this.fetchImpl(this.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: texts, model: this.model, encoding_format: "float" }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new EmbeddingError(`embedding request failed: ${(err as Error).message}`);
    }
    if (!res.ok) {
      const body = (await res.text().catch(() => "")).slice(0, 200);
      throw new EmbeddingError(`embedding server returned ${res.status}: ${body}`);
    }
    let json: unknown;
    try {
      json = await res.json();
    } catch {
      throw new EmbeddingError("embedding server returned invalid JSON");
    }
    const data = (json as { data?: unknown }).data;
    if (!Array.isArray(data) || data.length !== texts.length) {
      throw new EmbeddingError("embedding response has the wrong number of items");
    }
    const out = new Array<number[]>(texts.length);
    for (const item of data as { index?: unknown; embedding?: unknown }[]) {
      const i = item.index;
      if (typeof i !== "number" || !Number.isInteger(i) || i < 0 || i >= texts.length || out[i]) {
        throw new EmbeddingError("embedding response has a bad index");
      }
      out[i] = l2normalize(checkVector(item.embedding, this.dims));
    }
    return out;
  }
}

/** Builds the embedder from env: ZG_EMBED_URL set means llama.cpp, else the stub. */
export function embedderFromEnv(env: NodeJS.ProcessEnv = process.env): Embedder {
  const url = env.ZG_EMBED_URL;
  if (!url) return new StubEmbedder();
  const timeout = env.ZG_EMBED_TIMEOUT_MS ? Number(env.ZG_EMBED_TIMEOUT_MS) : undefined;
  return new LlamaCppEmbedder({ baseUrl: url, timeoutMs: timeout });
}

export * from "./chat.ts";
export * from "./escalation.ts";
export * from "./extractor.ts";
export * from "./interviewer.ts";
export * from "./teacher.ts";
