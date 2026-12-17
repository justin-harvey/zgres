import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { bearerAuth, buildServer, SupabaseJwtVerifier, signHs256Jwt } from "@zgres/api";
import { SmeApiClient, SmeApiError, startControlCenterServer } from "@zgres/control-center";
import { StubChat, StubEmbedder, toVectorLiteral } from "@zgres/llm";
import { savepointTx } from "@zgres/store";
import { inTx, skip } from "./helpers.ts";

const JWT_SECRET = "cc4-conflict-cards-test-jwt-secret-0123456789";

function makeJwt(sub: string, email: string) {
  return signHs256Jwt(
    { sub, email, aud: "authenticated", exp: Math.floor(Date.now() / 1000) + 600 },
    JWT_SECRET,
  );
}

const isStatus = (status: number, error?: string) => (err: unknown) =>
  err instanceof SmeApiError &&
  err.status === status &&
  (error === undefined || JSON.stringify(err.body ?? "").includes(error));

test(
  "CC-4 conflict cards: one side-by-side card per contradiction; keep / reconcile / scope both supersede with audit",
  { skip },
  () =>
    inTx(async (s) => {
      const embedder = new StubEmbedder();
      const tx = savepointTx(s.client, { role: "zg_api" });
      const api = buildServer(
        {
          tx,
          embedder,
          chat: new StubChat(),
          authenticate: bearerAuth(new Map()),
          jwtVerifier: new SupabaseJwtVerifier({
            jwtSecret: JWT_SECRET,
            audience: "authenticated",
          }),
          secretsMasterKey: randomBytes(32),
        },
        { logger: false },
      );
      const apiUrl = await api.listen({ host: "127.0.0.1", port: 0 });
      const ui = await startControlCenterServer({ apiBaseUrl: apiUrl, host: "127.0.0.1", port: 0 });

      try {
        const founder = new SmeApiClient({
          baseUrl: ui.url,
          token: makeJwt("cf-founder", "f@acme.io"),
        });
        const member = new SmeApiClient({
          baseUrl: ui.url,
          token: makeJwt("cf-member", "m@acme.io"),
        });
        const other = new SmeApiClient({
          baseUrl: ui.url,
          token: makeJwt("cf-other", "o@beta.io"),
        });
        const acme = await founder.createTenant({ name: "Acme Conflicts" });
        const beta = await other.createTenant({ name: "Beta Conflicts" });
        founder.setTenantId(acme.tenant_id);
        member.setTenantId(acme.tenant_id);
        other.setTenantId(beta.tenant_id);
        await founder.addMember(acme.tenant_id, {
          user_id: "cf-member",
          email: "m@acme.io",
          display_name: "Member",
          role: "member",
        });

        // Seed four contradicting pairs as a superuser with the override (the
        // locked rule needs a Tier 1 tag). Older note first in each pair.
        await s.as("superuser", acme.tenant_id, true);
        const texts = [
          ["refund14", "Refunds are accepted within 14 days.", "refunds"],
          ["refund30", "Refunds are accepted within 30 days.", "refunds"],
          ["disc10", "Discounts are capped at 10 percent.", "pricing"],
          ["disc20", "Discounts may go up to 20 percent.", "pricing"],
          ["hours95", "Support hours are 9 to 5 Eastern.", "support"],
          ["hours86", "Support hours are 8 to 6 Eastern.", "support"],
          ["ship2", "Orders ship in 2 days.", "shipping"],
          ["ship5", "Orders ship in 5 days.", "shipping"],
        ] as const;
        const vecs = await embedder.embed(texts.map((t) => t[1]));
        const id: Record<string, string> = {};
        for (const [i, [key, content, tag]] of texts.entries()) {
          const { rows } = await s.q<{ id: string }>(
            `INSERT INTO atomic_notes (tenant_id, content, title, summary, ring, embedding, confidence)
             VALUES ($1, $2, $3, $2, 'connective', $4::vector, 0.8) RETURNING id`,
            [acme.tenant_id, content, key, toVectorLiteral(vecs[i]!)],
          );
          id[key] = rows[0]!.id;
          await s.q(
            `INSERT INTO tags (tenant_id, name, criticality_tier) VALUES ($1, $2, 2)
             ON CONFLICT (tenant_id, name) DO NOTHING`,
            [acme.tenant_id, tag],
          );
          await s.q(
            `INSERT INTO note_tags (tenant_id, note_id, tag_id, validated_by)
             SELECT $1, $2, id, 'seed' FROM tags WHERE tenant_id = $1 AND name = $3`,
            [acme.tenant_id, id[key], tag],
          );
        }
        // Lock the 10% discount note as a founder rule (Tier 1).
        await s.q(
          `INSERT INTO tags (tenant_id, name, criticality_tier) VALUES ($1, 'sme:founder_rule', 1)
           ON CONFLICT (tenant_id, name) DO NOTHING`,
          [acme.tenant_id],
        );
        await s.q(
          `INSERT INTO note_tags (tenant_id, note_id, tag_id, validated_by)
           SELECT $1, $2, id, 'seed' FROM tags WHERE tenant_id = $1 AND name = 'sme:founder_rule'`,
          [acme.tenant_id, id.disc10],
        );
        const edge = (a: string, b: string) =>
          s.q(
            `INSERT INTO memory_edges (tenant_id, source_note_id, target_note_id, relation_type, created_by)
             VALUES ($1, $2, $3, 'contradicts', 'seed')`,
            [acme.tenant_id, a, b],
          );
        // The refund pair is flagged in both directions: still ONE card.
        await edge(id.refund14!, id.refund30!);
        await edge(id.refund30!, id.refund14!);
        await edge(id.disc10!, id.disc20!);
        await edge(id.hours86!, id.hours95!);
        await edge(id.ship2!, id.ship5!);
        await s.as("superuser");

        // 1. One card per pair, A = older, B = newer, with source and lock state
        const listed = await founder.listConflicts();
        assert.equal(listed.conflicts.length, 4);
        const card = (key: string) =>
          listed.conflicts.find((c) => c.a.id === id[key] || c.b.id === id[key])!;
        const refund = card("refund14");
        assert.equal(refund.a.id, id.refund14);
        assert.equal(refund.b.id, id.refund30);
        assert.deepEqual(refund.a.tags, ["refunds"]);
        const hours = card("hours95");
        assert.equal(
          hours.a.id,
          id.hours95,
          "A is the older note even when the edge points B -> A",
        );
        const disc = card("disc10");
        assert.equal(disc.a.locked_rule, true);
        assert.equal(disc.a.tier, 1);
        assert.equal(disc.b.locked_rule, false);

        // Members can read but not resolve; other tenants see nothing
        assert.equal((await member.listConflicts()).conflicts.length, 4);
        await assert.rejects(
          () => member.resolveConflict(refund.conflict_id, { action: "keep_b" }),
          isStatus(403),
        );
        assert.equal((await other.listConflicts()).conflicts.length, 0);
        await assert.rejects(
          () => other.resolveConflict(refund.conflict_id, { action: "keep_b" }),
          isStatus(404),
        );
        await assert.rejects(
          () => founder.resolveConflict(hours.conflict_id, { action: "reconcile" }),
          isStatus(400),
        );

        // The API's savepoint runner leaves its role set; read back as superuser.
        const noteState = async (noteId: string) => {
          await s.as("superuser");
          return (
            await s.q<{ status: string; human_verified: boolean; tier: number }>(
              "SELECT status::text, human_verified, effective_tier AS tier FROM atomic_notes WHERE id = $1",
              [noteId],
            )
          ).rows[0]!;
        };
        const edgeExists = async (src: string, dst: string, rel: string) => {
          await s.as("superuser");
          return (
            (
              await s.q(
                "SELECT 1 FROM memory_edges WHERE source_note_id = $1 AND target_note_id = $2 AND relation_type = $3",
                [src, dst, rel],
              )
            ).rowCount === 1
          );
        };

        // 2. Keep B: A superseded (never deleted), B human_verified, history kept
        const keep = await founder.resolveConflict(refund.conflict_id, {
          action: "keep_b",
          reason: "30 days is current since the March policy change",
        });
        assert.deepEqual(keep.resolution.kept_note_ids, [id.refund30]);
        assert.deepEqual(keep.resolution.superseded_note_ids, [id.refund14]);
        assert.equal((await noteState(id.refund14!)).status, "superseded");
        assert.equal((await noteState(id.refund30!)).human_verified, true);
        assert.ok(await edgeExists(id.refund14!, id.refund30!, "superseded_by"));
        assert.ok(
          await edgeExists(id.refund14!, id.refund30!, "contradicts"),
          "contradicts edge stays as history",
        );
        assert.ok(keep.floor.verified_notes >= 1, "resolving counts toward the floor");
        await assert.rejects(
          () => founder.resolveConflict(refund.conflict_id, { action: "keep_a" }),
          isStatus(409),
        );

        // 3. Superseding a locked rule needs explicit confirmation; resolving never locks
        await assert.rejects(
          () => founder.resolveConflict(disc.conflict_id, { action: "keep_b" }),
          isStatus(409, "rule_confirmation_required"),
        );
        assert.equal((await noteState(id.disc10!)).status, "active");
        await founder.resolveConflict(disc.conflict_id, { action: "keep_b", confirm_rule: true });
        assert.equal((await noteState(id.disc10!)).status, "superseded");
        const disc20 = await noteState(id.disc20!);
        assert.equal(disc20.human_verified, true);
        assert.equal(disc20.tier, 2, "resolving is not locking");

        // 4. Reconcile: one new verified note supersedes both, Tier 2 tags carried
        const rec = await founder.resolveConflict(hours.conflict_id, {
          action: "reconcile",
          content_a: "Support hours are 8 to 6 Eastern on weekdays and 9 to 5 on Saturdays.",
        });
        const [recId] = rec.resolution.published_note_ids;
        assert.ok(recId);
        assert.equal((await noteState(id.hours95!)).status, "superseded");
        assert.equal((await noteState(id.hours86!)).status, "superseded");
        assert.equal((await noteState(recId)).human_verified, true);
        assert.ok(await edgeExists(id.hours95!, recId, "superseded_by"));
        assert.ok(await edgeExists(id.hours86!, recId, "superseded_by"));
        await s.as("superuser");
        const recTags = await s.q<{ name: string }>(
          "SELECT t.name FROM note_tags nt JOIN tags t ON t.id = nt.tag_id WHERE nt.note_id = $1",
          [recId],
        );
        assert.deepEqual(
          recTags.rows.map((r) => r.name),
          ["support"],
        );

        // 5. Both true in different cases: two scoped notes, no contradiction between them
        const ship = card("ship2");
        const scoped = await founder.resolveConflict(ship.conflict_id, {
          action: "scope_both",
          content_a: "US orders ship in 2 days.",
          content_b: "EMEA orders ship in 5 days.",
        });
        assert.equal(scoped.resolution.published_note_ids.length, 2);
        const [s1, s2] = scoped.resolution.published_note_ids as [string, string];
        assert.ok(await edgeExists(id.ship2!, s1, "superseded_by"));
        assert.ok(await edgeExists(id.ship5!, s2, "superseded_by"));
        assert.ok(
          !(await edgeExists(s1, s2, "contradicts")) && !(await edgeExists(s2, s1, "contradicts")),
        );

        // 6. Queue is empty, the interview gap scan agrees, and every choice is audited
        assert.equal((await founder.listConflicts()).conflicts.length, 0);
        assert.equal((await founder.getInterviewGaps()).gaps.summary_stats.open_contradictions, 0);
        await s.as("superuser");
        const audit = await s.q<{ action: string; actor: string; reason: string }>(
          `SELECT action, actor, reason FROM governance_audit_log
            WHERE tenant_id = $1 AND action LIKE 'conflict:%' ORDER BY id`,
          [acme.tenant_id],
        );
        assert.deepEqual(
          audit.rows.map((r) => r.action),
          ["conflict:keep_b", "conflict:keep_b", "conflict:reconcile", "conflict:scope_both"],
        );
        assert.match(audit.rows[0]!.reason, /March policy change/);
        assert.ok(audit.rows.every((r) => r.actor && r.actor !== "system"));
      } finally {
        await ui.close();
        await api.close();
      }
    }),
);
