import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import test from "node:test";
import { bearerAuth, buildServer, SupabaseJwtVerifier, signHs256Jwt } from "@zgres/api";
import { SmeApiClient, SmeApiError, startControlCenterServer } from "@zgres/control-center";
import { StubChat, StubEmbedder } from "@zgres/llm";
import { createBackfillSource } from "@zgres/sme";
import { savepointTx } from "@zgres/store";
import { inTx, skip } from "./helpers.ts";

const JWT_SECRET = "cc5-integration-test-jwt-secret-0123456789";
const MASTER_KEY = randomBytes(32);
const BOT_TOKEN = "xoxb-cc5-test-bot-token";
const SIGNING_SECRET = "cc5-slack-signing-secret";
const TEAM_ID = "T0CC5TEST";

function makeJwt(sub: string, email: string) {
  return signHs256Jwt(
    { sub, email, aud: "authenticated", exp: Math.floor(Date.now() / 1000) + 600 },
    JWT_SECRET,
  );
}

const ts = (iso: string) => (Date.parse(iso) / 1000).toFixed(6);

/** A fake Slack Web API: one public + one private channel, a DM, and history. */
function fakeSlack() {
  const seen: string[] = [];
  let revoked = false;
  const fn = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = url.pathname.split("/").pop() ?? "";
    seen.push(method);
    const auth = new Headers(init.headers).get("authorization");
    assert.equal(auth, `Bearer ${BOT_TOKEN}`, "the decrypted bot token reaches Slack");
    const form = new URLSearchParams(typeof init.body === "string" ? init.body : "");
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    if (method === "auth.test")
      return json({ ok: true, team_id: TEAM_ID, team: "Tidewell Support" });
    if (method === "auth.revoke") {
      revoked = true;
      return json({ ok: true, revoked: true });
    }
    if (method === "conversations.list") {
      const priv = form.get("types")?.includes("private_channel");
      return json({
        ok: true,
        channels: [
          { id: "C0SUPPORT", name: "support", is_private: false },
          ...(priv ? [{ id: "G0LEADS", name: "leads", is_private: true }] : []),
        ],
      });
    }
    if (method === "conversations.history") {
      assert.equal(form.get("channel"), "C0SUPPORT");
      return json({
        ok: true,
        has_more: false,
        messages: [
          {
            ts: ts("2026-12-02T15:00:00Z"),
            user: "U0FOUNDER",
            text: "Refund policy: refunds on annual plans must be approved by a team lead within 30 days of renewal.",
          },
          {
            ts: ts("2026-12-02T15:05:00Z"),
            user: "U0MEMBER",
            text: "I think we always escalate P1 incidents to the on-call engineer within 15 minutes.",
          },
          { ts: ts("2026-12-02T15:06:00Z"), user: "U0FOUNDER", text: "thanks" },
          { ts: ts("2026-12-02T15:07:00Z"), user: "U0BOT", bot_id: "B1", text: "Deploy finished" },
        ],
      });
    }
    return json({ ok: false, error: `unexpected ${method}` });
  }) as typeof fetch;
  return { fn, seen, wasRevoked: () => revoked };
}

function slackSigned(rawBody: string, secret = SIGNING_SECRET) {
  const t = String(Math.floor(Date.now() / 1000));
  return {
    "content-type": "application/json",
    "x-slack-request-timestamp": t,
    "x-slack-signature": `v0=${createHmac("sha256", secret).update(`v0:${t}:${rawBody}`).digest("hex")}`,
  };
}

