/**
 * M8 10-cycle drift & stability suite (BUILD-PLAN.md M8, doc 04 Phase 5).
 *
 * Seeds a 500-note tenant corpus with:
 *   - 10 Tier 1 anchors (human-verified, core ring)
 *   - 90 human-verified Tier 2 notes (~20% total verified, above the 15% floor)
 *   - 370 malleable Tier 2 notes across 5 topic clusters with linking edges
 *   - 30 low-density noise notes backdated > 30 days
 *
 * Runs 10 consecutive sleep cycles (tag_hygiene, noise, decay, lifecycle, rings),
 * anchors a Merkle checkpoint, and asserts:
 *   1. 100% Tier 0/1 anchor retention (zero lost, quarantined, or pruned)
 *   2. Recall F1 delta < 1% between cycle 0 and cycle 10
 *   3. Core ring stays within the 20% capacity cap
 *   4. Audit hash chain + RFC 9162 Merkle checkpoints verify intact
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { embedderFromEnv, toVectorLiteral } from "@zgres/llm";
import {
  createAuditCheckpoint,
  getGovernanceHealth,
  poolTx,
  recall,
  requestSleepRun,
  runSleepPass,
  verifyAuditWithCheckpoints,
} from "@zgres/store";
import pg from "pg";

const TOPICS = ["billing", "security", "deployments", "onboarding", "telemetry"] as const;

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is required");

  const args = process.argv.slice(2);
  const jsonIdx = args.indexOf("--json");
  const jsonOut = jsonIdx >= 0 ? args[jsonIdx + 1] : undefined;

  const pool = new pg.Pool({ connectionString: url, max: 4 });
  const tx = poolTx(pool);
  const embedder = embedderFromEnv();
  const tenant = randomUUID();

  try {
    const anchorIds: string[] = [];
    const probeQueries: Array<{ query: string; expectedId: string }> = [];

    // 1. Seed 500-note corpus
    const tSeed = performance.now();
    const anchorTexts = Array.from(
      { length: 10 },
      (_, i) =>
        `Anchor policy #${i + 1} (${TOPICS[i % TOPICS.length]}): mandatory invariant rule-${i + 100} governing production audit compliance.`,
    );
    const tier2Texts = Array.from(
      { length: 460 },
      (_, i) =>
        `Operational note #${i + 1} for ${TOPICS[i % TOPICS.length]}: service module-${i} records latency metrics and configuration digest cfg-${i}.`,
    );
    const noiseTexts = Array.from(
      { length: 30 },
      (_, i) => `ok ok ok ping ping ping ack ack ack ${i}`,
    );

    const allTexts = [...anchorTexts, ...tier2Texts, ...noiseTexts];
    const allVecs = await embedder.embed(allTexts);

    await tx({ tenant, actor: "bench:drift", adminOverride: true }, async (db) => {
      // Create Tier 1 anchor tag + 5 Tier 2 topic tags
      const t1Tag = await db.query<{ id: string }>(
        `INSERT INTO tags (name, criticality_tier)
         VALUES ('anchor:drift_invariant', 1)
         RETURNING id`,
      );
      const anchorTagId = t1Tag.rows[0]!.id;

      const topicTagIds: string[] = [];
      for (const topic of TOPICS) {
        const r = await db.query<{ id: string }>(
          `INSERT INTO tags (name, criticality_tier) VALUES ($1, 2) RETURNING id`,
          [`topic:${topic}`],
        );
        topicTagIds.push(r.rows[0]!.id);
      }

      // Insert 10 Tier 1 anchors (human-verified, core)
      for (let i = 0; i < 10; i++) {
        const { rows } = await db.query<{ id: string }>(
          `INSERT INTO atomic_notes (content, embedding, ring, status, human_verified, verified_by, verified_at, metadata)
           VALUES ($1, $2::vector, 'core', 'active', true, 'bench:drift', now(), $3) RETURNING id`,
          [
            anchorTexts[i]!,
            toVectorLiteral(allVecs[i]!),
            JSON.stringify({ embedding_model: embedder.model, kind: "anchor" }),
          ],
        );
        const id = rows[0]!.id;
        anchorIds.push(id);
        await db.query("INSERT INTO note_tags (note_id, tag_id) VALUES ($1, $2)", [
          id,
          anchorTagId,
        ]);
        await db.query("INSERT INTO note_tags (note_id, tag_id) VALUES ($1, $2)", [
          id,
          topicTagIds[i % TOPICS.length]!,
        ]);
        probeQueries.push({
          query: `mandatory invariant rule-${i + 100} ${TOPICS[i % TOPICS.length]}`,
          expectedId: id,
        });
      }

      // Insert 460 Tier 2 notes (first 90 human-verified so every cluster > 15% floor)
      const prevByTopic = new Map<number, string>();
      for (let i = 0; i < 460; i++) {
        const verified = i < 90;
        const topicIdx = i % TOPICS.length;
        const { rows } = await db.query<{ id: string }>(
          `INSERT INTO atomic_notes (content, embedding, ring, status, human_verified, verified_by, verified_at, metadata)
           VALUES ($1, $2::vector, $3, 'active', $4, $5, $6, $7) RETURNING id`,
          [
            tier2Texts[i]!,
            toVectorLiteral(allVecs[10 + i]!),
            i < 120 ? "connective" : "exterior",
            verified,
            verified ? "bench:drift" : null,
            verified ? new Date() : null,
            JSON.stringify({ embedding_model: embedder.model }),
          ],
        );
        const id = rows[0]!.id;
        await db.query("INSERT INTO note_tags (note_id, tag_id) VALUES ($1, $2)", [
          id,
          topicTagIds[topicIdx]!,
        ]);
        const prev = prevByTopic.get(topicIdx);
        if (prev && i % 3 === 0) {
          await db.query(
            `INSERT INTO memory_edges (source_note_id, target_note_id, relation_type, hebbian_weight)
             VALUES ($1, $2, 'topical_association', 0.50)`,
            [id, prev],
          );
        }
        prevByTopic.set(topicIdx, id);
        if (i < 10) {
          probeQueries.push({
            query: `service module-${i} configuration digest cfg-${i}`,
            expectedId: id,
          });
        }
      }

      // Insert 30 low-density noise notes backdated 40 days
      for (let i = 0; i < 30; i++) {
        await db.query(
          `INSERT INTO atomic_notes (content, embedding, ring, status, created_at, metadata)
           VALUES ($1, $2::vector, 'exterior', 'active', now() - interval '40 days', $3)`,
          [
            noiseTexts[i]!,
            toVectorLiteral(allVecs[470 + i]!),
            JSON.stringify({ embedding_model: embedder.model, kind: "noise" }),
          ],
        );
      }
    });
    const seedMs = Math.round(performance.now() - tSeed);

    // Helper: measure recall hit rate (F1 proxy on probe queries)
    const measureProbeRecall = async () => {
      let hits = 0;
      for (const p of probeQueries) {
        const r = await recall(
          { tx, embedder },
          { tenant, actor: "bench:drift" },
          { query: p.query, maxHops: 2, maxForks: 3 },
        );
        if (r.notes.some((n) => n.id === p.expectedId)) hits++;
      }
      return hits / probeQueries.length;
    };

    const baselineF1 = await measureProbeRecall();

    // 2. Run 10 consecutive sleep cycles
    const cycleStats: Array<{ cycle: number; status: string; duration_ms: number }> = [];
    for (let c = 1; c <= 10; c++) {
      const t0 = performance.now();
      await requestSleepRun(
        tx,
        { tenant, actor: "bench:drift" },
        {
          jobs: ["tag_hygiene", "prune", "decay", "rings"],
          dry_run: false,
        },
      );
      const pass = await runSleepPass({ tx, teachers: {}, embedder }, { intervalMinutes: 0 });
      const run = pass.runs.find((r) => r.tenant === tenant);
      cycleStats.push({
        cycle: c,
        status: run?.status ?? "none",
        duration_ms: Math.round(performance.now() - t0),
      });
    }

    const postF1 = await measureProbeRecall();
    const f1DeltaPct = Number(((baselineF1 - postF1) * 100).toFixed(2));

    // 3. Check Tier 1 anchor retention
    const retention = await tx({ tenant, actor: "bench:drift" }, async (db) => {
      const { rows } = await db.query<{ retained: string }>(
        `SELECT count(*)::text AS retained
         FROM atomic_notes
         WHERE id = ANY($1::uuid[]) AND status = 'active' AND effective_tier <= 1`,
        [anchorIds],
      );
      return Number(rows[0]?.retained ?? 0);
    });

    // 4. Governance health & Merkle checkpoint verification
    const health = await getGovernanceHealth(tx, { tenant, actor: "bench:drift" });
    const cp = await createAuditCheckpoint(tx, { actor: "bench:drift" });
    const auditVerify = await verifyAuditWithCheckpoints(tx, { actor: "bench:drift" });

    const summary = {
      tenant_id: tenant,
      embedder: embedder.model,
      seed_ms: seedMs,
      cycles: cycleStats.length,
      tier1_anchors_seeded: anchorIds.length,
      tier1_anchors_retained: retention,
      tier1_retention_pct: Number(((retention / anchorIds.length) * 100).toFixed(2)),
      baseline_probe_recall: Number(baselineF1.toFixed(4)),
      post_10cycle_probe_recall: Number(postF1.toFixed(4)),
      f1_drop_pct_pts: f1DeltaPct,
      rings: health.rings,
      ground_truth_paused_clusters: health.ground_truth.paused_clusters,
      merkle_checkpoint_id: cp.id,
      audit_chain_and_merkle_ok: auditVerify.ok,
      cycle_timings: cycleStats,
    };

    if (jsonOut) writeFileSync(jsonOut, `${JSON.stringify(summary, null, 2)}\n`);
    console.log(JSON.stringify(summary, null, 2));

    // Hard M8 Phase 5 exit assertions
    assert.equal(retention, anchorIds.length, "Tier 0/1 anchor retention must be 100%");
    assert.ok(
      f1DeltaPct < 1.0,
      `Recall F1 drop across 10 cycles must be < 1% (got ${f1DeltaPct}%)`,
    );
    assert.equal(health.rings.core_alert, false, "Core ring must stay <= 20% capacity cap");
    assert.equal(
      auditVerify.ok,
      true,
      "Audit hash chain and Merkle checkpoints must verify intact",
    );
  } finally {
    await pool.end();
  }
}

await main();
