/**
 * Seeds the public demo (UX-11): a NEW tenant holding the Tidewell support
 * memory from scripts/demo/corpus.ts. Notes are append-only, so "reset the
 * demo" means seeding a fresh tenant and pointing the demo token at it; the
 * old tenant stays as it was, and switching back is an env change.
 *
 * It goes through the real routes wherever one exists (ingest, identities,
 * channel events, escalation resolve, clean-up), so the demo shows what the
 * product does. Direct SQL is used only for what has no route: note titles,
 * explicit links between notes, and past query telemetry (rows marked
 * `demo-history-*`) so the answer rate is not 0%.
 *
 * With --record, it then asks the suggested questions through the real recall
 * pipeline and writes the full event streams for the Control Center to replay
 * (UX-12). Record against real models; the notes are referenced by title, so a
 * recording made on a local tenant replays on the demo tenant.
 *
 * Usage:
 *   DATABASE_URL=postgres://owner@... [ZG_EMBED_URL=... ZG_CHAT_URL=...] \
 *     node scripts/seed-demo.ts [--record packages/control-center/public/demo-replay.json --force-escalate]
 *
 * DATABASE_URL must be a role that can insert tenants and bypass RLS for the
 * SQL steps (the table owner, e.g. `postgres`). Prints the tenant id, the
 * ZG_API_KEYS entry and the token to set as ZG_DEFAULT_TOKEN.
 */
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { bearerAuth, buildServer, newApiKey, parseApiKeys } from "@zgres/api";
import { chatFromEnv, embedderFromEnv } from "@zgres/llm";
import { poolTx } from "@zgres/store";
import pg from "pg";
import { COMPANY, EDGES, ESCALATIONS, NOTES, SUGGESTED } from "./demo/corpus.ts";

const SYSTEM_TENANT = "00000000-0000-0000-0000-000000000000";

const { values } = parseArgs({
  options: {
    record: { type: "string" },
    // A real embedder can still score a team question above the router's cosine gate
    // (sme_gate_min_cosine) and answer it; recording runs force them into the review
    // queue so the locked rules exist.
    // Leave it off for the demo itself: its gap text then reads as the router wrote it.
    "force-escalate": { type: "boolean", default: false },
    // Two hops covers every demo chain and keeps the small model's context short.
    "max-hops": { type: "string", default: "2" },
  },
});

/** Parses an SSE body into [event, data] pairs. */
function parseSse(text: string): Array<[string, unknown]> {
  const out: Array<[string, unknown]> = [];
  for (const block of text.split("\n\n")) {
    const ev = /^event: (.*)$/m.exec(block)?.[1];
    const data = /^data: (.*)$/m.exec(block)?.[1];
    if (ev) out.push([ev, data ? JSON.parse(data) : null]);
  }
  return out;
}

