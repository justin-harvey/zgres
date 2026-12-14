// M2 exit criteria: capture-first ingest (doc 04 Test Case 2, first half),
// embed failure persists the note and queues a retry, the 33% likeness gate,
// provisional kNN edges, ingest-scope rules that flag but never drop.
import assert from "node:assert/strict";
import { test } from "node:test";
import { bearerAuth, buildServer, newApiKey, parseApiKeys } from "@zgres/api";
import { calibratedLikeness } from "@zgres/core";
import { type Embedder, EmbeddingError, StubEmbedder } from "@zgres/llm";
import {
  fillMissingEmbeddings,
  type IngestResult,
  ingestNote,
  retryDueIngestJobs,
  savepointTx,
  type TxContext,
} from "@zgres/store";
import { inTx, type Session, SYSTEM_TENANT, skip, T0_NOTE, TENANT_A, TENANT_B } from "./helpers.ts";

const stub = new StubEmbedder();
const down: Embedder = {
  model: "down",
  dims: 1024,
  embed: async () => {
    throw new EmbeddingError("embedding request failed: connect ECONNREFUSED");
  },
};
const A: TxContext = { tenant: TENANT_A, actor: "agent-a" };
const B: TxContext = { tenant: TENANT_B, actor: "agent-b" };

function api(s: Session, embedder: Embedder = stub) {
  const { token, entry } = newApiKey(TENANT_A, "agent-a");
  const app = buildServer({
    tx: savepointTx(s.client, { role: "zg_api" }),
    embedder,
    authenticate: bearerAuth(parseApiKeys(entry)),
  });
  return { app, headers: { authorization: `Bearer ${token}` } };
}

const deps = (s: Session, embedder: Embedder = stub) => ({
  tx: savepointTx(s.client, { role: "zg_api" }),
  embedder,
});

test("SQL zg_calibrated_likeness matches the TypeScript gate", { skip }, async () => {
  await inTx(async (s) => {
    for (const [cos, lex] of [
      [1, 1],
      [0.5, 0],
      [0.62, 0.2],
      [0.75, 0],
      [0.74, 0.01],
      [0.9, 0.8],
      [0.3, 1],
      [0.8841, 0.5],
    ] as const) {
      const r = await s.one<{ v: string }>("SELECT zg_calibrated_likeness($1, $2) AS v", [
        cos,
        lex,
      ]);
      assert.equal(Number(r.v), calibratedLikeness(cos, lex), `cos ${cos} lex ${lex}`);
    }
    const cov = await s.one<{ full: number; half: number; none: number }>(
      `SELECT zg_lexical_coverage(to_tsvector('english', 'graph cycles'), to_tsvector('english', 'detecting cycles in a graph')) AS full,
              zg_lexical_coverage(to_tsvector('english', 'graph bread'), to_tsvector('english', 'graph cycles')) AS half,
              zg_lexical_coverage(to_tsvector('english', 'the a'), to_tsvector('english', 'graph')) AS none`,
    );
    assert.deepEqual(cov, { full: 1, half: 0.5, none: 0 });
  });
});

test(
  "doc 04 Test Case 2: contradictory text is captured with 201 and a note_id",
  { skip },
  async () => {
    await inTx(async (s) => {
      const { app, headers } = api(s);
      const content =
        "PostgreSQL is fundamentally a single-threaded in-memory only database engine.";
      const r = await app.inject({
        method: "POST",
        url: "/v1/memories/ingest",
        headers,
        payload: { content },
      });
      assert.equal(r.statusCode, 201, r.body);
      const body = r.json<IngestResult>();
      assert.equal(body.status, "persisted");
      assert.match(body.note_id, /^[0-9a-f-]{36}$/);
      assert.equal(body.action_taken, "persisted_new");
      assert.equal(body.assigned_ring, "exterior");
      assert.equal(body.enrichment, "complete");

      await s.as("superuser");
      const n = await s.one<Record<string, unknown>>(
        `SELECT n.content, n.status, n.ring, n.tenant_id, n.embedding IS NOT NULL AS embedded,
              n.metadata ->> 'embedding_model' AS model, j.completed_at IS NOT NULL AS job_done
       FROM atomic_notes n JOIN ingest_jobs j ON j.note_id = n.id WHERE n.id = $1`,
        [body.note_id],
      );
      assert.deepEqual(n, {
        content,
        status: "active",
        ring: "exterior",
        tenant_id: TENANT_A,
        embedded: true,
        model: "stub-hash-v1",
        job_done: true,
      });
    });
  },
);

