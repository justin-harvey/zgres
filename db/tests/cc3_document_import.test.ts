import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { bearerAuth, buildServer, SupabaseJwtVerifier, signHs256Jwt } from "@zgres/api";
import { SmeApiClient, SmeApiError, startControlCenterServer } from "@zgres/control-center";
import { StubChat, StubEmbedder, toVectorLiteral } from "@zgres/llm";
import { savepointTx } from "@zgres/store";
import { inTx, skip } from "./helpers.ts";

const JWT_SECRET = "cc3-integration-test-jwt-secret-0123456789";
const MASTER_KEY = randomBytes(32);

function makeJwt(sub: string, email: string, fullName?: string) {
  return signHs256Jwt(
    {
      sub,
      email,
      aud: "authenticated",
      exp: Math.floor(Date.now() / 1000) + 600,
      ...(fullName ? { user_metadata: { full_name: fullName } } : {}),
    },
    JWT_SECRET,
  );
}

const SEEDED_HANDBOOK_V1 = `# Refund Policy
Customers may request a full refund within 30 days of delivery with proof of purchase.

# Shipping SLA
Standard domestic orders ship within 2 business days from our Ohio warehouse.

# Support Hours
Live chat and email support operate Monday through Friday from 08:00 to 18:00 EST.

# Enterprise Escalation
Priority-1 production outages are escalated to the on-call engineer within 15 minutes.

# Legacy Fax Line
Our old fax line is deprecated and no longer monitored.
`;

const SEEDED_HANDBOOK_V2 = `# Refund Policy
Customers may request a full refund within 30 days of delivery with proof of purchase.

# Shipping SLA
Standard domestic orders ship within 1 business day from our Ohio or Nevada warehouses.

# Support Hours
Live chat and email support operate Monday through Friday from 08:00 to 18:00 EST.
`;

