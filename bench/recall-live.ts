/**
 * Live recall quality bench: drives the real POST /v1/memories/ingest and
 * POST /v1/memories/recall pipeline (in-process Fastify, same code as the
 * REST route and the MCP tool) against a fresh tenant, with a corpus built so
 * that some answers are only reachable by walking the graph.
 *
 * Per query it records whether the expected notes reached the context, how
 * far the walk went, how many context slots went to the shared constitution,
 * whether the answer holds the expected fact, citations and latency.
 *
 * Usage:
 *   DATABASE_URL=... [ZG_EMBED_URL=http://127.0.0.1:8081 ZG_CHAT_URL=http://127.0.0.1:8082] \
 *     node bench/recall-live.ts [--json out.json] [--only two_hop,three_hop] [--max-hops 3]
 *
 * Without ZG_EMBED_URL / ZG_CHAT_URL the deterministic stubs run; that checks
 * the harness, not recall quality. Each run creates a new random tenant and
 * leaves its notes behind (notes are append-only); use a dev database.
 */
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { bearerAuth, buildServer, newApiKey, parseApiKeys } from "@zgres/api";
import { chatFromEnv, embedderFromEnv } from "@zgres/llm";
import { poolTx } from "@zgres/store";
import pg from "pg";

const SYSTEM_TENANT = "00000000-0000-0000-0000-000000000000";

/** Facts keyed so queries can name the notes they need. */
export const CORPUS: Record<string, { content: string; tags: string[] }> = {
  // Chain A, three hops: ledger -> kestrel -> dc-north -> Oslo.
  a1: {
    content: "The ledger service is deployed on the kestrel cluster.",
    tags: ["ledger", "infrastructure"],
  },
  a2: { content: "The kestrel cluster lives in data center dc-north.", tags: ["infrastructure"] },
  a3: {
    content: "Data center dc-north is located in Oslo, Norway.",
    tags: ["infrastructure", "facilities"],
  },
  // Chain B, two hops: vendor payment -> controller -> person.
  b1: {
    content: "Vendor payments above 1,000 dollars need sign-off from the financial controller.",
    tags: ["payments", "policy"],
  },
  b2: {
    content: "The financial controller role is currently held by Amara Osei.",
    tags: ["finance", "people"],
  },
  // Chain C, two hops: ingest pipeline -> Data Platform team -> escalation line.
  c1: {
    content: "The event ingest pipeline is owned by the Data Platform team.",
    tags: ["pipeline", "ownership"],
  },
  c2: {
    content: "The Data Platform team's escalation phone line is +1 555 0142.",
    tags: ["oncall", "contacts"],
  },
  // Chain D, two hops: mobile API -> falcon repo -> Node 22.
  d1: {
    content: "The mobile API is built from the falcon repository.",
    tags: ["mobile", "repositories"],
  },
  d2: {
    content: "The falcon repository pins Node.js version 22 in its toolchain file.",
    tags: ["repositories", "tooling"],
  },
  // Single-note facts.
  e1: {
    content:
      "If the report-export job crashes, rerun it with `make export-retry` from the reports repo.",
    tags: ["reports", "runbook"],
  },
  g1: {
    content: "Audit logs are retained for 400 days before archival.",
    tags: ["compliance", "logging"],
  },
  // Distractors on other topics.
  x1: {
    content: "The office on floor 3 has two standing desks reserved for visitors.",
    tags: ["facilities"],
  },
  x2: {
    content: "Quarterly marketing reviews happen in the first week of each quarter.",
    tags: ["marketing"],
  },
  x3: {
    content: "New hires receive a laptop on their first day from the IT desk.",
    tags: ["onboarding"],
  },
  x4: {
    content: "The design team uses an 8-point spacing grid for all layouts.",
    tags: ["design"],
  },
  x5: {
    content: "Expense reports must be submitted within 30 days of purchase.",
    tags: ["finance", "policy"],
  },
  x6: {
    content: "The company all-hands meeting is held on the last Thursday of the month.",
    tags: ["events"],
  },
  x7: {
    content: "Customer support answers chat requests between 08:00 and 20:00 CET.",
    tags: ["support"],
  },
  x8: {
    content: "The staging environment is reset every Sunday night.",
    tags: ["infrastructure", "staging"],
  },
  x9: {
    content: "Interns are paired with a mentor for their first eight weeks.",
    tags: ["onboarding", "people"],
  },
  x10: {
    content: "The brand color palette was refreshed in the spring rebrand.",
    tags: ["design", "marketing"],
  },
  x11: { content: "Parking passes are renewed every January at reception.", tags: ["facilities"] },
  x12: { content: "The sales team tracks deals in a shared pipeline board.", tags: ["sales"] },
  x13: {
    content: "Password managers are mandatory for every employee account.",
    tags: ["security", "policy"],
  },
  x14: {
    content: "The search service caches results for five minutes.",
    tags: ["search", "infrastructure"],
  },
  x15: { content: "Product release notes are published every second Tuesday.", tags: ["product"] },
};