test("embed failure still persists the raw note and queues a retry", { skip }, async () => {
  await inTx(async (s) => {
    const { app, headers } = api(s, down);
    const r = await app.inject({
      method: "POST",
      url: "/v1/memories/ingest",
      headers,
      payload: { content: "model is down but this must land", ring_hint: "core" },
    });
    assert.equal(r.statusCode, 201, r.body);
    const body = r.json<IngestResult>();
    assert.equal(body.enrichment, "queued");
    assert.equal(body.action_taken, "persisted_pending_embedding");
    assert.equal(body.assigned_ring, "connective");
    assert.equal(body.max_core_likeness, null);

    await s.as("superuser");
    const job = await s.one<Record<string, unknown>>(
      `SELECT n.embedding IS NULL AS no_vec, j.attempts, j.completed_at IS NULL AS open,
              j.next_attempt_at > clock_timestamp() AS backed_off, j.last_error LIKE '%ECONNREFUSED%' AS err
       FROM atomic_notes n JOIN ingest_jobs j ON j.note_id = n.id WHERE n.id = $1`,
      [body.note_id],
    );
    assert.deepEqual(job, { no_vec: true, attempts: 1, open: true, backed_off: true, err: true });
    await s.one(
      "SELECT 1 FROM system_event_log WHERE event_type = 'ingest_embed_failed' AND payload ->> 'note_id' = $1",
      [body.note_id],
    );

    // Not due yet: the worker leaves it alone.
    const worker = { tx: savepointTx(s.client, { role: "zg_worker" }), embedder: stub };
    assert.deepEqual(await retryDueIngestJobs(worker), { tenants: 0, enriched: 0, failed: 0 });

    // Due, model still down: attempts climb, note untouched.
    await s.as("superuser");
    await s.q(
      "UPDATE ingest_jobs SET next_attempt_at = now() - interval '1 second' WHERE note_id = $1",
      [body.note_id],
    );
    const stillDown = { tx: savepointTx(s.client, { role: "zg_worker" }), embedder: down };
    assert.deepEqual(await retryDueIngestJobs(stillDown), { tenants: 1, enriched: 0, failed: 1 });

    // Due, model back: the worker completes enrichment with the original hint.
    await s.as("superuser");
    await s.q(
      "UPDATE ingest_jobs SET next_attempt_at = now() - interval '1 second' WHERE note_id = $1",
      [body.note_id],
    );
    assert.deepEqual(await retryDueIngestJobs(worker), { tenants: 1, enriched: 1, failed: 0 });
    await s.as("superuser");
    const after = await s.one<Record<string, unknown>>(
      `SELECT n.embedding IS NOT NULL AS embedded, n.ring, j.attempts, j.completed_at IS NOT NULL AS done
       FROM atomic_notes n JOIN ingest_jobs j ON j.note_id = n.id WHERE n.id = $1`,
      [body.note_id],
    );
    assert.deepEqual(after, { embedded: true, ring: "core", attempts: 3, done: true });
  });
});

test(
  "a database error after the note is committed still answers 201 queued",
  { skip },
  async () => {
    await inTx(async (s) => {
      // Vectors of the wrong width make the enrichment UPDATE fail inside Postgres.
      const narrow: Embedder = {
        model: "narrow",
        dims: 3,
        embed: async (t) => t.map(() => [1, 0, 0]),
      };
      const r = await ingestNote(deps(s, narrow), A, { content: "kept despite a bad vector" });
      assert.equal(r.enrichment, "queued");
      await s.as("superuser");
      const j = await s.one<Record<string, unknown>>(
        `SELECT n.content, j.attempts, j.completed_at IS NULL AS open, j.last_error LIKE '%dimensions%' AS err
       FROM atomic_notes n JOIN ingest_jobs j ON j.note_id = n.id WHERE n.id = $1`,
        [r.note_id],
      );
      assert.deepEqual(j, {
        content: "kept despite a bad vector",
        attempts: 1,
        open: true,
        err: true,
      });
    });
  },
);

test("embedding retries park after the configured maximum", { skip }, async () => {
  await inTx(async (s) => {
    const r = await ingestNote(deps(s, down), A, { content: "parks eventually" });
    await s.as("superuser");
    await s.q("UPDATE ingest_jobs SET attempts = 7 WHERE note_id = $1", [r.note_id]);
    await s.q(
      "UPDATE ingest_jobs SET next_attempt_at = now() - interval '1 second' WHERE note_id = $1",
      [r.note_id],
    );
    const worker = { tx: savepointTx(s.client, { role: "zg_worker" }), embedder: down };
    await retryDueIngestJobs(worker);
    await s.as("superuser");
    const j = await s.one<{ attempts: number; parked: boolean }>(
      "SELECT attempts, next_attempt_at = 'infinity' AS parked FROM ingest_jobs WHERE note_id = $1",
      [r.note_id],
    );
    assert.deepEqual(j, { attempts: 8, parked: true });
    await s.one(
      "SELECT 1 FROM system_event_log WHERE event_type = 'ingest_embed_parked' AND payload ->> 'note_id' = $1",
      [r.note_id],
    );
  });
});

