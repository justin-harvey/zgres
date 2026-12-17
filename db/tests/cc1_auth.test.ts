import assert from "node:assert/strict";
import test from "node:test";
import { bearerAuth, buildServer, SupabaseJwtVerifier, signHs256Jwt } from "@zgres/api";
import { SmeApiClient, SmeApiError, startControlCenterServer } from "@zgres/control-center";
import { StubChat, StubEmbedder } from "@zgres/llm";
import { savepointTx } from "@zgres/store";
import { inTx, skip } from "./helpers.ts";

const JWT_SECRET = "cc1-integration-test-jwt-secret-0123456789";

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
  "CC-1 exit: two users in two SMEs cannot see each other's data in API, Control Center proxy, or SQL RLS",
  { skip },
  () =>
    inTx(async (s) => {
      const jwtVerifier = new SupabaseJwtVerifier({
        jwtSecret: JWT_SECRET,
        audience: "authenticated",
      });
      const api = buildServer(
        {
          tx: savepointTx(s.client, { role: "zg_api" }),
          embedder: new StubEmbedder(),
          chat: new StubChat(),
          authenticate: bearerAuth(new Map()),
          jwtVerifier,
          supabaseConfig: {
            url: "https://example.supabase.co",
            anonKey: "anon-public-key",
          },
          sme: { enabled: true, processPassiveInline: true },
        },
        { logger: false },
      );
      const apiUrl = await api.listen({ host: "127.0.0.1", port: 0 });
      const ui = await startControlCenterServer({ apiBaseUrl: apiUrl, host: "127.0.0.1", port: 0 });

      try {
        const aliceJwt = makeJwt("auth-alice", "alice@alpha.io", "Alice Alpha");
        const bobJwt = makeJwt("auth-bob", "bob@beta.io", "Bob Beta");

        const alice = new SmeApiClient({ baseUrl: ui.url, token: aliceJwt });
        const bob = new SmeApiClient({ baseUrl: ui.url, token: bobJwt });

        // Public auth config advertises Supabase Auth without leaking any secret.
        const cfg = await alice.getAuthConfig();
        assert.equal(cfg.supabase_auth_enabled, true);
        assert.equal(cfg.supabase_url, "https://example.supabase.co");
        assert.equal(cfg.supabase_anon_key, "anon-public-key");

        // Brand-new users have 0 SMEs until they create one.
        const aliceMe0 = await alice.getMe();
        assert.equal(aliceMe0.auth_kind, "jwt");
        assert.equal(aliceMe0.tenants.length, 0);

        // Accessing tenant-scoped API without an SME returns 403 no_tenant_membership.
        await assert.rejects(
          () => alice.getMemoryGraph(),
          (err: unknown) => err instanceof SmeApiError && err.status === 403,
        );

        // Alice creates SME Alpha; Bob creates SME Beta.
        const alpha = await alice.createTenant({ name: "Alpha Robotics SME" });
        const beta = await bob.createTenant({ name: "Beta Logistics SME" });
        assert.equal(alpha.role, "owner");
        assert.equal(beta.role, "owner");
        assert.notEqual(alpha.tenant_id, beta.tenant_id);

        alice.setTenantId(alpha.tenant_id);
        bob.setTenantId(beta.tenant_id);

        // Alice ingests a private fact into Alpha; Bob ingests a private fact into Beta.
        const aIngest = await alice.ingestEvent({
          event_id: "cc1-alpha-1",
          platform: "simulator",
          channel_id: "ops",
          platform_user_id: "alice-sim",
          resolved_role: "founder",
          event_type: "passive_message",
          text: "Alpha secret policy: cobalt turbine warranty is 90 days. #alpha",
        });
        assert.equal(aIngest.status, "processed");

        const bIngest = await bob.ingestEvent({
          event_id: "cc1-beta-1",
          platform: "simulator",
          channel_id: "ops",
          platform_user_id: "bob-sim",
          resolved_role: "founder",
          event_type: "passive_message",
          text: "Beta secret policy: freight customs cutoff is 16:00 UTC. #beta",
        });
        assert.equal(bIngest.status, "processed");

        // Each user sees only their own SME's nodes in the Control Center graph.
        const alphaGraph = await alice.getMemoryGraph();
        const betaGraph = await bob.getMemoryGraph();
        assert.ok(alphaGraph.nodes.some((n) => n.content.includes("cobalt turbine")));
        assert.ok(!alphaGraph.nodes.some((n) => n.content.includes("freight customs")));
        assert.ok(betaGraph.nodes.some((n) => n.content.includes("freight customs")));
        assert.ok(!betaGraph.nodes.some((n) => n.content.includes("cobalt turbine")));

        // Cross-tenant header spoofing is blocked with 403 tenant_forbidden.
        bob.setTenantId(alpha.tenant_id);
        await assert.rejects(
          () => bob.getMemoryGraph(),
          (err: unknown) => err instanceof SmeApiError && err.status === 403,
        );
        await assert.rejects(
          () => bob.listMembers(alpha.tenant_id),
          (err: unknown) => err instanceof SmeApiError && err.status === 403,
        );

        // Direct SQL RLS on tenant_members isolates tenants under zg_api.
        await s.as("zg_api", beta.tenant_id);
        const visibleToBeta = await s.q<{ tenant_id: string }>(
          "SELECT tenant_id FROM tenant_members",
        );
        assert.equal(visibleToBeta.rows.length, 1);
        assert.equal(visibleToBeta.rows[0]?.tenant_id, beta.tenant_id);

        // Default-deny RLS when no tenant GUC is set.
        await s.as("zg_api");
        const visibleToNone = await s.q("SELECT id FROM tenant_members");
        assert.equal(visibleToNone.rows.length, 0);
      } finally {
        await ui.close();
        await api.close();
      }
    }),
);

