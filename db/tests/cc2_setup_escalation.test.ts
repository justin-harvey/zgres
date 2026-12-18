import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import test from "node:test";
import {
  bearerAuth,
  buildServer,
  parseApiKeys,
  SupabaseJwtVerifier,
  signHs256Jwt,
} from "@zgres/api";
import { SmeApiClient, SmeApiError, startControlCenterServer } from "@zgres/control-center";
import { parseAllowedEscalationHosts, StubChat, StubEmbedder } from "@zgres/llm";
import { resolveTenantSecret, savepointTx, type TxRunner } from "@zgres/store";
import { inTx, skip } from "./helpers.ts";

const JWT_SECRET = "cc2-integration-test-jwt-secret-0123456789";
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

function parseSse(body: string): { event: string; data: Record<string, unknown> }[] {
  const out: { event: string; data: Record<string, unknown> }[] = [];
  for (const block of body.split("\n\n")) {
    let event = "";
    let data = "";
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data += line.slice(5).trim();
    }
    if (event && data) out.push({ event, data: JSON.parse(data) });
  }
  return out;
}

test(
  "CC-2 exit: sign-up -> profile -> encrypted secrets -> tested escalation -> shadow -> live -> invite -> setup complete",
  { skip },
  () =>
    inTx(async (s) => {
      const shadowPromises: Promise<void>[] = [];
      const jwtVerifier = new SupabaseJwtVerifier({
        jwtSecret: JWT_SECRET,
        audience: "authenticated",
      });
      // One pg client serves the API and the background shadow job: queue the
      // transactions so their savepoints never interleave (LFC-5 telemetry
      // adds a write after `complete` while the shadow job may still run).
      const raw = savepointTx(s.client, { role: "zg_api" });
      let queue: Promise<unknown> = Promise.resolve();
      const tx: TxRunner = (ctx, fn) => {
        const run = queue.then(() => raw(ctx, fn));
        queue = run.catch(() => undefined);
        return run;
      };
      const api = buildServer(
        {
          tx,
          embedder: new StubEmbedder(),
          chat: new StubChat(),
          authenticate: bearerAuth(new Map()),
          jwtVerifier,
          secretsMasterKey: MASTER_KEY,
          escalationAllowedHosts: parseAllowedEscalationHosts("api.openai.com"),
          shadowExecHook: (p) => shadowPromises.push(p),
          sme: { enabled: true, processPassiveInline: true },
        },
        { logger: false },
      );
      const apiUrl = await api.listen({ host: "127.0.0.1", port: 0 });
      const ui = await startControlCenterServer({ apiBaseUrl: apiUrl, host: "127.0.0.1", port: 0 });

      try {
        const founderJwt = makeJwt("cc2-founder", "founder@acme.io", "Ada Founder");
        const otherJwt = makeJwt("cc2-other", "bob@other.io", "Bob Other");

        const founder = new SmeApiClient({ baseUrl: ui.url, token: founderJwt });
        const other = new SmeApiClient({ baseUrl: ui.url, token: otherJwt });

        // 1. Create two isolated SMEs
        const acme = await founder.createTenant({ name: "Acme Support" });
        const otherSme = await other.createTenant({ name: "Other Org" });
        founder.setTenantId(acme.tenant_id);
        other.setTenantId(otherSme.tenant_id);

        // 2. Step 1: update workspace profile
        const profRes = await founder.updateProfileSettings({
          name: "Acme Support SME",
          domain: "SaaS support",
          description: "Refunds, billing, and SLA rules.",
          owner_display_name: "Ada Lovelace",
        });
        assert.equal(profRes.profile.name, "Acme Support SME");
        assert.equal(profRes.profile.domain, "SaaS support");
        assert.equal(profRes.profile.setup_completed_at, null);

        // 3. Step 2: write-only encrypted secrets (Claude + escalation key)
        const savedClaude = await founder.upsertSecret("claude_api_key", {
          provider: "anthropic",
          value: "sk-ant-api03-secret-value-9942",
        });
        assert.equal(savedClaude.secret.last4, "9942");
        assert.equal(savedClaude.secret.storage_kind, "envelope");
        assert.equal("value" in savedClaude.secret, false);
        assert.equal("encrypted_value" in savedClaude.secret, false);

        const listed = await founder.listSecrets();
        assert.equal(listed.secrets.length, 1);
        assert.equal(listed.secrets[0]?.name, "claude_api_key");
        assert.equal(listed.secrets[0]?.last4, "9942");

        // RLS isolation: Bob in Other Org sees 0 secrets
        const otherSecrets = await other.listSecrets();
        assert.equal(otherSecrets.secrets.length, 0);

        // Decrypts accurately at call time inside Acme's tenant context
        const decrypted = await tx({ tenant: acme.tenant_id, actor: "api" }, (db) =>
          resolveTenantSecret(db, "claude_api_key", MASTER_KEY),
        );
        assert.equal(decrypted, "sk-ant-api03-secret-value-9942");

        // 4. Cross-family guardrail (ADR-0004 D3): Claude escalation refused while teacher is Claude
        await assert.rejects(
          () =>
            founder.updateEscalationSettings({
              mode: "shadow",
              endpoint_kind: "anthropic",
              endpoint_url: "https://api.anthropic.com",
              model_id: "claude-sonnet-4-5",
              model_family: "claude",
            }),
          (err: unknown) =>
            err instanceof SmeApiError && (err.status === 400 || err.status === 409),
        );

        // Host allow-list refusal (ADR-0004 D5): unlisted external host rejected with 400
        await assert.rejects(
          () =>
            founder.updateEscalationSettings({
              mode: "none",
              endpoint_kind: "openai_compatible",
              endpoint_url: "https://evil.example.net/v1",
              model_id: "gpt-4o-mini",
              model_family: "gpt",
            }),
          (err: unknown) => err instanceof SmeApiError && err.status === 400,
        );

        // Hosted endpoint without consent rejected when enabling shadow/live (ADR-0004 D4)
        await assert.rejects(
          () =>
            founder.updateEscalationSettings({
              mode: "live",
              endpoint_kind: "openai_compatible",
              endpoint_url: "https://api.openai.com/v1",
              model_id: "gpt-4o-mini",
              model_family: "gpt",
              external_egress_consent: false,
            }),
          (err: unknown) => err instanceof SmeApiError && err.status === 409,
        );

        // 5. Configure stub escalation model, test connection, enable shadow -> live
        await founder.updateEscalationSettings({
          mode: "shadow",
          endpoint_kind: "stub",
          model_id: "stub-strong-v1",
          model_family: "mistral",
        });

        const tested = await founder.testEscalationConnection();
        assert.equal(tested.test.ok, true);
        assert.equal(tested.test.streaming, true);
        assert.equal(tested.test.model_id, "stub-strong-v1");
        assert.ok(tested.policy?.last_test_at);

        // Seed two contradicting notes in Acme so recall triggers escalation
        const n1 = await fetch(`${ui.url}/v1/memories/ingest`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${founderJwt}`,
            "x-tenant-id": acme.tenant_id,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            content: "Refund policy window is 30 days after delivery for all annual plans.",
          }),
        });
        assert.equal(n1.status, 201);
        const { note_id: id1 } = (await n1.json()) as { note_id: string };

        const n2 = await fetch(`${ui.url}/v1/memories/ingest`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${founderJwt}`,
            "x-tenant-id": acme.tenant_id,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            content: "Refund policy window is 14 days after delivery for annual plans.",
          }),
        });
        assert.equal(n2.status, 201);
        const { note_id: id2 } = (await n2.json()) as { note_id: string };

        // Link them with a `contradicts` edge so the contradiction trigger fires
        await tx({ tenant: acme.tenant_id, actor: "test" }, async (db) => {
          await db.query(
            `INSERT INTO memory_edges (tenant_id, source_note_id, target_note_id, relation_type, hebbian_weight)
             VALUES ($1, $2, $3, 'contradicts', 0.9)`,
            [acme.tenant_id, id1, id2],
          );
        });

        // Shadow mode recall: fast model answers, shadow executes off the request path
        const shadowRecall = await fetch(`${ui.url}/v1/memories/recall`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${founderJwt}`,
            "x-tenant-id": acme.tenant_id,
            "content-type": "application/json",
          },
          body: JSON.stringify({ query: "What is the refund policy window?" }),
        });
        assert.equal(shadowRecall.status, 200);
        const shadowEvents = parseSse(await shadowRecall.text());
        const shadowComplete = shadowEvents.find((e) => e.event === "complete")?.data;
        assert.ok(shadowComplete);
        assert.equal(shadowComplete.model, "stub-extractive-v1");
        assert.equal(shadowComplete.escalated, undefined);

        // Wait for background shadow job and verify shadow report
        await Promise.all(shadowPromises);
        const report = await founder.getEscalationShadowReport();
        assert.equal(report.total_runs, 1);
        assert.equal(report.ok_runs, 1);
        assert.equal(report.triggers.contradictions, 1);

        // Switch to live mode -> recall escalates and discloses it
        await founder.updateEscalationSettings({ mode: "live" });
        const liveRecall = await fetch(`${ui.url}/v1/memories/recall`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${founderJwt}`,
            "x-tenant-id": acme.tenant_id,
            "content-type": "application/json",
          },
          body: JSON.stringify({ query: "What is the refund policy window?" }),
        });
        assert.equal(liveRecall.status, 200);
        const liveEvents = parseSse(await liveRecall.text());
        const liveComplete = liveEvents.find((e) => e.event === "complete")?.data;
        assert.ok(liveComplete);
        assert.equal(liveComplete.model, "stub-strong-v1");
        assert.equal((liveComplete.escalated as { reason: string }).reason, "contradictions");

        // Cap enforcement: setting max_escalations_per_hour=0 causes graceful fallback
        await founder.updateEscalationSettings({ max_escalations_per_hour: 0 });
        const cappedRecall = await fetch(`${ui.url}/v1/memories/recall`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${founderJwt}`,
            "x-tenant-id": acme.tenant_id,
            "content-type": "application/json",
          },
          body: JSON.stringify({ query: "What is the refund policy window?" }),
        });
        assert.equal(cappedRecall.status, 200);
        const cappedEvents = parseSse(await cappedRecall.text());
        const cappedComplete = cappedEvents.find((e) => e.event === "complete")?.data;
        assert.equal(cappedComplete?.model, "stub-extractive-v1");
        assert.equal((cappedComplete?.escalation_skipped as { reason: string }).reason, "cap");

        // 6. Invite teammate + mark setup complete
        await founder.addMember(acme.tenant_id, {
          user_id: "cc2-teammate",
          email: "sam@acme.io",
          display_name: "Sam Ops",
          role: "admin",
        });
        const doneProf = await founder.updateProfileSettings({ mark_setup_complete: true });
        assert.ok(doneProf.profile.setup_completed_at);

        // Audit history records secret + policy changes on the hash chain
        const escState = await founder.getEscalationSettings();
        assert.ok(escState.audit_history.some((a) => a.action === "secret:created"));
        assert.ok(escState.audit_history.some((a) => a.action.startsWith("escalation_policy:")));
      } finally {
        await ui.close();
        await api.close();
      }
    }),
);

test(
  "ADR-0004 D3 & ESC-4: two-way cross-family refusal in SQL and admin API key scope",
  { skip },
  () =>
    inTx(async (s) => {
      const tenantId = "33333333-3333-4333-8333-333333333333";
      const memberKey = "zg_member_key_esc4";
      const adminKey = "zg_admin_key_esc4";
      const sha = (v: string) => createHash("sha256").update(v).digest("hex");
      const keys = parseApiKeys(
        `${tenantId}:mem:${sha(memberKey)},${tenantId}:ops:${sha(adminKey)}:admin`,
      );
      const tx = savepointTx(s.client, { role: "zg_api" });
      const api = buildServer(
        {
          tx,
          embedder: new StubEmbedder(),
          chat: new StubChat(),
          authenticate: bearerAuth(keys),
          secretsMasterKey: MASTER_KEY,
        },
        { logger: false },
      );

      try {
        // Tenant key gets 403 on admin route
        const forbidden = await api.inject({
          method: "GET",
          url: `/v1/admin/tenants/${tenantId}/escalation`,
          headers: { authorization: `Bearer ${memberKey}` },
        });
        assert.equal(forbidden.statusCode, 403);

        // Admin key sets escalation family to "mistral"
        const ok = await api.inject({
          method: "PUT",
          url: `/v1/admin/tenants/${tenantId}/escalation`,
          headers: { authorization: `Bearer ${adminKey}` },
          payload: {
            mode: "shadow",
            endpoint_kind: "stub",
            model_id: "mistral-large",
            model_family: "mistral",
          },
        });
        assert.equal(ok.statusCode, 200);

        // Reverse cross-family check: teacher verdict / zg_assert_cross_family refuses "mistral-large-2"
        const workerTx = savepointTx(s.client, { role: "zg_worker" });
        await assert.rejects(
          () =>
            workerTx({ tenant: tenantId, actor: "worker" }, (db) =>
              db.query("SELECT zg_assert_cross_family($1)", ["mistral-large-2"]),
            ),
          (err: unknown) =>
            err instanceof Error &&
            (err as { code?: string }).code === "ZG000" &&
            err.message.includes("ERR-CROSS-FAMILY"),
        );

        // And saving tenant_sleep_policy with teacher_family="mistral" also fails with ERR-CROSS-FAMILY
        const conflict = await api.inject({
          method: "PUT",
          url: "/api/v1/settings/teacher",
          headers: { authorization: `Bearer ${adminKey}` },
          payload: { teacher_mode: "api", teacher_family: "mistral" },
        });
        assert.equal(conflict.statusCode, 409);
        assert.equal(conflict.json().error, "cross_family_conflict");
      } finally {
        await api.close();
      }
    }),
);