test(
  "CC-5 exit: connect Slack -> backfill a chosen channel into the review queue -> new messages arrive live -> disconnect",
  { skip },
  () =>
    inTx(async (s) => {
      const slack = fakeSlack();
      const backgroundJobs: Promise<unknown>[] = [];
      const tx = savepointTx(s.client, { role: "zg_api" });
      const api = buildServer(
        {
          tx,
          embedder: new StubEmbedder(),
          chat: new StubChat(),
          authenticate: bearerAuth(new Map()),
          jwtVerifier: new SupabaseJwtVerifier({
            jwtSecret: JWT_SECRET,
            audience: "authenticated",
          }),
          secretsMasterKey: MASTER_KEY,
          backfillHook: (p) => backgroundJobs.push(p),
          backfillSourceFactory: (platform, creds, ws) =>
            createBackfillSource(
              platform,
              { botToken: creds.bot_token, apiToken: creds.api_token, workspaceId: ws },
              { fetch: slack.fn, apiBaseUrl: "https://slack.test/api" },
            ),
          sme: { enabled: true, processPassiveInline: true },
        },
        { logger: false },
      );
      const apiUrl = await api.listen({ host: "127.0.0.1", port: 0 });
      const ui = await startControlCenterServer({ apiBaseUrl: apiUrl, host: "127.0.0.1", port: 0 });

      try {
        const founderJwt = makeJwt("cc5-founder", "founder@tidewell.io");
        const founder = new SmeApiClient({ baseUrl: ui.url, token: founderJwt });
        const member = new SmeApiClient({
          baseUrl: ui.url,
          token: makeJwt("cc5-member", "m@tidewell.io"),
        });
        const other = new SmeApiClient({
          baseUrl: ui.url,
          token: makeJwt("cc5-other", "o@beta.io"),
        });

        const acme = await founder.createTenant({ name: "Tidewell Support SME" });
        const beta = await other.createTenant({ name: "Beta Org" });
        founder.setTenantId(acme.tenant_id);
        member.setTenantId(acme.tenant_id);
        other.setTenantId(beta.tenant_id);
        await founder.addMember(acme.tenant_id, {
          user_id: "cc5-member",
          email: "m@tidewell.io",
          display_name: "Member",
          role: "member",
        });

        // Map the Slack founder so the noise gate treats them as leadership.
        const idRes = await fetch(`${apiUrl}/api/v1/identities`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${founderJwt}`,
            "x-tenant-id": acme.tenant_id,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            internal_user_id: "founder",
            role: "founder",
            platform: "slack",
            platform_user_id: "U0FOUNDER",
          }),
        });
        assert.ok(idRes.ok, `identity upsert: ${idRes.status}`);

        const slackBody = {
          platform: "slack" as const,
          bot_token: BOT_TOKEN,
          signing_secret: SIGNING_SECRET,
          privacy_notice_confirmed: true as const,
        };

        // 1. Roles + privacy notice are enforced
        await assert.rejects(
          () => member.connectPlatform(slackBody),
          (e: unknown) => e instanceof SmeApiError && e.status === 403,
        );
        await assert.rejects(
          () => founder.connectPlatform({ ...slackBody, privacy_notice_confirmed: false } as never),
          (e: unknown) => e instanceof SmeApiError && e.status === 400,
        );

        // 2. Connect: credentials are verified live and stored encrypted
        const listed0 = await founder.listConnections();
        assert.match(listed0.privacy_notice.text, /Direct messages and group DMs are never read/);
        const { connection } = await founder.connectPlatform(slackBody);
        assert.equal(connection.external_workspace_id, TEAM_ID);
        assert.equal(connection.display_name, "Tidewell Support");
        assert.equal(connection.webhook_path, `/api/v1/webhooks/slack/c/${connection.id}`);
        await assert.rejects(
          () => founder.connectPlatform(slackBody),
          (e: unknown) => e instanceof SmeApiError && e.status === 409,
        );
        {
          await s.as("superuser");
          const { rows } = await s.client.query<{ name: string; provider: string; enc: boolean }>(
            `SELECT name, provider, encrypted_value IS NOT NULL AS enc FROM tenant_secrets
              WHERE tenant_id = $1 ORDER BY name`,
            [acme.tenant_id],
          );
          assert.deepEqual(
            rows.map((r) => [r.name, r.provider, r.enc]),
            [
              [`platform.${connection.id}.bot_token`, "slack", true],
              [`platform.${connection.id}.signing_secret`, "slack", true],
            ],
          );
        }

        // Tenant isolation
        assert.equal((await other.listConnections()).connections.length, 0);
        await assert.rejects(
          () => other.listConnectionChannels(connection.id),
          (e: unknown) => e instanceof SmeApiError && e.status === 404,
        );

        // 3. Channel picker: public only unless asked; private needs the opt-in to backfill
        const pub = await founder.listConnectionChannels(connection.id);
        assert.deepEqual(
          pub.channels.map((c) => c.id),
          ["C0SUPPORT"],
        );
        const withPriv = await founder.listConnectionChannels(connection.id, true);
        assert.deepEqual(withPriv.channels.map((c) => c.kind).sort(), ["private", "public"]);
        await assert.rejects(
          () =>
            founder.startBackfill(connection.id, {
              channel_ids: ["G0LEADS"],
              oldest: "2026-12-01T00:00:00Z",
            }),
          (e: unknown) => e instanceof SmeApiError && e.status === 400,
        );
        await assert.rejects(
          () =>
            founder.startBackfill(connection.id, {
              channel_ids: ["D0DIRECT"],
              oldest: "2026-12-01T00:00:00Z",
            }),
          (e: unknown) => e instanceof SmeApiError && e.status === 400,
        );

        // 4. Backfill the chosen channel into the review queue
        const started = await founder.startBackfill(connection.id, {
          channel_ids: ["C0SUPPORT"],
          oldest: "2026-12-01T00:00:00Z",
          latest: "2026-12-08T00:00:00Z",
        });
        assert.equal(started.status, "pending");
        await Promise.all(backgroundJobs.splice(0));

        const jobs = (await founder.listConnectionJobs(connection.id)).jobs;
        assert.equal(jobs.length, 1);
        const job = jobs[0]!;
        assert.equal(job.status, "ready", job.error_message ?? "");
        assert.equal(job.source_kind, "platform");
        assert.equal(job.items_scanned, 3, "bot message never counted");
        assert.equal(job.items_captured, 1);
        assert.equal(job.items_dropped, 2);
        assert.deepEqual(job.drop_reasons, { non_leadership_role: 1, trivial_acknowledgment: 1 });
        assert.equal((job.progress as { phase?: string }).phase, "done");
        assert.ok(job.proposal_count >= 1);

        const queue = await founder.listProposedNotes({
          status: "pending",
          sourceKind: "platform",
        });
        assert.equal(queue.proposals.length, job.proposal_count);
        const p = queue.proposals[0]!;
        assert.equal(p.import_job_id, job.id);
        assert.match(p.content, /annual plans must be approved by a team lead/);
        assert.match(p.source_excerpt, /\] founder: Refund policy/);
        assert.doesNotMatch(p.source_excerpt, /U0FOUNDER|U0MEMBER|escalate P1/);
        assert.ok(p.proposed_tags.includes("platform:slack"), p.proposed_tags.join());
        assert.match(p.external_ref_id ?? "", /^platform:slack:/);

        // Approve it: becomes a human_verified Tier 2 note
        const approved = await founder.decideProposal(p.id, { action: "approve" });
        const publishedId = approved.decision.published_note_id!;
        assert.ok(publishedId);

        // Re-running the same range is idempotent (unchanged, no new proposals)
        await founder.startBackfill(connection.id, {
          channel_ids: ["C0SUPPORT"],
          oldest: "2026-12-01T00:00:00Z",
          latest: "2026-12-08T00:00:00Z",
        });
        await Promise.all(backgroundJobs.splice(0));
        const rerun = (await founder.listConnectionJobs(connection.id)).jobs[0]!;
        assert.equal(rerun.status, "ready");
        assert.equal(rerun.proposal_count, 0);
        assert.equal(rerun.unchanged_count, 1);

        // 5. New messages arrive live through the per-connection webhook
        const hookUrl = `${apiUrl}${connection.webhook_path}`;
        const liveEvent = (id: string, text: string, team = TEAM_ID) =>
          JSON.stringify({
            type: "event_callback",
            team_id: team,
            event_id: id,
            event_time: Math.floor(Date.now() / 1000),
            event: {
              type: "message",
              channel: "C0SUPPORT",
              user: "U0FOUNDER",
              text,
              ts: ts(new Date().toISOString()),
            },
          });

        const challengeBody = JSON.stringify({ type: "url_verification", challenge: "abc123" });
        const ch = await fetch(hookUrl, {
          method: "POST",
          headers: slackSigned(challengeBody),
          body: challengeBody,
        });
        assert.deepEqual(await ch.json(), { challenge: "abc123" });

        const bad = liveEvent("Ev0BAD", "Policy: never share invoices over chat.");
        assert.equal(
          (
            await fetch(hookUrl, {
              method: "POST",
              headers: slackSigned(bad, "wrong-secret"),
              body: bad,
            })
          ).status,
          401,
        );
        const wrongTeam = liveEvent(
          "Ev0TEAM",
          "Policy: never share invoices over chat.",
          "T0OTHER",
        );
        assert.equal(
          (
            await fetch(hookUrl, {
              method: "POST",
              headers: slackSigned(wrongTeam),
              body: wrongTeam,
            })
          ).status,
          403,
        );

        const live = liveEvent(
          "Ev0LIVE1",
          "New rule: invoices over $5,000 always need finance approval before sending.",
        );
        const liveRes = await fetch(hookUrl, {
          method: "POST",
          headers: slackSigned(live),
          body: live,
        });
        const liveJson = (await liveRes.json()) as { status: string; note_id?: string };
        assert.equal(liveRes.status, 200);
        assert.equal(liveJson.status, "processed");
        assert.ok(liveJson.note_id);
        {
          await s.as("superuser");
          const { rows } = await s.client.query<{ tenant_id: string; content: string }>(
            `SELECT tenant_id, content FROM atomic_notes WHERE id = $1`,
            [liveJson.note_id],
          );
          assert.equal(rows[0]?.tenant_id, acme.tenant_id);
          assert.match(rows[0]!.content, /finance approval/);
        }

        // Live capture off: passive messages are dropped at the door
        await founder.setConnectionLiveCapture(connection.id, false);
        const off = liveEvent(
          "Ev0LIVE2",
          "New rule: all refunds over $500 need a second approver.",
        );
        const offJson = (await (
          await fetch(hookUrl, { method: "POST", headers: slackSigned(off), body: off })
        ).json()) as {
          status: string;
          reason: string;
        };
        assert.deepEqual([offJson.status, offJson.reason], ["dropped", "live_capture_off"]);

        // 6. Disconnect and remove imported notes
        await assert.rejects(
          () => member.disconnectPlatform(connection.id, true),
          (e: unknown) => e instanceof SmeApiError && e.status === 403,
        );
        const dc = await founder.disconnectPlatform(connection.id, true);
        assert.equal(dc.secrets_deleted, 2);
        assert.equal(dc.notes_quarantined, 1);
        assert.equal(dc.notes_kept_locked, 0);
        assert.equal(dc.revocation.revoked, true);
        assert.ok(slack.wasRevoked());

        {
          await s.as("superuser");
          const { rows: n } = await s.client.query<{ status: string }>(
            `SELECT status::text FROM atomic_notes WHERE id = $1`,
            [publishedId],
          );
          assert.equal(n[0]?.status, "quarantined");
          const { rows: sec } = await s.client.query(
            `SELECT 1 FROM tenant_secrets WHERE tenant_id = $1`,
            [acme.tenant_id],
          );
          assert.equal(sec.length, 0);
          const { rows: audit } = await s.client.query<{ action: string }>(
            `SELECT action FROM governance_audit_log
              WHERE tenant_id = $1 AND action LIKE 'platform:%' ORDER BY id`,
            [acme.tenant_id],
          );
          assert.deepEqual(
            audit.map((a) => a.action),
            ["platform:connected", "platform:live_capture", "platform:disconnected"],
          );
        }

        const after = await fetch(hookUrl, {
          method: "POST",
          headers: slackSigned(live),
          body: live,
        });
        assert.equal(after.status, 404, "a disconnected connection's webhook is gone");
        assert.equal((await founder.listConnections()).connections.length, 0);
        assert.equal((await founder.listConnections(true)).connections[0]?.status, "disconnected");

        // Reconnecting the same workspace after a disconnect is allowed
        const again = await founder.connectPlatform(slackBody);
        assert.notEqual(again.connection.id, connection.id);
      } finally {
        await ui.close();
        await api.close();
      }
    }),
);