test(
  "CC-1 roles: owner/admin/member permissions, last-owner guard, and multi-SME switching",
  { skip },
  () =>
    inTx(async (s) => {
      const jwtVerifier = new SupabaseJwtVerifier({
        jwtSecret: JWT_SECRET,
        audience: "authenticated",
      });
      const api = buildServer(
        {
          tx: savepointTx(s.client, { role: "zg_api" }),
          embedder: new StubEmbedder(),
          chat: new StubChat(),
          authenticate: bearerAuth(new Map()),
          jwtVerifier,
          sme: { enabled: true, processPassiveInline: true },
        },
        { logger: false },
      );
      const apiUrl = await api.listen({ host: "127.0.0.1", port: 0 });
      const ui = await startControlCenterServer({ apiBaseUrl: apiUrl, host: "127.0.0.1", port: 0 });

      try {
        const aliceJwt = makeJwt("owner-alice", "alice@co.io", "Alice");
        const daveJwt = makeJwt("admin-dave", "dave@co.io", "Dave");
        const carolJwt = makeJwt("member-carol", "carol@co.io", "Carol");

        const alice = new SmeApiClient({ baseUrl: ui.url, token: aliceJwt });
        const dave = new SmeApiClient({ baseUrl: ui.url, token: daveJwt });
        const carol = new SmeApiClient({ baseUrl: ui.url, token: carolJwt });

        const sme1 = await alice.createTenant({ name: "SME One" });
        const sme2 = await alice.createTenant({ name: "SME Two" });

        // Alice belongs to both SMEs and can switch between them cleanly.
        const aliceTenants = await alice.listTenants();
        assert.equal(aliceTenants.tenants.length, 2);

        alice.setTenantId(sme1.tenant_id);
        const daveMember = await alice.addMember(sme1.tenant_id, {
          user_id: "admin-dave",
          email: "dave@co.io",
          display_name: "Dave",
          role: "admin",
        });
        const carolMember = await alice.addMember(sme1.tenant_id, {
          user_id: "member-carol",
          email: "carol@co.io",
          display_name: "Carol",
          role: "member",
        });

        // Carol (member) can read graph and members, but cannot run compaction or manage members.
        carol.setTenantId(sme1.tenant_id);
        const carolGraph = await carol.getMemoryGraph();
        assert.ok(Array.isArray(carolGraph.nodes));
        const carolMembers = await carol.listMembers(sme1.tenant_id);
        assert.equal(carolMembers.members.length, 3);

        await assert.rejects(
          () => carol.runCompaction(),
          (err: unknown) => err instanceof SmeApiError && err.status === 403,
        );
        await assert.rejects(
          () =>
            carol.addMember(sme1.tenant_id, {
              user_id: "eve",
              email: "eve@co.io",
              role: "member",
            }),
          (err: unknown) => err instanceof SmeApiError && err.status === 403,
        );

        // Dave (admin) can run compaction and manage members, but cannot grant owner or modify owner.
        dave.setTenantId(sme1.tenant_id);
        const compRes = await dave.runCompaction();
        assert.ok(compRes.job_id);

        await assert.rejects(
          () => dave.updateMemberRole(sme1.tenant_id, carolMember.id, "owner"),
          (err: unknown) => err instanceof SmeApiError && err.status === 403,
        );
        const aliceMember = carolMembers.members.find((m) => m.user_id === "owner-alice");
        assert.ok(aliceMember);
        await assert.rejects(
          () => dave.updateMemberRole(sme1.tenant_id, aliceMember.id, "member"),
          (err: unknown) => err instanceof SmeApiError && err.status === 403,
        );

        // Last-owner guard: Alice cannot demote or remove herself while sole owner (409).
        await assert.rejects(
          () => alice.updateMemberRole(sme1.tenant_id, aliceMember.id, "admin"),
          (err: unknown) => err instanceof SmeApiError && err.status === 409,
        );
        await assert.rejects(
          () => alice.removeMember(sme1.tenant_id, aliceMember.id),
          (err: unknown) => err instanceof SmeApiError && err.status === 409,
        );

        // Once Alice promotes Dave to owner, Alice can demote herself to admin cleanly.
        const promoted = await alice.updateMemberRole(sme1.tenant_id, daveMember.id, "owner");
        assert.equal(promoted.role, "owner");
        const demoted = await alice.updateMemberRole(sme1.tenant_id, aliceMember.id, "admin");
        assert.equal(demoted.role, "admin");

        // Switch Alice to SME Two and confirm member list is isolated to SME Two (only Alice).
        alice.setTenantId(sme2.tenant_id);
        const sme2Members = await alice.listMembers(sme2.tenant_id);
        assert.equal(sme2Members.members.length, 1);
        assert.equal(sme2Members.members[0]?.user_id, "owner-alice");
      } finally {
        await ui.close();
        await api.close();
      }
    }),
);
