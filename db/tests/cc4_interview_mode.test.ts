import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { bearerAuth, buildServer, SupabaseJwtVerifier, signHs256Jwt } from "@zgres/api";
import { SmeApiClient, SmeApiError, startControlCenterServer } from "@zgres/control-center";
import { StubChat, StubEmbedder, toVectorLiteral } from "@zgres/llm";
import { savepointTx } from "@zgres/store";
import { inTx, skip } from "./helpers.ts";

const JWT_SECRET = "cc4-integration-test-jwt-secret-0123456789";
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

test(
  "CC-4 exit: gap scan -> onboarding interview -> review queue -> explicit lock as rule -> visible in Memory Radar core",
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
        const founderJwt = makeJwt("cc4-founder", "founder@acme.io", "Ada Founder");
        const memberJwt = makeJwt("cc4-member", "member@acme.io", "Sam Member");
        const otherJwt = makeJwt("cc4-other", "other@beta.io", "Bob Other");

        const founder = new SmeApiClient({ baseUrl: ui.url, token: founderJwt });
        const member = new SmeApiClient({ baseUrl: ui.url, token: memberJwt });
        const other = new SmeApiClient({ baseUrl: ui.url, token: otherJwt });

        // 1. Create two isolated SMEs and add a non-admin member to Acme
        const acme = await founder.createTenant({ name: "Acme Interview SME" });
        const beta = await other.createTenant({ name: "Beta Org" });
        founder.setTenantId(acme.tenant_id);
        member.setTenantId(acme.tenant_id);
        other.setTenantId(beta.tenant_id);

        await founder.addMember(acme.tenant_id, {
          user_id: "cc4-member",
          email: "member@acme.io",
          display_name: "Sam Member",
          role: "member",
        });

        // 2. Seed Acme with:
        //    - An open contradiction between two active refund notes
        //    - A thin unverified cluster ("shipping", 1 unverified note)
        await tx({ tenant: acme.tenant_id, actor: "seed", role: "zg_api" }, async (db) => {
          const [e1, e2, e3] = await embedder.embed([
            "Legacy 14-day refund window",
            "Updated 30-day refund window",
            "Draft domestic shipping note",
          ]);
          const { rows: n1 } = await db.query<{ id: string }>(
            `INSERT INTO atomic_notes (content, title, summary, ring, status, embedding, confidence, human_verified)
             VALUES ($1, $2, $3, 'connective', 'active', $4::vector, 0.8, false)
             RETURNING id`,
            [
              "Legacy policy says refunds are accepted for 14 days.",
              "Legacy 14-day refund policy",
              "Refunds accepted within 14 days.",
              toVectorLiteral(e1!),
            ],
          );
          const { rows: n2 } = await db.query<{ id: string }>(
            `INSERT INTO atomic_notes (content, title, summary, ring, status, embedding, confidence, human_verified)
             VALUES ($1, $2, $3, 'connective', 'active', $4::vector, 0.8, false)
             RETURNING id`,
            [
              "Draft policy says refunds are accepted for 30 days.",
              "Draft 30-day refund policy",
              "Refunds accepted within 30 days.",
              toVectorLiteral(e2!),
            ],
          );
          const { rows: n3 } = await db.query<{ id: string }>(
            `INSERT INTO atomic_notes (content, title, summary, ring, status, embedding, confidence, human_verified)
             VALUES ($1, $2, $3, 'exterior', 'active', $4::vector, 0.7, false)
             RETURNING id`,
            [
              "Orders usually ship in 2 days from Ohio.",
              "Draft domestic shipping note",
              "Domestic shipping takes 2 days.",
              toVectorLiteral(e3!),
            ],
          );

          await db.query(
            `INSERT INTO memory_edges (source_note_id, target_note_id, relation_type, hebbian_weight, created_by)
             VALUES ($1::uuid, $2::uuid, 'contradicts', 0.9, 'seed')`,
            [n1[0]!.id, n2[0]!.id],
          );

          const { rows: tRefund } = await db.query<{ id: string }>(
            `INSERT INTO tags (name, criticality_tier) VALUES ('refunds', 2) RETURNING id`,
          );
          const { rows: tShip } = await db.query<{ id: string }>(
            `INSERT INTO tags (name, criticality_tier) VALUES ('shipping', 2) RETURNING id`,
          );
          await db.query(
            `INSERT INTO note_tags (note_id, tag_id, validated_by)
             VALUES ($1::uuid, $3::uuid, 'seed'), ($2::uuid, $3::uuid, 'seed'), ($4::uuid, $5::uuid, 'seed')`,
            [n1[0]!.id, n2[0]!.id, tRefund[0]!.id, n3[0]!.id, tShip[0]!.id],
          );
        });

        // 3. Gap scan detects the contradiction, unverified areas, and thin clusters
        const gapRes = await founder.getInterviewGaps();
        assert.equal(gapRes.gaps.open_contradictions.length, 1);
        assert.equal(gapRes.gaps.summary_stats.open_contradictions, 1);
        assert.ok(
          gapRes.gaps.unverified_areas.some((u) => u.tag === "refunds"),
          "expected refunds in unverified_areas",
        );
        assert.ok(
          gapRes.gaps.thin_clusters.some((t) => t.tag === "shipping"),
          "expected shipping in thin_clusters",
        );

        // 4. Role enforcement: non-admin member cannot start an interview (403)
        await assert.rejects(
          () => member.startInterviewSession({ focus_topic: "refunds" }),
          (err: unknown) => err instanceof SmeApiError && err.status === 403,
        );

        // 5. Founder starts an interview; opening question targets the seeded contradiction
        const started = await founder.startInterviewSession();
        assert.equal(started.session.status, "active");
        assert.equal(started.messages.length, 1);
        assert.equal(started.messages[0]?.role, "agent");
        assert.equal(started.messages[0]?.gap_ref?.kind, "contradiction");
        assert.match(started.messages[0]!.content, /Legacy 14-day refund policy/);

        // 6. Founder answers with an authoritative policy; proposals land in the shared
        //    review queue (NOT directly in atomic_notes — D5 invariant)
        const preGraph = await founder.getMemoryGraph({ limit: 50 });
        const preNoteCount = preGraph.nodes.length;

        const replied = await founder.replyInterviewSession(started.session.id, {
          answer:
            "All standard orders are always eligible for a full refund within 30 days of delivery. Custom orders are never refundable.",
        });
        assert.equal(replied.proposals.length, 1);
        const proposal = replied.proposals[0]!;
        assert.equal(proposal.source_kind, "interview");
        assert.equal(proposal.interview_session_id, started.session.id);
        assert.equal(proposal.status, "pending");
        assert.equal(proposal.suggest_lock_as_rule, true);
        assert.equal(
          proposal.lock_as_rule,
          false,
          "must never auto-lock without explicit approval",
        );

        // Verify agent did NOT write directly to atomic_notes
        const midGraph = await founder.getMemoryGraph({ limit: 50 });
        assert.equal(midGraph.nodes.length, preNoteCount);

        // Verify proposal appears in the unified Review Queue filtered by source_kind=interview
        const queue = await founder.listProposedNotes({
          status: "pending",
          sourceKind: "interview",
        });
        assert.ok(queue.proposals.some((p) => p.id === proposal.id));

        // Non-admin member cannot approve or lock a rule (403)
        await assert.rejects(
          () =>
            member.decideProposal(proposal.id, {
              action: "approve",
              lock_as_rule: true,
            }),
          (err: unknown) => err instanceof SmeApiError && err.status === 403,
        );

        // 7. Founder explicitly approves and locks the interview proposal as a Tier 1 rule
        const decided = await founder.decideProposal(proposal.id, {
          action: "approve",
          lock_as_rule: true,
          review_note: "Founder-locked refund rule from onboarding interview",
        });
        assert.equal(decided.decision.status, "approved");
        assert.ok(decided.decision.published_note_id);
        assert.ok(decided.floor.verified_notes >= 1);

        // 8. CC-4 EXIT GATE: locked rule is visible in the Memory Radar core with sme:founder_rule
        const postGraph = await founder.getMemoryGraph({ limit: 50 });
        const lockedNode = postGraph.nodes.find((n) => n.id === decided.decision.published_note_id);
        assert.ok(lockedNode, "expected locked rule in GET /api/v1/memory/graph");
        assert.equal(lockedNode.ring_tier, "core", "locked rule must sit in Memory Radar core");
        assert.ok(
          lockedNode.tags.includes("sme:founder_rule"),
          "locked rule must carry Tier 1 sme:founder_rule tag",
        );

        // 9. Complete session & verify cross-tenant RLS isolation
        const completed = await founder.completeInterviewSession(started.session.id);
        assert.equal(completed.session.status, "completed");

        const betaSessions = await other.listInterviewSessions();
        assert.equal(betaSessions.sessions.length, 0);
        await assert.rejects(
          () => other.getInterviewSession(started.session.id),
          (err: unknown) => err instanceof SmeApiError && err.status === 404,
        );
      } finally {
        await ui.close();
        await api.close();
      }
    }),
);
