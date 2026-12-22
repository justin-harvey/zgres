// BACKLOG P2 7 / 8 (migration 0042, ADR-0001 D32): the clean-up clustering
// distance and the recall similarity floor are system_config keys a tenant
// can override (D27).
import assert from "node:assert/strict";
import { test } from "node:test";
import { type AdminCtx, configSet } from "@zgres/cli";
import { RECALL_MIN_SIMILARITY } from "@zgres/core";
import { EMBEDDING_DIMS, StubEmbedder, toVectorLiteral } from "@zgres/llm";
import { DEFAULT_DEDUPE_DISTANCE, runSmeCompaction } from "@zgres/sme";
import { hybridSearch, savepointTx } from "@zgres/store";
import { inTx, type Session, skip, TENANT_A, TENANT_B } from "./helpers.ts";

const admin = (s: Session): AdminCtx => ({
  tx: savepointTx(s.client),
  actor: "owner-ana",
  role: "zg_admin",
});

/** Unit vector at the given cosine to e1, in the e1/e2 plane. */
function atCosine(c: number): number[] {
  const v = new Array<number>(EMBEDDING_DIMS).fill(0);
  v[0] = c;
  v[1] = Math.sqrt(1 - c * c);
  return v;
}

test("0042: install values match the code defaults", { skip }, () =>
  inTx(async (s) => {
    await s.as("zg_api", TENANT_A);
    const row = await s.one<{ d: string; m: string }>(
      `SELECT zg_config_num('sme_cleanup_dedupe_distance', -1) AS d,
              zg_config_num('recall_min_similarity', -1) AS m`,
    );
    assert.equal(Number(row.d), DEFAULT_DEDUPE_DISTANCE);
    assert.equal(Number(row.m), RECALL_MIN_SIMILARITY);
  }),
);

test(
  "P2 7: clean-up keeps two notes 0.25 apart by default; a tenant at 0.33 merges them",
  { skip },
  () =>
    inTx(async (s) => {
      // Distance 0.25: inside the old 0.33 gate, outside 0.14. No numbers or
      // negation, so the contradiction checks stay out of the way.
      const texts = [
        "Chat support greets each customer by first name.",
        "Support replies end with one clear next step for the customer.",
      ];
      for (const tenant of [TENANT_A, TENANT_B]) {
        await s.as("zg_api", tenant);
        for (const [i, text] of texts.entries())
          await s.q(
            `INSERT INTO atomic_notes (content, ring, embedding, created_by_role)
             VALUES ($1, 'exterior', $2::vector, 'founder')`,
            [text, toVectorLiteral(atCosine(i === 0 ? 1 : 0.75))],
          );
      }
      await configSet(admin(s), TENANT_B, "sme_cleanup_dedupe_distance", 0.33, "old gate");

      const run = (tenant: string) =>
        runSmeCompaction(
          { tx: savepointTx(s.client, { role: "zg_api" }) },
          { tenant, actor: "cleanup-test" },
          { forceFull: true },
        );
      const a = await run(TENANT_A);
      assert.equal(a.nodes_merged, 0, JSON.stringify(a.diff_summary));
      const b = await run(TENANT_B);
      assert.equal(b.nodes_merged, 1, JSON.stringify(b.diff_summary));
    }),
);

test(
  "P2 8: recall's vector floor reads recall_min_similarity per tenant; an explicit value wins",
  { skip },
  () =>
    inTx(async (s) => {
      const stub = new StubEmbedder();
      const content = "Quarzel invoices settle through the harbour ledger every Friday.";
      const query = "quarzel invoices harbour ledger";
      const [v] = await stub.embed([content]);
      const [qv] = await stub.embed([query]);
      for (const tenant of [TENANT_A, TENANT_B]) {
        await s.as("zg_api", tenant);
        await s.q(
          "INSERT INTO atomic_notes (content, embedding, ring) VALUES ($1, $2::vector, 'connective')",
          [content, toVectorLiteral(v as number[])],
        );
      }
      const search = (tenant: string, minSimilarity?: number) =>
        savepointTx(s.client, { role: "zg_api" })({ tenant, actor: "floor-test" }, (db) =>
          hybridSearch(
            db,
            qv as number[],
            query,
            minSimilarity === undefined ? {} : { minSimilarity },
          ),
        );
      const semantic = (rows: Awaited<ReturnType<typeof search>>) =>
        rows.filter((r) => r.vector_similarity !== null).length;

      const before = await search(TENANT_A);
      assert.equal(semantic(before), 1, JSON.stringify(before));
      const cos = before[0]?.vector_similarity as number;
      assert.ok(cos >= RECALL_MIN_SIMILARITY && cos < 0.99, `stub cosine ${cos}`);

      await configSet(admin(s), TENANT_A, "recall_min_similarity", 0.99, "strict tenant");
      const strict = await search(TENANT_A);
      assert.equal(semantic(strict), 0, JSON.stringify(strict));
      assert.equal(strict.length, 1, "the lexical side still finds the note");
      assert.equal(semantic(await search(TENANT_A, 0)), 1, "an explicit floor wins");
      assert.equal(semantic(await search(TENANT_B)), 1, "tenant B keeps the install value");
    }),
);