async function main(): Promise<void> {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) throw new Error("DATABASE_URL is required");
  const isLocal = /127\.0\.0\.1|localhost/.test(dbUrl);
  const pool = new pg.Pool({
    connectionString: dbUrl,
    max: 4,
    ssl: isLocal ? undefined : { rejectUnauthorized: false },
  });

  const tenant = randomUUID();
  const { token, entry } = newApiKey(tenant, "public-demo");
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
      // The gate reads the top match's cosine (<= 1, ADR-0003 D9); an infinite threshold
      // forces every team question into the review queue.
      sme: {
        enabled: true,
        syncBudgetMs: 600_000,
        processPassiveInline: true,
        ...(values["force-escalate"] ? { confidenceThreshold: Number.POSITIVE_INFINITY } : {}),
      },
    },
    { logger: false },
  );
  const auth = { authorization: `Bearer ${token}` };
  const call = async (method: "GET" | "POST", url: string, payload?: unknown) => {
    const r = await app.inject({ method, url, headers: auth, payload: payload as object });
    if (r.statusCode >= 300) throw new Error(`${method} ${url}: ${r.statusCode} ${r.body}`);
    return r.json() as Record<string, unknown>;
  };
  /** Owner-role SQL in the tenant's context. */
  const sql = async (text: string, params: unknown[] = []) => {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query("SELECT set_config('app.current_tenant_id', $1, true)", [tenant]);
      await c.query("SELECT set_config('app.current_actor_id', 'demo-seed', true)");
      const r = await c.query(text, params);
      await c.query("COMMIT");
      return r;
    } catch (err) {
      await c.query("ROLLBACK");
      throw err;
    } finally {
      c.release();
    }
  };

  console.log(`tenant ${tenant}  embedder ${embedder.model}  chat ${chat.model}`);
  await sql("INSERT INTO tenants (id, name, founder_preferred_channel) VALUES ($1, $2, 'slack')", [
    tenant,
    COMPANY,
  ]);

  // People. Role labels only; no real names (UX-01).
  const people = {
    founder: { internal_user_id: "demo-founder", role: "founder", platform: "slack" },
    lead: { internal_user_id: "support-lead", role: "admin", platform: "slack" },
    agent1: { internal_user_id: "support-agent-1", role: "employee", platform: "slack" },
    agent2: { internal_user_id: "support-agent-2", role: "employee", platform: "discord" },
    agent3: { internal_user_id: "support-agent-3", role: "employee", platform: "email" },
  } as const;
  const ids: Record<string, string> = {};
  for (const [k, p] of Object.entries(people)) {
    const r = await call("POST", "/api/v1/identities", { ...p, platform_user_id: `demo-${k}` });
    ids[k] = (r.identity as { id: string }).id;
  }

  // Notes through the real ingest route, then titles.
  const noteId = new Map<string, string>();
  let ingestEdges = 0;
  for (const [key, n] of Object.entries(NOTES)) {
    const r = await call("POST", "/v1/memories/ingest", {
      content: n.content,
      initial_tags: n.tags,
      source_uri: `demo://tidewell/${key}`,
      ring_hint: n.ring ?? "connective",
    });
    noteId.set(key, r.note_id as string);
    ingestEdges += (r.edges_created as unknown[]).length;
    await sql("UPDATE atomic_notes SET title = $2 WHERE id = $1", [r.note_id, n.title]);
  }
  console.log(`ingested ${noteId.size} notes (${ingestEdges} edges made by ingest)`);

  // Chain links outweigh loose associations, so a walk keeps to the chain a question needs.
  const link = async (from: string, to: string, relation: string) => {
    const weight = relation === "topical_association" ? 0.6 : 0.9;
    await sql(
      `INSERT INTO memory_edges (tenant_id, source_note_id, target_note_id, relation_type, hebbian_weight, created_by)
       VALUES ($1, $2, $3, $4, $5, 'demo-seed') ON CONFLICT DO NOTHING`,
      [tenant, from, to, relation, weight],
    );
  };
  for (const [from, to, rel] of EDGES) {
    const a = noteId.get(from);
    const b = noteId.get(to);
    if (!a || !b) throw new Error(`edge ${from} -> ${to}: unknown note`);
    await link(a, b, rel);
  }
  console.log(`linked ${EDGES.length} explicit edges`);

  // Questions from the team through the real channel route; they escalate.
  const platformUser = { slack: "agent1", discord: "agent2", email: "agent3" } as const;
  let locked = 0;
  for (const [i, e] of ESCALATIONS.entries()) {
    const who = platformUser[e.platform];
    const r = await call("POST", "/api/v1/events/ingest", {
      event_id: `demo-esc-${i}`,
      platform: e.platform,
      channel_id: "support",
      thread_id: null,
      platform_user_id: `demo-${who}`,
      resolved_role: "employee",
      event_type: "direct_query",
      text: e.question,
      timestamp: new Date().toISOString(),
    });
    if (r.status !== "escalated" || typeof r.escalation_id !== "string") {
      console.warn(`  "${e.question}" was ${r.status}, not escalated`);
      continue;
    }
    if (!e.answer) continue;
    const res = await call("POST", `/api/v1/escalations/${r.escalation_id}/resolve`, {
      action: "approve",
      content: e.answer,
      resolver_identity_id: ids.founder,
    });
    const lockedId = res.locked_node_id as string | undefined;
    if (lockedId) {
      locked++;
      for (const k of e.links ?? []) {
        const other = noteId.get(k);
        if (other) {
          await link(lockedId, other, "topical_association");
          await link(other, lockedId, "topical_association");
        }
      }
    }
  }
  console.log(`escalations: ${ESCALATIONS.length} asked, ${locked} answered and locked`);

  // Record before the clean-up, so the recording and the demo tenant (which runs
  // the clean-up with its own embedder) start from the same notes.
  if (values.record) await record(values.record);

  // Past week's telemetry: answered questions, so the answer rate is realistic.
  const platforms = ["slack", "slack", "discord", "email"];
  await sql(
    `INSERT INTO sme_query_events (tenant_id, event_id, platform, outcome, top_similarity, created_at)
     SELECT $1, 'demo-history-' || g, ($2::text[])[1 + g % 4], 'answered', 0.88 + (g % 10) / 100.0,
            clock_timestamp() - make_interval(hours => 2 + g * 4)
       FROM generate_series(1, 38) g`,
    [tenant, platforms],
  );

  // Clean-up: merges the duplicates, flags the contradiction, compiles the wiki.
  const run = await call("POST", "/api/v1/compaction/run", {
    force_full: true,
    lookback_hours: 48,
  });
  console.log(`clean-up ${run.status ?? "done"}: ${JSON.stringify(run).slice(0, 300)}`);

  console.log(`\nZG_API_KEYS entry (append):\n  ${entry}\nZG_DEFAULT_TOKEN:\n  ${token}`);
  await app.close();
  await pool.end();

  /** Real recall streams for the suggested questions, notes referenced by title. */
  async function record(path: string): Promise<void> {
    const titles = new Map<string, { title: string; system: boolean }>();
    const { rows } = await pool.query<{
      id: string;
      title: string | null;
      content: string;
      tenant_id: string;
    }>(
      "SELECT id::text, title, content, tenant_id::text FROM atomic_notes WHERE tenant_id = ANY($1::uuid[])",
      [[tenant, SYSTEM_TENANT]],
    );
    for (const r of rows)
      titles.set(r.id, {
        title: r.title || (r.content.split("\n")[0] ?? "").slice(0, 120),
        system: r.tenant_id === SYSTEM_TENANT,
      });
    const ref = (id: string) => titles.get(id) ?? { title: id, system: false };

    const out = [];
    for (const q of SUGGESTED) {
      const t0 = performance.now();
      const r = await app.inject({
        method: "POST",
        url: "/v1/memories/recall",
        headers: auth,
        payload: { query: q.question, max_hops: Number(values["max-hops"]) },
      });
      const ms = Math.round(performance.now() - t0);
      const events = parseSse(r.body).map(([event, data]) => {
        if (event === "traversal_trace" && data) {
          const d = data as Record<string, unknown>;
          const path =
            (d.context_path as { id: string; depth: number; parent_id: string | null }[]) ?? [];
          return {
            event,
            data: {
              ...d,
              context_path: path.map((p) => ({
                title: ref(p.id).title,
                depth: p.depth,
                parent: p.parent_id ? ref(p.parent_id).title : null,
              })),
            },
          };
        }
        if (event !== "complete" || !data) return { event, data };
        const d = data as Record<string, unknown>;
        return {
          event,
          data: {
            ...d,
            context_notes: ((d.context_note_ids as string[]) ?? []).map(ref),
            cited_notes: ((d.citation_ids as string[]) ?? []).map(ref),
          },
        };
      });
      const answer = events
        .filter((e) => e.event === "delta")
        .map((e) => (e.data as { token: string }).token)
        .join("");
      const ok = q.expect === null ? true : answer.toLowerCase().includes(q.expect);
      const trace = events.find((e) => e.event === "traversal_trace")?.data as
        | { traversed_nodes?: number }
        | undefined;
      console.log(
        `${ok ? "OK  " : "MISS"} ${q.question}\n     walk=${trace?.traversed_nodes ?? 0} ${ms} ms: ${answer.trim().slice(0, 160)}`,
      );
      out.push({ question: q.question, beat: q.beat, ok, recorded_ms: ms, events });
    }
    await writeFile(
      path,
      `${JSON.stringify(
        {
          note: "Real-model recall streams for the demo's suggested questions (scripts/seed-demo.ts --record). Notes are referenced by title.",
          embedder: embedder.model,
          chat: chat.model,
          recorded_at: new Date().toISOString(),
          questions: out,
        },
        null,
        1,
      )}\n`,
    );
    console.log(`recorded ${out.length} answers to ${path}`);
  }
}

if (import.meta.main) await main();
