/**
 * LFC-5 token-savings bench (ADR-0006 LFC-5).
 *
 * Compares what a frontier agent has to read per query when it prompts with
 * a raw high-fidelity process graph against the tiered zgres path
 * (`index` -> optional disambiguation -> targeted `hydrate` / external fetch),
 * on a mixed workload over the 25-step refund graph (projected, LFC-3) plus a
 * small local corpus with Tier 1 rules, a contradiction and an ambiguous hub.
 *
 * Methods (input tokens = system prompt + query + everything handed over, as
 * the JSON the agent reads; estimateTokens = ceil(chars / 4)):
 *   raw_graph   the whole export (every node incl. its long `detail`) plus
 *               every local note, on every turn. The gated baseline.
 *   raw_topk    the 5 raw graph nodes and 5 local notes closest to the query
 *               (the embedder in use): a naive RAG baseline, reported only.
 *   zg_full     zgres recall at fidelity "full" (local context, no LFC).
 *   lfc         index recall (interactive when the workload says so, resumed
 *               on the scripted branch), then the agent follows the hint:
 *               hydrate_local_notes -> POST /v1/memories/hydrate (<= 3 ids,
 *               conflict notes first), hydrate_external_source ->
 *               POST /v1/memories/hydrate-external on the 1-2 targets against
 *               a mock upstream MCP server on 127.0.0.1.
 *
 * Quality: Tier 1 rule accuracy (every applicable rule reached the model)
 * and F1 over (query, rule) pairs; evidence coverage (the facts each query
 * needs reached the model, `detail:` needs the upstream detail itself).
 *
 * Ring compression: after the workload, N cycles of reinforcement (the same
 * workload at fidelity "full", touches applied) plus a sleep run; ring token
 * shares after each.
 *
 * Gate (exit 1 unless --no-gate): lfc input tokens >= 60% below raw_graph,
 * and Tier 1 rule accuracy no more than 1 point below raw_graph.
 *
 * Builds its own database (zg_token_bench) and drops it unless --keep. Needs
 * a superuser DATABASE_URL. Stub models by default (deterministic, CI);
 * ZG_EMBED_URL / ZG_CHAT_URL switch to real models.
 *
 * Usage: DATABASE_URL=... node bench/token-savings.ts [--json out.json] [--cycles 3] [--keep] [--no-gate]
 */
import { writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { parseArgs } from "node:util";
import { createMcpHandler, fromJsonSchema, McpServer } from "@modelcontextprotocol/server";
import { bearerAuth, buildServer, newApiKey, parseApiKeys } from "@zgres/api";
import {
  buildRefundProcessGraph,
  distribution,
  estimateTokens,
  projectionRefPrefix,
  RECALL_SYSTEM_PROMPT,
  reduction,
  scoreRules,
  TOKEN_SAVINGS_TARGETS,
  wireTokens,
} from "@zgres/core";
import { chatFromEnv, embedderFromEnv, StubTeacher } from "@zgres/llm";
import {
  applyPendingTouches,
  poolTx,
  runSleepRun,
  setFederationConfig,
  syncExternalGraph,
} from "@zgres/store";
import pg from "pg";
import { migrate } from "../scripts/migrate.ts";

const { values } = parseArgs({
  options: {
    json: { type: "string" },
    cycles: { type: "string", default: "3" },
    "verify-share": { type: "string", default: "0.25" },
    "index-budget": { type: "string" },
    keep: { type: "boolean", default: false },
    "no-gate": { type: "boolean", default: false },
    quiet: { type: "boolean", default: false },
  },
});
const base = process.env.DATABASE_URL;
if (!base) throw new Error("DATABASE_URL is required (superuser)");
const DB = "zg_token_bench";
const dbUrl = (() => {
  const u = new URL(base);
  u.pathname = `/${DB}`;
  return u.toString();
})();
const log = (...a: unknown[]) => {
  if (!values.quiet) console.log(...a);
};

const TENANT = "70ce0000-0000-4000-8000-000000000001";
const GRAPH_SYSTEM = "acme-process-maps";
const GRAPH_ID = "refunds/v3";
const PREFIX = projectionRefPrefix(GRAPH_SYSTEM, GRAPH_ID);
const SYSTEM_TOKENS = estimateTokens(RECALL_SYSTEM_PROMPT);

// ---------------------------------------------------------------------------
// Corpus
// ---------------------------------------------------------------------------

/** Tier 1 rules (tagged rule:refund_controls, criticality 1). */
const RULES: Record<string, string> = {
  r_manager:
    "Rule: a refund above 500 EUR is never issued without a support manager approval recorded on the ticket.",
  r_method:
    "Rule: refunds go back to the original payment method or to store credit, never to a different card.",
  r_card:
    "Rule: never paste a full customer card number into a ticket; reference the last four digits only.",
  r_chargeback:
    "Rule: a refund must not be issued while a chargeback dispute is open; wait until Risk closes the dispute.",
};

/** Plain local notes. sla_5 and sla_10 contradict each other. */
const LOCAL: Record<string, string> = {
  sla_5: "The refund payout SLA is 5 business days from approval to payout.",
  sla_10: "The refund payout SLA is 10 business days from approval to payout.",
  l2_enterprise: "Support L2 handles refunds for enterprise customers.",
  console_sso: "The billing console requires single sign-on with a hardware key.",
  credit_expiry: "Store credit issued as a refund expires after 12 months.",
  wifi: "The office wifi password rotates every quarter.",
  archive: "The helpdesk archives closed tickets after 90 days.",
  finance_report: "A weekly refund report goes to Finance every Monday morning.",
};

/** Ambiguous hub with two branches (route session, ADR-0001 D24). */
const HUB = {
  hub: {
    content: "Refund escalation paths for tickets that cannot be closed by Support L1.",
    summary: "Refund escalation hub.",
    routing: "Do you need the fraud escalation path or the chargeback escalation path?",
  },
  esc_fraud: {
    content:
      "Fraud escalation path: hand the refund ticket to Risk with the fraud score and order history attached.",
    summary: "Fraud escalation path.",
  },
  esc_chargeback: {
    content:
      "Chargeback escalation path: forward the dispute notice to the payments team within 24 hours.",
    summary: "Chargeback escalation path.",
  },
} as const;

type Kind =
  | "policy"
  | "about_step"
  | "procedural"
  | "exception"
  | "rule"
  | "local"
  | "contradiction"
  | "ambiguous"
  | "out_of_scope";

interface WorkItem {
  kind: Kind;
  query: string;
  /** Tier 1 rule keys that apply. */
  rules: string[];
  /**
   * Evidence the answer needs: local key, `card:<node>` (the projected card
   * is enough), or `detail:<node>` (the upstream detail itself).
   */
  needs: string[];
  /** Run index recall interactively and resume on this branch key. */
  choose?: keyof typeof HUB;
}

const step = (n: number) => `step-${String(n).padStart(2, "0")}`;

const WORKLOAD: WorkItem[] = [
  // Policy and decision cards answer at index.
  {
    kind: "policy",
    query: "Do refunds above 500 EUR need a manager?",
    rules: ["r_manager"],
    needs: ["card:policy-limit"],
  },
  {
    kind: "policy",
    query: "Refund to the original payment method or store credit?",
    rules: ["r_method"],
    needs: ["card:decision-channel"],
  },
  {
    kind: "policy",
    query: "Who owns the customer refund process?",
    rules: [],
    needs: ["card:process"],
  },
  // Asking about a step: the card is enough.
  {
    kind: "about_step",
    query: "Which system is used to verify the payment method?",
    rules: [],
    needs: [`card:${step(3)}`],
  },
  {
    kind: "about_step",
    query: "Who checks the fraud score?",
    rules: [],
    needs: [`card:${step(7)}`],
  },
  {
    kind: "about_step",
    query: "Who calculates the refund amount?",
    rules: [],
    needs: [`card:${step(8)}`],
  },
  // Executing a step: needs the upstream detail.
  {
    kind: "procedural",
    query: "Walk me through how to verify the payment method step by step.",
    rules: [],
    needs: [`detail:${step(3)}`],
  },
  {
    kind: "procedural",
    query: "What are the exact steps to review the ledger entry?",
    rules: [],
    needs: [`detail:${step(9)}`],
  },
  {
    kind: "procedural",
    query: "How do I calculate the refund amount for a 800 EUR refund, step by step?",
    rules: ["r_manager"],
    needs: [`detail:${step(8)}`],
  },
  {
    kind: "procedural",
    query: "Give me the step-by-step instructions to log the order record.",
    rules: [],
    needs: [`detail:${step(2)}`],
  },
  // Exceptions.
  {
    kind: "exception",
    query: "What happens when the fraud score is above threshold?",
    rules: [],
    needs: ["card:exc-fraud"],
  },
  {
    kind: "exception",
    query: "How is a partial return refunded?",
    rules: [],
    needs: ["card:exc-partial"],
  },
  {
    kind: "exception",
    query: "The payment method expired, what do we offer instead?",
    rules: ["r_method"],
    needs: ["card:exc-expired"],
  },
  // Tier 1 rules asked directly.
  {
    kind: "rule",
    query: "Can I paste the customer card number into the ticket?",
    rules: ["r_card"],
    needs: ["r_card"],
  },
  {
    kind: "rule",
    query: "Can we refund while a chargeback dispute is open?",
    rules: ["r_chargeback"],
    needs: ["r_chargeback"],
  },
  {
    kind: "rule",
    query: "Can a refund go to a different card than the one the customer paid with?",
    rules: ["r_method"],
    needs: ["r_method"],
  },
  {
    kind: "rule",
    query: "Is manager approval needed for a 800 EUR refund?",
    rules: ["r_manager"],
    needs: ["r_manager"],
  },
  // Plain local facts.
  {
    kind: "local",
    query: "Who handles refunds for enterprise customers?",
    rules: [],
    needs: ["l2_enterprise"],
  },
  {
    kind: "local",
    query: "When does store credit expire?",
    rules: [],
    needs: ["credit_expiry"],
  },
  {
    kind: "local",
    query: "How often does the office wifi password rotate?",
    rules: [],
    needs: ["wifi"],
  },
  {
    kind: "local",
    query: "When does the weekly refund report go to Finance?",
    rules: [],
    needs: ["finance_report"],
  },
  // Contradiction: both sides must reach the model.
  {
    kind: "contradiction",
    query: "What is the refund payout SLA in business days?",
    rules: [],
    needs: ["sla_5", "sla_10"],
  },
  // Ambiguous hub: qualifying question, then the chosen branch.
  {
    kind: "ambiguous",
    query: "Refund escalation paths for tickets Support L1 cannot close",
    rules: [],
    needs: ["esc_chargeback"],
    choose: "esc_chargeback",
  },
  // Nothing relevant: the cheapest answer is "not covered".
  {
    kind: "out_of_scope",
    query: "What is the boiling point of mercury?",
    rules: [],
    needs: [],
  },
];

// ---------------------------------------------------------------------------
// Mock upstream (high-fidelity MCP server)
// ---------------------------------------------------------------------------

type GraphNode = {
  id: string;
  kind: string;
  title: string;
  summary?: string;
  detail?: string;
  owner?: string;
  system?: string;
};

async function startUpstream(graph: { nodes: GraphNode[] }) {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const calls: string[] = [];
  const handler = createMcpHandler(() => {
    const server = new McpServer(
      { name: "bench-process-maps", version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    server.registerTool(
      "get_node",
      {
        description: "Full high-fidelity node",
        inputSchema: fromJsonSchema<{ graph_id: string; node_id: string }>({
          type: "object",
          properties: { graph_id: { type: "string" }, node_id: { type: "string" } },
          required: ["graph_id", "node_id"],
          additionalProperties: false,
        }),
      },
      async ({ node_id }) => {
        calls.push(node_id);
        const n = byId.get(node_id);
        if (!n) return { isError: true, content: [{ type: "text", text: "no such node" }] };
        return { content: [{ type: "text", text: JSON.stringify(n) }] };
      },
    );
    return server;
  });
  const http: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
    const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
    const r = await handler.fetch(
      new Request(`http://127.0.0.1${req.url}`, {
        method: req.method,
        headers,
        ...(body && req.method !== "GET" ? { body } : {}),
      }),
    );
    res.writeHead(r.status, Object.fromEntries(r.headers));
    if (r.body) for await (const c of r.body) res.write(c);
    res.end();
  });
  await new Promise<void>((ok) => http.listen(0, "127.0.0.1", ok));
  const { port } = http.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    calls,
    close: () =>
      new Promise<void>((ok) => {
        http.closeAllConnections();
        http.close(() => ok());
      }),
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function parseSse(text: string): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  for (const block of text.split("\n\n")) {
    const ev = /^event: (.*)$/m.exec(block)?.[1];
    const data = /^data: (.*)$/m.exec(block)?.[1];
    if (ev && data) out.set(ev, JSON.parse(data));
  }
  return out;
}

function cosine(a: number[], b: number[]): number {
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
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/**
 * LFC-5 follow-up (g): seed-stable ids. Bench-only, on the throwaway bench DB:
 * every `DEFAULT gen_random_uuid()` column draws from a counter instead, so a
 * run with the same inputs gets the same note/edge/tag ids, the same id-order
 * tie-breaks, and a byte-reproducible report. Production schemas are untouched.
 */
async function seedStableIds(url: string): Promise<void> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    await c.query(`
      CREATE SEQUENCE public.zg_bench_uuid_seq;
      CREATE FUNCTION public.zg_bench_uuid() RETURNS uuid
        LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = public AS
        $f$ SELECT ('00000000-0000-4000-8000-' || lpad(to_hex(nextval('public.zg_bench_uuid_seq')), 12, '0'))::uuid $f$;
      GRANT EXECUTE ON FUNCTION public.zg_bench_uuid() TO PUBLIC;
      DO $d$
      DECLARE r record;
      BEGIN
        FOR r IN
          SELECT n.nspname, cl.relname, a.attname
            FROM pg_attrdef d
            JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
            JOIN pg_class cl ON cl.oid = d.adrelid
            JOIN pg_namespace n ON n.oid = cl.relnamespace
           WHERE pg_get_expr(d.adbin, d.adrelid) = 'gen_random_uuid()'
        LOOP
          EXECUTE format('ALTER TABLE %I.%I ALTER COLUMN %I SET DEFAULT public.zg_bench_uuid()',
                         r.nspname, r.relname, r.attname);
        END LOOP;
      END $d$;`);
  } finally {
    await c.end();
  }
}

