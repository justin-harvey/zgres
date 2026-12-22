// P2 6: the SME router's confidence gate reads the top match's cosine against
// the tenant's sme_gate_min_cosine (migration 0040, ADR-0003 D9), not the
// ring-weighted final_score, which runs to 1.95.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type AdminCtx, configSet } from "@zgres/cli";
import { StubChat, StubEmbedder, toVectorLiteral } from "@zgres/llm";
import { matchSmeMemory, readGateMinCosine, routeDirectQuery } from "@zgres/sme";
import { savepointTx } from "@zgres/store";
import { inTx, type Session, skip, TENANT_A, TENANT_B } from "./helpers.ts";

const stub = new StubEmbedder();
const RULE =
  "Refunds above 500 dollars must be approved by the billing lead before they are issued.";
const QUESTION = "Who approves refunds above 500 dollars?";

const admin = (s: Session): AdminCtx => ({
  tx: savepointTx(s.client),
  actor: "owner-ana",
  role: "zg_admin",
});

async function coreRule(s: Session, tenant: string): Promise<void> {
  const [v] = await stub.embed([RULE]);
  await s.as("zg_api", tenant);
  await s.q("INSERT INTO atomic_notes (content, embedding, ring) VALUES ($1, $2::vector, 'core')", [
    RULE,
    toVectorLiteral(v as number[]),
  ]);
}

const ask = (s: Session, tenant: string, confidenceThreshold?: number) =>
  routeDirectQuery(
    {
      tx: savepointTx(s.client, { role: "zg_api" }),
      embedder: stub,
      chat: new StubChat(),
      ...(confidenceThreshold === undefined ? {} : { confidenceThreshold }),
    },
    { tenant, actor: "sme-gate-test" },
    {
      event_id: `gate-${tenant}-${Math.random()}`,
      tenant_id: tenant,
      platform: "simulator",
      channel_id: "support",
      thread_id: null,
      platform_user_id: "sim-emp",
      resolved_role: "employee",
      event_type: "direct_query",
      text: QUESTION,
      timestamp: new Date().toISOString(),
    },
  );

test("gate: cosine against the tenant's sme_gate_min_cosine, not final_score", { skip }, () =>
  inTx(async (s) => {
    await coreRule(s, TENANT_A);
    await coreRule(s, TENANT_B);

    await s.as("zg_api", TENANT_A);
    const tx = savepointTx(s.client, { role: "zg_api" });
    const ctx = { tenant: TENANT_A, actor: "sme-gate-test" };
    const [top] = await tx(ctx, async (db) =>
      matchSmeMemory(db, await stub.embed([QUESTION]).then((e) => e[0] as number[])),
    );
    assert.ok(top);
    const cos = top.cosine_similarity;
    // The core ring multiplier lifts the rank score over the cosine, and over 1 once
    // cosine passes 0.67: that blend is what the old 0.85 gate compared.
    assert.ok(top.final_score >= cos * 1.5 - 1e-9, `final ${top.final_score} vs cos ${cos}`);
    assert.equal(await tx(ctx, readGateMinCosine), 0.7);

    // A tenant override just above the question's cosine escalates it, even though the
    // rank score is well above that value; just below, it answers. Tenant B is untouched.
    const above = Math.min(1, Math.round((cos + 0.05) * 100) / 100);
    const below = Math.max(0, Math.round((cos - 0.05) * 100) / 100);
    assert.ok(top.final_score > above, "rank score clears the gate value the cosine misses");

    await configSet(admin(s), TENANT_A, "sme_gate_min_cosine", above, "strict tenant");
    const strict = await ask(s, TENANT_A);
    assert.equal(strict.outcome, "escalate");
    assert.equal(strict.outcome === "escalate" && strict.reason, "low_confidence");
    assert.equal(strict.topScore, cos);

    const other = await ask(s, TENANT_B, below);
    assert.equal(other.outcome, "answered", "explicit threshold wins, tenant B has no override");

    await configSet(admin(s), TENANT_A, "sme_gate_min_cosine", below, "looser tenant");
    const loose = await ask(s, TENANT_A);
    assert.equal(loose.outcome, "answered");
    assert.equal(loose.topScore, cos);
  }),
);

test("gate: sme_gate_min_cosine is bounded to [0, 1]", { skip }, () =>
  inTx(async (s) => {
    await assert.rejects(
      configSet(admin(s), TENANT_A, "sme_gate_min_cosine", 1.2, "final_score scale"),
      /ERR-CONFIG/,
    );
  }),
);