export type QueryKind =
  | "direct"
  | "two_hop"
  | "three_hop"
  | "paraphrase"
  | "keyword"
  | "out_of_scope";

export interface BenchQuery {
  kind: QueryKind;
  query: string;
  /** Corpus keys that must reach the context for a correct answer. */
  needs: string[];
  /** Case-insensitive substring the answer must contain (null = expect no_context). */
  expect: string | null;
}

export const QUERIES: BenchQuery[] = [
  { kind: "direct", query: "How long are audit logs retained?", needs: ["g1"], expect: "400" },
  { kind: "keyword", query: "kestrel", needs: ["a2"], expect: "dc-north" },
  {
    kind: "paraphrase",
    query: "What do I do when the nightly report export falls over?",
    needs: ["e1"],
    expect: "export-retry",
  },
  {
    kind: "two_hop",
    query: "Who signs off on a 2,000 dollar vendor payment?",
    needs: ["b1", "b2"],
    expect: "amara",
  },
  {
    kind: "two_hop",
    query: "What number do I call when the event ingest pipeline breaks?",
    needs: ["c1", "c2"],
    expect: "0142",
  },
  {
    kind: "two_hop",
    query: "Which Node.js version does the mobile API use?",
    needs: ["d1", "d2"],
    expect: "22",
  },
  {
    kind: "two_hop",
    query: "Which data center runs the ledger service?",
    needs: ["a1", "a2"],
    expect: "dc-north",
  },
  {
    kind: "three_hop",
    query: "In which city does the ledger service run?",
    needs: ["a1", "a2", "a3"],
    expect: "oslo",
  },
  { kind: "out_of_scope", query: "What is the boiling point of mercury?", needs: [], expect: null },
  { kind: "out_of_scope", query: "Who won the 1998 football world cup?", needs: [], expect: null },
];

export interface QueryResult {
  kind: QueryKind;
  query: string;
  ok: boolean;
  retrieval_hit: boolean;
  missing: string[];
  answer_hit: boolean;
  anchors: number;
  traversed_nodes: number;
  context_notes: number;
  constitution_in_context: number;
  cited: number;
  finish_reason: string;
  ttft_ms: number | null;
  total_ms: number;
  answer: string;
}