test(
  "33% likeness gate: a near-duplicate core candidate reinforces the existing card",
  { skip },
  async () => {
    await inTx(async (s) => {
      const d = deps(s);
      const first = await ingestNote(d, A, {
        content: "Recursive CTE cycle detection uses an array accumulator of visited note ids.",
        ring_hint: "core",
      });
      assert.equal(first.assigned_ring, "core");
      assert.equal(first.action_taken, "persisted_new");
      assert.equal(first.max_core_likeness, 0);

      const dup = await ingestNote(d, A, {
        content: "Recursive CTE cycle detection uses an array accumulator of the visited note ids.",
        ring_hint: "core",
      });
      assert.equal(dup.action_taken, "hebbian_reinforce_existing");
      assert.equal(dup.assigned_ring, "connective");
      assert.equal(dup.reinforced_note_id, first.note_id);
      assert.ok(dup.max_core_likeness !== null && dup.max_core_likeness > 0.33);
      const gateEdge = dup.edges_created.find((e) => e.target_id === first.note_id);
      assert.ok(gateEdge, "edge to the reinforced card");
      assert.ok(
        gateEdge.initial_weight > 0.5 * gateEdge.similarity_score,
        "reinforced above provisional",
      );

      const novel = await ingestNote(d, A, {
        content: "Sourdough needs a long cold fermentation for an open crumb.",
        ring_hint: "core",
      });
      assert.equal(novel.assigned_ring, "core");
      assert.ok(novel.max_core_likeness !== null && novel.max_core_likeness <= 0.33);

      await s.as("superuser");
      const state = await s.one<Record<string, unknown>>(
        `SELECT (SELECT touch_count FROM atomic_notes WHERE id = $1) AS touched,
              (SELECT count(*)::int FROM reconsolidation_queue
               WHERE event_type = 'suspected_duplicate' AND note_id = $2 AND related_note_id = $1) AS queued,
              (SELECT novelty_delta::text FROM atomic_notes WHERE id = $2) AS novelty`,
        [first.note_id, dup.note_id],
      );
      assert.deepEqual(state, {
        touched: 1,
        queued: 1,
        novelty: (1 - (dup.max_core_likeness ?? 0)).toFixed(3),
      });
    });
  },
);

test(
  "kNN creates provisional topical_association edges inside the tenant only",
  { skip },
  async () => {
    await inTx(async (s) => {
      const a1 = await ingestNote(deps(s), A, {
        content: "pgvector HNSW index on note embeddings",
      });
      const a2 = await ingestNote(deps(s), A, {
        content: "pgvector HNSW index on note embeddings and tags",
      });
      assert.equal(a2.edges_created.length, 1);
      const e = a2.edges_created[0];
      assert.ok(e);
      assert.equal(e.target_id, a1.note_id);
      assert.equal(e.edge_type, "topical_association");
      assert.ok(e.initial_weight >= 0.05 && e.initial_weight <= 0.5);

      // Same text in tenant B: no edge crosses the tenant line, gate sees nothing.
      const b1 = await ingestNote(deps(s), B, {
        content: "pgvector HNSW index on note embeddings and tags",
        ring_hint: "core",
      });
      assert.deepEqual(b1.edges_created, []);
      assert.equal(b1.max_core_likeness, 0);
      assert.equal(b1.assigned_ring, "core");

      await s.as("superuser");
      const edge = await s.one<Record<string, unknown>>(
        `SELECT tenant_id, created_by, hebbian_weight::float AS w FROM memory_edges
       WHERE source_note_id = $1 AND target_note_id = $2`,
        [a2.note_id, a1.note_id],
      );
      assert.deepEqual(edge, {
        tenant_id: TENANT_A,
        created_by: "ingest:knn",
        w: e.initial_weight,
      });
    });
  },
);