test(
  "CC-3 exit: handbook import -> review queue -> bulk approve -> lifts 15% ground-truth floor & unpauses sleep cycle",
  { skip },
  () =>
    inTx(async (s) => {
      const jwtVerifier = new SupabaseJwtVerifier({
        jwtSecret: JWT_SECRET,
        audience: "authenticated",
      });
      const embedder = new StubEmbedder();
      const tx = savepointTx(s.client, { role: "zg_api" });
      const api = buildServer(
        {
          tx,
          embedder,
          chat: new StubChat(),
          authenticate: bearerAuth(new Map()),
          jwtVerifier,
          secretsMasterKey: MASTER_KEY,
          sme: { enabled: true, processPassiveInline: true },
        },
        { logger: false },
      );
      const apiUrl = await api.listen({ host: "127.0.0.1", port: 0 });
      const ui = await startControlCenterServer({ apiBaseUrl: apiUrl, host: "127.0.0.1", port: 0 });

      try {
        const founderJwt = makeJwt("cc3-founder", "founder@acme.io", "Ada Founder");
        const memberJwt = makeJwt("cc3-member", "member@acme.io", "Sam Member");
        const otherJwt = makeJwt("cc3-other", "other@beta.io", "Bob Other");

        const founder = new SmeApiClient({ baseUrl: ui.url, token: founderJwt });
        const member = new SmeApiClient({ baseUrl: ui.url, token: memberJwt });
        const other = new SmeApiClient({ baseUrl: ui.url, token: otherJwt });

        // 1. Create two isolated SMEs and add a non-admin member to Acme
        const acme = await founder.createTenant({ name: "Acme Handbook SME" });
        const beta = await other.createTenant({ name: "Beta Org" });
        founder.setTenantId(acme.tenant_id);
        member.setTenantId(acme.tenant_id);
        other.setTenantId(beta.tenant_id);

        await founder.addMember(acme.tenant_id, {
          user_id: "cc3-member",
          email: "member@acme.io",
          display_name: "Sam Member",
          role: "member",
        });

        // 2. Seed 12 unverified active notes in Acme so the tenant starts below the 15% floor
        const seedTexts = Array.from(
          { length: 12 },
          (_, i) => `Unverified operational note #${i + 1} captured before onboarding.`,
        );
        const seedVecs = await embedder.embed(seedTexts);
        await s.as("zg_api", acme.tenant_id);
        for (let i = 0; i < seedTexts.length; i++) {
          await s.client.query(
            `INSERT INTO atomic_notes (tenant_id, content, title, summary, ring, status, embedding)
             VALUES ($1::uuid, $2, $3, $3, 'connective', 'active', $4::vector)`,
            [acme.tenant_id, seedTexts[i], `Seed note ${i + 1}`, toVectorLiteral(seedVecs[i]!)],
          );
        }
        await s.as("superuser");

        // Confirm live floor meter reports paused before approvals
        const beforeFloor = (await founder.getGroundTruthFloor()).floor;
        assert.equal(beforeFloor.active_notes, 12);
        assert.equal(beforeFloor.verified_notes, 0);
        assert.equal(beforeFloor.any_paused, true);
        assert.ok(beforeFloor.needed_overall >= 2);

        // Confirm sleep-cycle floor evaluator pauses the cluster
        await s.as("zg_worker", acme.tenant_id);
        {
          const { rows } = await s.client.query<{ stats: { paused_clusters: unknown[] } }>(
            `SELECT zg_ground_truth_evaluate(NULL, false) AS stats`,
          );
          assert.equal(rows[0]?.stats.paused_clusters.length, 1);
        }
        await s.as("superuser");

        // 3. Role enforcement: member cannot import documents (403)
        await assert.rejects(
          () =>
            member.importDocument({
              filename: "handbook.md",
              content_text: SEEDED_HANDBOOK_V1,
            }),
          (err: unknown) => err instanceof SmeApiError && err.status === 403,
        );

        // 4. Founder imports the seeded handbook
        const imported = await founder.importDocument({
          filename: "handbook.md",
          content_text: SEEDED_HANDBOOK_V1,
          tags: ["handbook"],
        });
        assert.equal(imported.job.status, "ready");
        assert.equal(imported.job.chunk_count, 5);
        assert.equal(imported.proposals.length, 5);
        assert.equal(imported.skipped_unchanged, 0);
        assert.ok(imported.proposals.every((p) => p.source_name === "handbook.md"));
        assert.ok(imported.proposals.every((p) => p.source_excerpt.length > 0));
        assert.ok(
          imported.proposals.every((p) => p.external_ref_id?.startsWith("doc:handbook-md#")),
        );

        // 5. Cross-tenant isolation: Beta cannot see Acme's proposals or jobs
        const betaQueue = await other.listProposedNotes({ status: "pending" });
        assert.equal(betaQueue.proposals.length, 0);
        const betaJobs = await other.listImportJobs();
        assert.equal(betaJobs.jobs.length, 0);

        // Member can read pending proposals, but cannot approve them
        const memberQueue = await member.listProposedNotes({ status: "pending" });
        assert.equal(memberQueue.proposals.length, 5);
        await assert.rejects(
          () =>
            member.decideProposal(imported.proposals[0]!.id, {
              action: "approve",
            }),
          (err: unknown) => err instanceof SmeApiError && err.status === 403,
        );

        // 6. Review decisions:
        //    - Bulk approve first 2 (Refund Policy, Shipping SLA) -> human_verified Tier 2
        //    - Edit & approve 3rd (Support Hours) -> human_verified Tier 2
        //    - Approve 4th (Enterprise Escalation) with lock_as_rule -> human_verified Tier 1 core
        //    - Reject 5th (Legacy Fax Line) -> not written to atomic_notes
        const bySection = new Map(imported.proposals.map((p) => [p.source_section, p]));
        const refundProp = bySection.get("Refund Policy")!;
        const shippingProp = bySection.get("Shipping SLA")!;
        const hoursProp = bySection.get("Support Hours")!;
        const escProp = bySection.get("Enterprise Escalation")!;
        const faxProp = bySection.get("Legacy Fax Line")!;

        const bulkRes = await founder.bulkDecideProposals({
          proposal_ids: [refundProp.id, shippingProp.id],
          action: "approve",
        });
        assert.equal(bulkRes.succeeded.length, 2, JSON.stringify(bulkRes.failed));
        assert.equal(bulkRes.failed.length, 0);

        const editRes = await founder.decideProposal(hoursProp.id, {
          action: "edit",
          content:
            "Live chat and email support operate Monday through Friday from 08:00 to 19:00 EST.",
          tags: ["support-hours", "handbook"],
        });
        assert.equal(editRes.decision.status, "edited_and_approved");

        const lockRes = await founder.decideProposal(escProp.id, {
          action: "approve",
          lock_as_rule: true,
        });
        assert.equal(lockRes.decision.status, "approved");

        const rejRes = await founder.decideProposal(faxProp.id, {
          action: "reject",
          review_note: "Deprecated channel",
        });
        assert.equal(rejRes.decision.status, "rejected");
        assert.equal(rejRes.decision.published_note_id, null);

        // Verify published notes have human_verified = true and proper tiers/rings
        const shippingNoteId = bulkRes.succeeded.find((d) => d.proposal_id === shippingProp.id)!
          .published_note_id!;
        const escNoteId = lockRes.decision.published_note_id!;

        await s.as("zg_api", acme.tenant_id);
        {
          const { rows } = await s.client.query<{
            id: string;
            human_verified: boolean;
            effective_tier: number;
            ring: string;
          }>(
            `SELECT id, human_verified, effective_tier, ring
               FROM atomic_notes
              WHERE id IN ($1::uuid, $2::uuid)`,
            [shippingNoteId, escNoteId],
          );
          const ship = rows.find((r) => r.id === shippingNoteId)!;
          const esc = rows.find((r) => r.id === escNoteId)!;
          assert.equal(ship.human_verified, true);
          assert.equal(ship.effective_tier, 2);
          assert.equal(esc.human_verified, true);
          assert.equal(esc.effective_tier, 1);
          assert.equal(esc.ring, "core");
        }
        await s.as("superuser");

        // 7. CC-3 Exit Gate: live floor meter is now clear AND next sleep evaluation is NOT paused!
        const afterFloor = (await founder.getGroundTruthFloor()).floor;
        assert.equal(afterFloor.active_notes, 16); // 12 seeded + 4 approved
        assert.equal(afterFloor.verified_notes, 4); // 4 / 16 = 25% >= 15%
        assert.equal(afterFloor.any_paused, false);
        assert.ok(afterFloor.overall_ratio >= 0.15);

        await s.as("zg_worker", acme.tenant_id);
        {
          const { rows } = await s.client.query<{ stats: { paused_clusters: unknown[] } }>(
            `SELECT zg_ground_truth_evaluate(NULL, false) AS stats`,
          );
          assert.equal(rows[0]?.stats.paused_clusters.length, 0);
        }

        // 8. Re-upload updates in place: 1 unchanged section skipped, 1 edited section flagged update_existing
        //    First attach an edge to shippingNoteId to verify carry-forward on supersede.
        await s.as("zg_api", acme.tenant_id);
        await s.client.query(
          `INSERT INTO memory_edges (tenant_id, source_note_id, target_note_id, relation_type, hebbian_weight)
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'topical_association', 0.75)`,
          [acme.tenant_id, shippingNoteId, escNoteId],
        );
        await s.as("superuser");

        const reimport = await founder.importDocument({
          filename: "handbook.md",
          content_text: SEEDED_HANDBOOK_V2,
          tags: ["handbook"],
        });
        // Refund Policy is unchanged -> skipped; Shipping SLA + Support Hours changed -> 2 proposals with update_existing
        assert.equal(reimport.skipped_unchanged, 1);
        assert.equal(reimport.proposals.length, 2);
        const updatedShipProp = reimport.proposals.find(
          (p) => p.source_section === "Shipping SLA",
        )!;
        assert.equal(updatedShipProp.dedupe_status, "update_existing");
        assert.equal(updatedShipProp.matched_note_id, shippingNoteId);

        const updateDecision = await founder.decideProposal(updatedShipProp.id, {
          action: "approve",
        });
        assert.equal(updateDecision.decision.superseded_note_id, shippingNoteId);
        const newShippingNoteId = updateDecision.decision.published_note_id!;
        assert.notEqual(newShippingNoteId, shippingNoteId);

        // Verify zero duplicate active notes, superseded_by edge, and carried-forward topical_association edge
        await s.as("zg_api", acme.tenant_id);
        {
          const { rows: activeRows } = await s.client.query<{ id: string }>(
            `SELECT id FROM atomic_notes
              WHERE tenant_id = $1::uuid
                AND external_ref_id = $2
                AND status = 'active'`,
            [acme.tenant_id, updatedShipProp.external_ref_id],
          );
          assert.equal(activeRows.length, 1);
          assert.equal(activeRows[0]?.id, newShippingNoteId);

          const { rows: edgeRows } = await s.client.query<{
            source_note_id: string;
            target_note_id: string;
            relation_type: string;
          }>(
            `SELECT source_note_id, target_note_id, relation_type
               FROM memory_edges
              WHERE tenant_id = $1::uuid
                AND (source_note_id = $2::uuid OR target_note_id = $2::uuid)`,
            [acme.tenant_id, newShippingNoteId],
          );
          assert.ok(
            edgeRows.some(
              (e) =>
                e.source_note_id === shippingNoteId &&
                e.target_note_id === newShippingNoteId &&
                e.relation_type === "superseded_by",
            ),
          );
          assert.ok(
            edgeRows.some(
              (e) =>
                e.source_note_id === newShippingNoteId &&
                e.target_note_id === escNoteId &&
                e.relation_type === "topical_association",
            ),
          );
        }
        await s.as("superuser");
      } finally {
        await ui.close();
        await api.close();
      }
    }),
);