/** An explicit "memory does not cover this" answer counts as a correct refusal. */
export const REFUSAL =
  /\b(does not|doesn't|do not) (cover|contain|provide|mention|include)\b|\bno (information|mention)\b/i;

/** Parses an SSE body into [event, data] pairs. */
export function parseSse(text: string): Array<[string, unknown]> {
  const out: Array<[string, unknown]> = [];
  for (const block of text.split("\n\n")) {
    const ev = /^event: (.*)$/m.exec(block)?.[1];
    const data = /^data: (.*)$/m.exec(block)?.[1];
    if (ev) out.push([ev, data ? JSON.parse(data) : null]);
  }
  return out;
}

async function main(): Promise<void> {
  // Parsed here, not at module load, so other benches can import CORPUS / QUERIES.
  const { values } = parseArgs({
    options: {
      json: { type: "string" },
      only: { type: "string" },
      "max-hops": { type: "string" },
    },
  });
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) throw new Error("DATABASE_URL is required");
  const maxHops = values["max-hops"] ? Number(values["max-hops"]) : undefined;
  const only = values.only ? new Set(values.only.split(",")) : null;

  const tenant = randomUUID();
  const { token, entry } = newApiKey(tenant, "recall-bench");
  const pool = new pg.Pool({ connectionString: dbUrl, max: 4 });
  const embedder = embedderFromEnv();
  const chat = chatFromEnv();
  const app = buildServer(
    {
      tx: poolTx(pool),
      embedder,
      chat,
      maxAnswerTokens: 256,
      authenticate: bearerAuth(parseApiKeys(entry)),
      dbRole: process.env.ZG_DB_ROLE ?? "zg_api",
    },
    { logger: false },
  );
  const auth = { authorization: `Bearer ${token}` };

  const constitution = new Set(
    (
      await pool.query<{ id: string }>("SELECT id::text FROM atomic_notes WHERE tenant_id = $1", [
        SYSTEM_TENANT,
      ])
    ).rows.map((r) => r.id),
  );

  console.log(`tenant ${tenant}  embedder ${embedder.model}  chat ${chat.model}`);
  const ids = new Map<string, string>();
  let edges = 0;
  for (const [key, note] of Object.entries(CORPUS)) {
    const r = await app.inject({
      method: "POST",
      url: "/v1/memories/ingest",
      headers: auth,
      payload: { content: note.content, initial_tags: note.tags },
    });
    if (r.statusCode !== 201) throw new Error(`ingest ${key}: ${r.statusCode} ${r.body}`);
    const j = r.json() as { note_id: string; edges_created: unknown[] };
    ids.set(j.note_id, key);
    edges += j.edges_created.length;
  }
  console.log(`ingested ${ids.size} notes, ${edges} edges`);

  const results: QueryResult[] = [];
  for (const q of QUERIES) {
    if (only && !only.has(q.kind)) continue;
    const t0 = performance.now();
    const r = await app.inject({
      method: "POST",
      url: "/v1/memories/recall",
      headers: auth,
      payload: { query: q.query, ...(maxHops ? { max_hops: maxHops } : {}) },
    });
    const total = Math.round(performance.now() - t0);
    const events = parseSse(r.body);
    const trace = (events.find(([e]) => e === "traversal_trace")?.[1] ?? {}) as Record<
      string,
      number
    >;
    const done = (events.find(([e]) => e === "complete")?.[1] ?? {}) as {
      context_note_ids?: string[];
      citation_ids?: string[];
      finish_reason?: string;
      ttft_ms?: number;
    };
    const answer = events
      .filter(([e]) => e === "delta")
      .map(([, d]) => (d as { token: string }).token)
      .join("")
      .trim();
    const ctx = done.context_note_ids ?? [];
    const ctxKeys = new Set(ctx.map((id) => ids.get(id)).filter(Boolean));
    const missing = q.needs.filter((k) => !ctxKeys.has(k));
    const finish = done.finish_reason ?? "unknown";
    const answerHit =
      q.expect === null
        ? finish === "no_context" || REFUSAL.test(answer)
        : answer.toLowerCase().includes(q.expect);
    const res: QueryResult = {
      kind: q.kind,
      query: q.query,
      ok: missing.length === 0 && answerHit,
      retrieval_hit: missing.length === 0,
      missing,
      answer_hit: answerHit,
      anchors: trace.anchors_identified ?? 0,
      traversed_nodes: trace.traversed_nodes ?? 0,
      context_notes: ctx.length,
      constitution_in_context: ctx.filter((id) => constitution.has(id)).length,
      cited: done.citation_ids?.length ?? 0,
      finish_reason: finish,
      ttft_ms: done.ttft_ms ?? null,
      total_ms: total,
      answer: answer.slice(0, 300),
    };
    results.push(res);
    console.log(
      `${res.ok ? "PASS" : "FAIL"} [${q.kind}] ${q.query}\n` +
        `     retrieval=${res.retrieval_hit ? "hit" : `miss(${missing.join(",")})`} answer=${res.answer_hit ? "hit" : "miss"}` +
        ` walk=${res.traversed_nodes} ctx=${res.context_notes} constitution=${res.constitution_in_context}` +
        ` cited=${res.cited} ${res.finish_reason} ${res.total_ms}ms`,
    );
  }

  const byKind: Record<string, { n: number; ok: number; retrieval: number; answer: number }> = {};
  for (const r of results) {
    const k = byKind[r.kind] ?? { n: 0, ok: 0, retrieval: 0, answer: 0 };
    byKind[r.kind] = k;
    k.n++;
    k.ok += Number(r.ok);
    k.retrieval += Number(r.retrieval_hit);
    k.answer += Number(r.answer_hit);
  }
  const answered = results.filter((r) => r.finish_reason !== "no_context");
  const summary = {
    tenant,
    embedder: embedder.model,
    chat: chat.model,
    notes: ids.size,
    edges,
    queries: results.length,
    passed: results.filter((r) => r.ok).length,
    by_kind: byKind,
    walked_queries: results.filter((r) => r.traversed_nodes > 0).length,
    constitution_slots: results.reduce((s, r) => s + r.constitution_in_context, 0),
    context_slots: results.reduce((s, r) => s + r.context_notes, 0),
    citation_rate: answered.length
      ? answered.filter((r) => r.cited > 0).length / answered.length
      : 0,
  };
  console.log("\nsummary", JSON.stringify(summary, null, 2));
  if (values.json)
    await writeFile(values.json, `${JSON.stringify({ summary, results }, null, 2)}\n`);

  await app.close();
  await pool.end();
}

if (import.meta.main) await main();