test("ingest-scope rules quarantine or flag, but never drop the raw row", { skip }, async () => {
  await inTx(async (s) => {
    await s.as("zg_api", TENANT_A);
    await s.q(
      `INSERT INTO tags (name, rule_expression) VALUES
       ('rule:no-api-keys', '{"version":1,"check_type":"regex_deny","scope":"ingest","pattern":"sk-[A-Za-z0-9]{8,}","severity":"veto","fallback_instruction":"Secret-shaped token captured; held for review."}'),
       ('rule:broken', '{"version":1,"check_type":"regex_deny","scope":"ingest","pattern":"(","severity":"friction","fallback_instruction":"x"}')`,
    );
    const content = "my key is sk-abcdefghijklmnop please remember";
    const r = await ingestNote(deps(s), A, { content, initial_tags: ["secrets"] });
    assert.equal(r.status, "persisted");
    assert.deepEqual(r.governance, {
      quarantined: true,
      flags: ["rule:broken:rule_error", "rule:no-api-keys"],
    });
    assert.deepEqual(r.edges_created, []);
    assert.deepEqual(r.tags_linked, ["secrets"]);

    await s.as("superuser");
    const n = await s.one<Record<string, unknown>>(
      `SELECT content, status, quarantine_expires_at > now() + interval '13 days' AS grace,
              embedding IS NOT NULL AS embedded
       FROM atomic_notes WHERE id = $1`,
      [r.note_id],
    );
    assert.deepEqual(n, { content, status: "quarantined", grace: true, embedded: true });
    const audit = await s.one<Record<string, unknown>>(
      `SELECT actor, requires_review, reason FROM governance_audit_log
       WHERE target_id = $1 AND action = 'ingest_rule:quarantine'`,
      [r.note_id],
    );
    assert.deepEqual(audit, {
      actor: "agent-a",
      requires_review: true,
      reason: "Secret-shaped token captured; held for review.",
    });
    await s.one(
      "SELECT 1 FROM system_event_log WHERE event_type = 'ingest_rule_error' AND payload ->> 'rule' = 'rule:broken'",
    );
    const chain = await s.one<{ v: unknown }>("SELECT zg_verify_audit_chain() AS v");
    assert.equal(chain.v, null);
  });
});

test(
  "initial_tags: Tier 2 tags link; an existing Tier 1 tag is skipped, note kept",
  { skip },
  async () => {
    await inTx(async (s) => {
      await s.as("superuser", TENANT_A, true);
      await s.q("INSERT INTO tags (name, criticality_tier) VALUES ('anchor-ish', 1)");
      const r = await ingestNote(deps(s), A, {
        content: "tagged note",
        initial_tags: ["postgres", "anchor-ish"],
        tier_hint: 1,
      });
      assert.deepEqual(r.tags_linked, ["postgres"]);
      assert.deepEqual(r.tags_skipped, ["anchor-ish"]);
      await s.as("superuser");
      const n = await s.one<Record<string, unknown>>(
        `SELECT effective_tier, metadata -> 'ingest' ->> 'tier_hint' AS hint,
              (SELECT count(*)::int FROM note_tags WHERE note_id = n.id) AS links
       FROM atomic_notes n WHERE id = $1`,
        [r.note_id],
      );
      assert.deepEqual(n, { effective_tier: 2, hint: "1", links: 1 });
    });
  },
);

test("worker discovery and ingest_jobs stay tenant-scoped", { skip }, async () => {
  await inTx(async (s) => {
    const r = await ingestNote(deps(s, down), A, { content: "job for tenant A" });
    await s.as("zg_api", TENANT_B);
    const { rows } = await s.q("SELECT 1 FROM ingest_jobs WHERE note_id = $1", [r.note_id]);
    assert.equal(rows.length, 0);
    await s.denied(
      "SELECT zg_tenants_with_due_ingest_jobs(10)",
      [],
      "permission denied for function zg_tenants_with_due_ingest_jobs",
      "42501",
    );
  });
});

test("constitution embeddings fill once, as admin only", { skip }, async () => {
  await inTx(async (s) => {
    // Start from the state a fresh install has: no constitution embeddings.
    await s.as("superuser", null, true);
    await s.q("UPDATE atomic_notes SET embedding = NULL WHERE tenant_id = $1", [SYSTEM_TENANT]);
    const seeded = await s.one<{ n: number }>(
      "SELECT count(*)::int AS n FROM atomic_notes WHERE tenant_id = $1",
      [SYSTEM_TENANT],
    );
    const sys: TxContext = { tenant: SYSTEM_TENANT, actor: "zg-embed-seed" };

    const asWorker = { tx: savepointTx(s.client, { role: "zg_worker" }), embedder: stub };
    await assert.rejects(fillMissingEmbeddings(asWorker, sys), /no embeddings could be written/);
    const asApi = { tx: savepointTx(s.client, { role: "zg_api" }), embedder: stub };
    await assert.rejects(
      fillMissingEmbeddings(asApi, { ...sys, adminOverride: true }),
      /no embeddings could be written/,
    );

    const asAdmin = { tx: savepointTx(s.client), embedder: stub };
    assert.equal(await fillMissingEmbeddings(asAdmin, { ...sys, adminOverride: true }), seeded.n);
    assert.equal(await fillMissingEmbeddings(asAdmin, { ...sys, adminOverride: true }), 0);

    // Once filled, a Tier 0 embedding is frozen again.
    await s.as("superuser");
    await s.denied(
      "UPDATE atomic_notes SET embedding = NULL WHERE id = $1",
      [T0_NOTE],
      "ERR-T0-IMMUTABLE",
    );
  });
});