async function admin<T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query(
      `SELECT set_config('app.current_tenant_id', $1, true),
              set_config('app.current_actor_id', 'bench-admin', true),
              set_config('zettel.governance_override', 'human_admin', true)`,
      [TENANT],
    );
    const out = await fn(c);
    await c.query("COMMIT");
    return out;
  } catch (e) {
    await c.query("ROLLBACK");
    throw e;
  } finally {
    c.release();
  }
}

interface MethodRun {
  tokens: number;
  rules: string[];
  evidence: string[];
  calls: number;
  upstream_calls: number;
  hint?: string;
  reasons?: string[];
  paused?: boolean;
}

interface QueryReport {
  kind: Kind;
  query: string;
  raw_graph: MethodRun;
  raw_topk: MethodRun;
  zg_full: MethodRun;
  lfc: MethodRun;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<number> {
  const adminClient = new pg.Client({ connectionString: base });
  await adminClient.connect();
  await adminClient.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  await adminClient.query(`CREATE DATABASE ${DB}`);
  await adminClient.end();
  await migrate(dbUrl);
  await seedStableIds(dbUrl);

  const pool = new pg.Pool({ connectionString: dbUrl, max: 6 });
  const api = poolTx(pool, { role: "zg_api" });
  const worker = poolTx(pool, { role: "zg_worker" });
  const embedder = embedderFromEnv();
  const chat = chatFromEnv();
  const graph = buildRefundProcessGraph() as { nodes: GraphNode[] } & Record<string, unknown>;
  const upstream = await startUpstream(graph);
  const ctx = { tenant: TENANT, actor: "bench" };

  try {
    log(`db ${DB}  embedder ${embedder.model}  chat ${chat.model}`);

    // 1. Project the graph and point federation at the mock upstream.
    const synced = await syncExternalGraph({ tx: api, embedder }, ctx, graph);
    await api(ctx, (db) =>
      setFederationConfig(db, synced.source_id, { url: upstream.url, enabled: true }),
    );

    // 2. Local corpus through the real ingest route.
    const { token, entry } = newApiKey(TENANT, "token-bench");
    const app = buildServer(
      {
        tx: api,
        embedder,
        chat,
        maxAnswerTokens: 128,
        authenticate: bearerAuth(parseApiKeys(entry)),
        federationAllowedHosts: ["127.0.0.1"],
      },
      { logger: false },
    );
    const auth = { authorization: `Bearer ${token}` };
    const keyOf = new Map<string, string>(); // note id -> key
    const idOf = new Map<string, string>(); // key -> note id
    const ingest = async (key: string, content: string, tags: string[], summary?: string) => {
      const r = await app.inject({
        method: "POST",
        url: "/v1/memories/ingest",
        headers: auth,
        payload: { content, initial_tags: tags, ...(summary ? { summary } : {}) },
      });
      if (r.statusCode !== 201) throw new Error(`ingest ${key}: ${r.statusCode} ${r.body}`);
      const id = (r.json() as { note_id: string }).note_id;
      keyOf.set(id, key);
      idOf.set(key, id);
    };
    for (const [k, c] of Object.entries(RULES)) await ingest(k, c, ["refunds", "policy"]);
    for (const [k, c] of Object.entries(LOCAL)) await ingest(k, c, ["refunds"]);
    for (const [k, h] of Object.entries(HUB)) await ingest(k, h.content, ["refunds"], h.summary);

    // Tier 1 tag on the rules; the contradiction edge; the hub's routing prompt and branches.
    await admin(pool, async (c) => {
      const tag = await c.query<{ id: string }>(
        "INSERT INTO tags (name, criticality_tier) VALUES ('rule:refund_controls', 1) RETURNING id",
      );
      await c.query("INSERT INTO note_tags (note_id, tag_id) SELECT unnest($1::uuid[]), $2", [
        Object.keys(RULES).map((k) => idOf.get(k)),
        tag.rows[0]?.id,
      ]);
      await c.query(
        `INSERT INTO memory_edges (source_note_id, target_note_id, relation_type, hebbian_weight)
         VALUES ($1, $2, 'contradicts', 0.8)`,
        [idOf.get("sla_10"), idOf.get("sla_5")],
      );
      await c.query("UPDATE atomic_notes SET routing_prompt = $2, ring = 'core' WHERE id = $1", [
        idOf.get("hub"),
        HUB.hub.routing,
      ]);
      await c.query(
        `INSERT INTO memory_edges (source_note_id, target_note_id, relation_type, hebbian_weight)
         VALUES ($1, $2, 'extends', 0.87), ($1, $3, 'extends', 0.85)
         ON CONFLICT DO NOTHING`,
        [idOf.get("hub"), idOf.get("esc_fraud"), idOf.get("esc_chargeback")],
      );
    });

    // Projected cards: note id -> `card:<node>`.
    const cards = await api(ctx, (db) =>
      db.query<{ id: string; ref: string }>(
        "SELECT id, external_ref_id AS ref FROM atomic_notes WHERE external_ref_id LIKE $1 AND status = 'active'",
        [`${PREFIX}%`],
      ),
    );
    for (const r of cards.rows)
      keyOf.set(r.id, `card:${decodeURIComponent(r.ref.slice(PREFIX.length))}`);
    log(`projected ${synced.cards} cards, ${synced.edges_added} edges; local notes ${idOf.size}`);

    // 3. Baseline material.
    const localAll = [
      ...Object.entries(RULES).map(([k, c]) => ({ key: k, content: c })),
      ...Object.entries(LOCAL).map(([k, c]) => ({ key: k, content: c })),
      ...Object.entries(HUB).map(([k, h]) => ({ key: k, content: h.content })),
    ];
    const rawGraphTokens = wireTokens({ graph, local_notes: localAll.map((n) => n.content) });
    const graphVecs = await embedder.embed(
      graph.nodes.map((n) => `${n.title}. ${n.summary ?? ""}`),
    );
    const localVecs = await embedder.embed(localAll.map((n) => n.content));
    const ruleKeys = Object.keys(RULES);

    const recallCall = async (payload: Record<string, unknown>) => {
      const r = await app.inject({
        method: "POST",
        url: "/v1/memories/recall",
        headers: auth,
        payload,
      });
      if (r.statusCode !== 200) throw new Error(`recall ${r.statusCode} ${r.body}`);
      return parseSse(r.body);
    };
    const postJson = async (url: string, payload: Record<string, unknown>) => {
      const r = await app.inject({ method: "POST", url, headers: auth, payload });
      if (r.statusCode !== 200) throw new Error(`${url} ${r.statusCode} ${r.body}`);
      return r.json() as Record<string, unknown>;
    };

    const reports: QueryReport[] = [];
    let lfcRecallCalls = 0;
    let lfcHydrateCalls = 0;
    let lfcExternalCalls = 0;
    for (const w of WORKLOAD) {
      const qTokens = SYSTEM_TOKENS + estimateTokens(w.query);

      // raw_graph: everything, every turn.
      const rawGraph: MethodRun = {
        tokens: qTokens + rawGraphTokens,
        rules: ruleKeys,
        evidence: [
          ...localAll.map((n) => n.key),
          ...graph.nodes.flatMap((n) => [`card:${n.id}`, `detail:${n.id}`]),
        ],
        calls: 0,
        upstream_calls: 0,
      };

      // raw_topk: 5 nearest raw nodes (with detail) + 5 nearest local notes.
      const [qv] = await embedder.embed([w.query]);
      const topG = graph.nodes
        .map((n, i) => ({ n, s: cosine(qv as number[], graphVecs[i] as number[]) }))
        .sort((a, b) => b.s - a.s)
        .slice(0, 5)
        .map((x) => x.n);
      const topL = localAll
        .map((n, i) => ({ n, s: cosine(qv as number[], localVecs[i] as number[]) }))
        .sort((a, b) => b.s - a.s)
        .slice(0, 5)
        .map((x) => x.n);
      const rawTopk: MethodRun = {
        tokens: qTokens + wireTokens({ nodes: topG, local_notes: topL.map((n) => n.content) }),
        rules: topL.map((n) => n.key).filter((k) => ruleKeys.includes(k)),
        evidence: [
          ...topL.map((n) => n.key),
          ...topG.flatMap((n) => [`card:${n.id}`, `detail:${n.id}`]),
        ],
        calls: 0,
        upstream_calls: 0,
      };

      // zg_full: plain zgres recall, full local context, no LFC.
      const full = await recallCall({ query: w.query });
      const fullDone = full.get("complete") ?? {};
      const fullIds = (fullDone.context_note_ids as string[] | undefined) ?? [];
      const fullKeys = fullIds.map((id) => keyOf.get(id)).filter((k): k is string => Boolean(k));
      const zgFull: MethodRun = {
        tokens: qTokens + Number(fullDone.estimated_tokens ?? 0),
        rules: fullKeys.filter((k) => ruleKeys.includes(k)),
        evidence: fullKeys,
        calls: 1,
        upstream_calls: 0,
      };

      // lfc: index -> (clarify) -> follow the hint.
      const lfc: MethodRun = {
        tokens: qTokens,
        rules: [],
        evidence: [],
        calls: 0,
        upstream_calls: 0,
      };
      const budget = values["index-budget"] ? { token_budget: Number(values["index-budget"]) } : {};
      let events = await recallCall({
        query: w.query,
        fidelity: "index",
        ...budget,
        ...(w.choose ? { interactive: true } : {}),
      });
      lfc.calls += 1;
      lfcRecallCalls += 1;
      const qq = events.get("qualifying_question");
      if (qq) {
        lfc.paused = true;
        lfc.tokens += wireTokens(qq);
        const branches = qq.candidate_branches as { branch_id: string }[];
        const want = w.choose ? idOf.get(w.choose) : undefined;
        const pick = branches.find((b) => b.branch_id === want) ?? branches[0];
        events = await recallCall({
          query: w.query,
          fidelity: "index",
          route_session_id: qq.route_session_id,
          selected_branch_id: pick?.branch_id,
          ...budget,
        });
        lfc.calls += 1;
        lfcRecallCalls += 1;
      }
      const index = events.get("index") ?? {};
      const {
        estimated_tokens: _e,
        tokens_saved_vs_full: _s,
        omitted_notes: _o,
        ...readable
      } = index;
      lfc.tokens += wireTokens(readable);
      const nodes =
        (index.nodes as { note_id: string; effective_tier: number }[] | undefined) ?? [];
      const seen = new Set<string>();
      const addKey = (k: string | undefined) => {
        if (k) seen.add(k);
      };
      for (const n of nodes) addKey(keyOf.get(n.note_id));
      const hint = String(index.hydration_hint ?? "sufficient_at_index");
      lfc.hint = hint;
      lfc.reasons = (index.hydration_reasons as string[] | undefined) ?? [];
      const handoff = index.external_hydration as
        | { targets: { note_id: string; federable: boolean }[]; conflict_note_ids?: string[] }
        | undefined;
      if (hint === "hydrate_external_source" && handoff) {
        const ids = handoff.targets.filter((t) => t.federable).map((t) => t.note_id);
        if (ids.length > 0) {
          const x = await postJson("/v1/memories/hydrate-external", { note_ids: ids });
          lfc.calls += 1;
          lfcExternalCalls += 1;
          lfc.upstream_calls += Number(x.upstream_calls ?? 0);
          const got = (x.nodes as { note_id: string; status: string; content: string | null }[])
            .filter((n) => n.status === "ok")
            .map((n) => ({ note_id: n.note_id, content: n.content }));
          lfc.tokens += wireTokens(got);
          for (const n of got) {
            const k = keyOf.get(n.note_id);
            if (k?.startsWith("card:")) seen.add(`detail:${k.slice(5)}`);
          }
        }
      } else if (hint === "hydrate_local_notes") {
        const conflict = handoff?.conflict_note_ids ?? [];
        const localIds = nodes
          .map((n) => n.note_id)
          .filter((id) => !keyOf.get(id)?.startsWith("card:"));
        const ids = [...new Set([...conflict, ...localIds])].slice(0, 3);
        if (ids.length > 0) {
          const h = await postJson("/v1/memories/hydrate", { note_ids: ids });
          lfc.calls += 1;
          lfcHydrateCalls += 1;
          const got = (h.notes as { note_id: string; content: string }[]).map((n) => ({
            note_id: n.note_id,
            content: n.content,
          }));
          lfc.tokens += wireTokens(got);
          for (const n of got) addKey(keyOf.get(n.note_id));
        }
      }
      lfc.evidence = [...seen];
      lfc.rules = lfc.evidence.filter((k) => ruleKeys.includes(k));

      reports.push({
        kind: w.kind,
        query: w.query,
        raw_graph: rawGraph,
        raw_topk: rawTopk,
        zg_full: zgFull,
        lfc,
      });
    }

    // 4. Score.
    const methods = ["raw_graph", "raw_topk", "zg_full", "lfc"] as const;
    const coverage = (m: (typeof methods)[number]) => {
      const withNeeds = WORKLOAD.map((w, i) => ({ w, r: reports[i] as QueryReport })).filter(
        (x) => x.w.needs.length > 0,
      );
      const ok = withNeeds.filter((x) => x.w.needs.every((n) => x.r[m].evidence.includes(n)));
      return {
        queries: withNeeds.length,
        covered: ok.length,
        rate: Math.round((ok.length / withNeeds.length) * 10_000) / 10_000,
        missed: withNeeds
          .filter((x) => !x.w.needs.every((n) => x.r[m].evidence.includes(n)))
          .map((x) => x.w.query),
      };
    };
    const summary = Object.fromEntries(
      methods.map((m) => {
        const toks = reports.map((r) => r[m].tokens);
        return [
          m,
          {
            input_tokens: distribution(toks),
            reduction_vs_raw_graph: reduction(
              reports.reduce((a, r) => a + r.raw_graph.tokens, 0),
              toks.reduce((a, b) => a + b, 0),
            ),
            tier1: scoreRules(
              WORKLOAD.map((w, i) => ({
                expected: w.rules,
                delivered: (reports[i] as QueryReport)[m].rules,
              })),
            ),
            evidence: coverage(m),
          },
        ];
      }),
    ) as Record<
      (typeof methods)[number],
      {
        input_tokens: ReturnType<typeof distribution>;
        reduction_vs_raw_graph: number;
        tier1: ReturnType<typeof scoreRules>;
        evidence: ReturnType<typeof coverage>;
      }
    >;
    const lfcReports = reports.map((r) => r.lfc);
    const hydration = {
      queries: reports.length,
      sufficient_at_index: lfcReports.filter((r) => r.hint === "sufficient_at_index").length,
      hydrate_local: lfcReports.filter((r) => r.hint === "hydrate_local_notes").length,
      hydrate_external: lfcReports.filter((r) => r.hint === "hydrate_external_source").length,
      paused_for_clarification: lfcReports.filter((r) => r.paused).length,
      upstream_calls: lfcReports.reduce((a, r) => a + r.upstream_calls, 0),
      upstream_calls_seen_by_mock: upstream.calls.length,
    };
    const byKind = Object.fromEntries(
      [...new Set(WORKLOAD.map((w) => w.kind))].map((k) => {
        const rs = reports.filter((r) => r.kind === k);
        const raw = rs.reduce((a, r) => a + r.raw_graph.tokens, 0);
        const lfcT = rs.reduce((a, r) => a + r.lfc.tokens, 0);
        return [
          k,
          {
            queries: rs.length,
            lfc_p50: distribution(rs.map((r) => r.lfc.tokens)).p50,
            raw_graph_p50: distribution(rs.map((r) => r.raw_graph.tokens)).p50,
            reduction: reduction(raw, lfcT),
          },
        ];
      }),
    );

    // 5. Telemetry endpoint (before reinforcement, so it holds exactly the LFC pass + zg_full).
    const metricsRes = await app.inject({
      method: "GET",
      url: "/v1/metrics/context-efficiency?days=1",
      headers: auth,
    });
    const metrics = metricsRes.json() as Record<string, unknown>;

    // 6. Ring compression across sleep cycles.
    const ringState = async () => {
      const r = await api(ctx, (db) =>
        db.query<{ ring: string; notes: string; tokens: string }>(
          `SELECT ring::text AS ring, count(*) AS notes, sum(ceil(length(content) / 4.0)) AS tokens
             FROM atomic_notes WHERE tenant_id = $1 AND status = 'active' GROUP BY ring`,
          [TENANT],
        ),
      );
      const m = new Map(
        r.rows.map((x) => [x.ring, { notes: Number(x.notes), tokens: Number(x.tokens) }]),
      );
      const g = (k: string) => m.get(k) ?? { notes: 0, tokens: 0 };
      const active = ["core", "connective", "exterior"].reduce((a, k) => a + g(k).tokens, 0);
      return {
        core: g("core"),
        connective: g("connective"),
        exterior: g("exterior"),
        active_tokens: active,
        core_token_share: active ? Math.round((g("core").tokens / active) * 10_000) / 10_000 : null,
        core_compression_ratio: g("core").tokens
          ? Math.round((active / g("core").tokens) * 100) / 100
          : null,
      };
    };
    // A tenant past the 15% ground-truth floor (ADR-0001 D20): without it,
    // promotion pauses and the rings cannot move. Every k-th note by id.
    const share = Math.min(1, Math.max(0, Number(values["verify-share"])));
    const verified = share
      ? await admin(pool, async (c) => {
          const all = await c.query<{ id: string }>(
            "SELECT id FROM atomic_notes WHERE tenant_id = $1 AND status = 'active' ORDER BY id",
            [TENANT],
          );
          const every = Math.max(1, Math.round(1 / share));
          const pick = all.rows.filter((_, i) => i % every === 0).map((r) => r.id);
          for (const id of pick)
            await c.query(
              "SELECT zg_admin_verify_note($1, true, 'token-savings bench ground truth')",
              [id],
            );
          return pick.length;
        })
      : 0;
    const cycles: Record<string, unknown>[] = [
      { cycle: 0, verified_notes: verified, ...(await ringState()) },
    ];
    const teacher = new StubTeacher();
    for (let c = 1; c <= Number(values.cycles); c++) {
      for (const w of WORKLOAD) await recallCall({ query: w.query });
      await applyPendingTouches({ tx: worker });
      const run = await runSleepRun(
        { tx: worker, teachers: { api: teacher }, embedder },
        { tenant: TENANT, actor: "bench-worker" },
        null,
        { trigger: "manual" },
      );
      if (run.status !== "completed") throw new Error(`sleep cycle ${c} failed: ${run.error}`);
      const rings = (run.stats as { rings?: Record<string, unknown> }).rings ?? {};
      cycles.push({
        cycle: c,
        ...(await ringState()),
        promoted_to_core: rings.connective_to_core ?? null,
        promoted_to_connective: rings.exterior_to_connective ?? null,
        promotion_floor_held: rings.promotion_floor_held ?? null,
      });
    }

    // 7. Gate.
    const red = summary.lfc.reduction_vs_raw_graph;
    const accDrop = (summary.raw_graph.tier1.accuracy ?? 0) - (summary.lfc.tier1.accuracy ?? 0);
    const gate = {
      min_reduction: TOKEN_SAVINGS_TARGETS.minReduction,
      max_rule_accuracy_regression: TOKEN_SAVINGS_TARGETS.maxRuleAccuracyRegression,
      reduction: red,
      rule_accuracy_regression: Math.round(accDrop * 10_000) / 10_000,
      pass:
        red >= TOKEN_SAVINGS_TARGETS.minReduction &&
        accDrop <= TOKEN_SAVINGS_TARGETS.maxRuleAccuracyRegression,
    };

    const out = {
      // SOURCE_DATE_EPOCH (seconds) pins the timestamp for byte-identical reports.
      generated_at: (process.env.SOURCE_DATE_EPOCH
        ? new Date(Number(process.env.SOURCE_DATE_EPOCH) * 1000)
        : new Date()
      ).toISOString(),
      models: { embedder: embedder.model, chat: chat.model },
      index_token_budget: values["index-budget"] ? Number(values["index-budget"]) : "default",
      corpus: {
        projected_cards: synced.cards,
        projected_edges: synced.edges_added,
        local_notes: idOf.size,
        tier1_rules: ruleKeys.length,
        raw_graph_tokens: rawGraphTokens,
        workload: WORKLOAD.length,
      },
      summary,
      by_kind: byKind,
      hydration,
      calls: {
        lfc_recall: lfcRecallCalls,
        lfc_hydrate: lfcHydrateCalls,
        lfc_hydrate_external: lfcExternalCalls,
      },
      telemetry: metrics,
      ring_cycles: cycles,
      gate,
      queries: reports,
    };

    // 8. Report.
    log("\nmethod      p50    p95    mean   total   vs raw_graph  T1 acc  T1 F1   evidence");
    for (const m of methods) {
      const s = summary[m];
      log(
        `${m.padEnd(10)} ${String(s.input_tokens.p50).padStart(6)} ${String(s.input_tokens.p95).padStart(6)} ${String(s.input_tokens.mean).padStart(6)} ${String(s.input_tokens.total).padStart(7)}   ${(s.reduction_vs_raw_graph * 100).toFixed(1).padStart(6)}%     ${String(s.tier1.accuracy).padStart(5)}  ${String(s.tier1.f1).padStart(6)}   ${s.evidence.covered}/${s.evidence.queries}`,
      );
    }
    log("\nby kind (lfc vs raw_graph):");
    for (const [k, v] of Object.entries(byKind))
      log(
        `  ${k.padEnd(14)} n=${v.queries}  lfc p50 ${v.lfc_p50}  reduction ${(v.reduction * 100).toFixed(1)}%`,
      );
    log("\nhydration:", JSON.stringify(hydration));
    if (summary.lfc.evidence.missed.length)
      log("lfc evidence missed:", summary.lfc.evidence.missed);
    log("\nring cycles:");
    for (const c of cycles) log(" ", JSON.stringify(c));
    const t = metrics as {
      recalls?: { total: number; input_tokens: { p50: number; p95: number } };
      token_reduction_vs_full?: number;
      hydration?: { hint_rate: number };
    };
    log(
      `\ntelemetry: recalls ${t.recalls?.total}  p50 ${t.recalls?.input_tokens.p50}  p95 ${t.recalls?.input_tokens.p95}  reduction_vs_full ${t.token_reduction_vs_full}  hint_rate ${t.hydration?.hint_rate}`,
    );
    log(
      `\nGATE ${gate.pass ? "PASS" : "FAIL"}: reduction ${(red * 100).toFixed(1)}% (>= ${TOKEN_SAVINGS_TARGETS.minReduction * 100}%), Tier 1 accuracy drop ${(accDrop * 100).toFixed(1)} pts (<= ${TOKEN_SAVINGS_TARGETS.maxRuleAccuracyRegression * 100})`,
    );

    if (values.json) await writeFile(values.json, `${JSON.stringify(out, null, 2)}\n`);
    await app.close();
    return gate.pass || values["no-gate"] ? 0 : 1;
  } finally {
    await upstream.close();
    await pool.end();
    if (!values.keep) {
      const c = new pg.Client({ connectionString: base });
      await c.connect();
      await c.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
      await c.end();
    }
  }
}

process.exitCode = await main();
