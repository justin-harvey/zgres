// P2 6 follow-up (a): the SME router seeds its 1-2 hop edge walk from matches
// whose cosine reaches the tenant's sme_graph_seed_min_cosine (migration 0043,
// ADR-0003 D10), not from final_score >= 0.75, which a core note reached at
// cosine 0.50.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type AdminCtx, configSet } from "@zgres/cli";
import { EMBEDDING_DIMS, type Embedder, StubChat, toVectorLiteral } from "@zgres/llm";
import { DEFAULT_GRAPH_SEED_THRESHOLD, readGraphSeedMinCosine, routeDirectQuery } from "@zgres/sme";
import { savepointTx } from "@zgres/store";
import { inTx, type Session, skip, TENANT_A, TENANT_B } from "./helpers.ts";

const admin = (s: Session): AdminCtx => ({
  tx: savepointTx(s.client),
  actor: "owner-ana",
  role: "zg_admin",
});

/** Unit vector at cosine c to e1, tilted towards axis `k` (k >= 1). */
function at(c: number, k = 1): number[] {
  const v = new Array<number>(EMBEDDING_DIMS).fill(0);
  v[0] = c;
  v[k] = Math.sqrt(1 - c * c);
  return v;
}

/** Every question embeds to e1, so each note's cosine is the one it was stored at. */
const e1: Embedder = {
  model: "e1-test",
  dims: EMBEDDING_DIMS,
  embed: async (texts) => texts.map(() => at(1)),
};

async function corpus(s: Session, tenant: string): Promise<void> {
  await s.as("zg_api", tenant);
  const note = async (content: string, ring: string, vec: number[]) =>
    (
      await s.one<{ id: string }>(
        `INSERT INTO atomic_notes (content, ring, embedding) VALUES ($1, $2, $3::vector) RETURNING id`,
        [content, ring, toVectorLiteral(vec)],
      )
    ).id;
  // The answer: core, cosine 0.90.
  await note("The Team plan costs 12 dollars per seat per month.", "core", at(0.9, 1));
  // A loosely related core note: cosine 0.55, rank score 0.825 (seeded before D10).
  const trial = await note(
    "New workspaces get a 14 day free trial of the Team plan.",
    "core",
    at(0.55, 2),
  );
  // An exterior note it conflicts with, far from the question.
  const old = await note("New workspaces get a 30 day free trial.", "exterior", at(0.1, 3));
  await s.q(
    `INSERT INTO memory_edges (source_note_id, target_note_id, relation_type, hebbian_weight, created_by)
     VALUES ($1, $2, 'contradicts', 0.9, 'seed-test')`,
    [old, trial],
  );
}

const ask = (s: Session, tenant: string, graphSeedThreshold?: number) =>
  routeDirectQuery(
    {
      tx: savepointTx(s.client, { role: "zg_api" }),
      embedder: e1,
      chat: new StubChat(),
      ...(graphSeedThreshold === undefined ? {} : { graphSeedThreshold }),
    },
    { tenant, actor: "seed-test" },
    {
      event_id: `seed-${tenant}-${Math.random()}`,
      tenant_id: tenant,
      platform: "simulator",
      channel_id: "support",
      thread_id: null,
      platform_user_id: "sim-emp",
      resolved_role: "employee",
      event_type: "direct_query",
      text: "How much does the Team plan cost?",
      timestamp: new Date().toISOString(),
    },
  );

test(
  "seeds: a loosely related core note no longer pulls its conflict into the answer",
  { skip },
  () =>
    inTx(async (s) => {
      await corpus(s, TENANT_A);
      await corpus(s, TENANT_B);

      const tx = savepointTx(s.client, { role: "zg_api" });
      assert.equal(
        await tx({ tenant: TENANT_A, actor: "seed-test" }, readGraphSeedMinCosine),
        DEFAULT_GRAPH_SEED_THRESHOLD,
      );
      assert.equal(DEFAULT_GRAPH_SEED_THRESHOLD, 0.7);

      const now = await ask(s, TENANT_A);
      assert.equal(now.outcome, "answered", "the 0.55 trial note does not seed at 0.70");
      const trial = now.matches[1];
      assert.ok(trial && trial.cosine_similarity < 0.7 && trial.final_score >= 0.75);
      assert.equal(now.traversed.length, 0);

      // A tenant back at a loose floor seeds the trial note, walks to the conflict, escalates.
      await configSet(admin(s), TENANT_A, "sme_graph_seed_min_cosine", 0.5, "loose tenant");
      const loose = await ask(s, TENANT_A);
      assert.equal(loose.outcome, "escalate");
      assert.equal(loose.outcome === "escalate" && loose.reason, "contradiction_detected");

      // Tenant B has no override; an explicit threshold wins over the key.
      assert.equal((await ask(s, TENANT_B)).outcome, "answered");
      assert.equal((await ask(s, TENANT_B, 0.5)).outcome, "escalate");
    }),
);

test("seeds: sme_graph_seed_min_cosine is bounded to [0, 1]", { skip }, () =>
  inTx(async (s) => {
    await assert.rejects(
      configSet(admin(s), TENANT_A, "sme_graph_seed_min_cosine", 0.75 * 1.95, "rank scale"),
      /ERR-CONFIG/,
    );
  }),
);
