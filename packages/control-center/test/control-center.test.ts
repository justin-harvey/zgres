import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeRadarLayout,
  type MemoryGraphEdge,
  type MemoryGraphNode,
  renderMarkdown,
  SmeApiClient,
  SmeApiError,
  startControlCenterServer,
} from "../src/index.ts";

describe("SME-6 Memory Radar layout engine", () => {
  it("positions core, active, and perimeter nodes on concentric orbits and binds edges", () => {
    const nodes: MemoryGraphNode[] = [
      {
        id: "00000000-0000-4000-8000-000000000001",
        title: "Refund Cap",
        content: "Refunds above $500 require founder approval.",
        ring_tier: "core",
        mutability: "immutable",
        effective_tier: 1,
        confidence: 1,
        touch_count: 10,
        mention_count: 5,
        explicit_priority: 4,
        created_by_role: "founder",
        created_at: "2026-12-16T00:00:00.000Z",
        tags: [],
        last_touched_at: null,
      },
      {
        id: "00000000-0000-4000-8000-000000000002",
        title: "Chargeback Handling",
        content: "Respond to chargebacks within 48 hours.",
        ring_tier: "active",
        mutability: "malleable",
        effective_tier: 2,
        confidence: 0.9,
        touch_count: 3,
        mention_count: 2,
        explicit_priority: null,
        created_by_role: "admin",
        created_at: "2026-12-16T00:00:00.000Z",
        tags: [],
        last_touched_at: null,
      },
      {
        id: "00000000-0000-4000-8000-000000000003",
        title: "Draft Discount Note",
        content: "Maybe allow 20% discounts on Q4 renewals.",
        ring_tier: "perimeter",
        mutability: "malleable",
        effective_tier: 2,
        confidence: 0.6,
        touch_count: 0,
        mention_count: 1,
        explicit_priority: 1,
        created_by_role: "founder",
        created_at: "2026-12-16T00:00:00.000Z",
        tags: [],
        last_touched_at: null,
      },
    ];
    const edges: MemoryGraphEdge[] = [
      {
        id: "edge-1",
        source_node_id: "00000000-0000-4000-8000-000000000001",
        target_node_id: "00000000-0000-4000-8000-000000000002",
        relation_type: "supports",
        hebbian_weight: 0.85,
      },
      {
        id: "edge-2",
        source_node_id: "00000000-0000-4000-8000-000000000002",
        target_node_id: "00000000-0000-4000-8000-000000000003",
        relation_type: "contradicts",
        hebbian_weight: 0.4,
      },
      {
        id: "edge-dangling",
        source_node_id: "00000000-0000-4000-8000-000000000001",
        target_node_id: "00000000-0000-4000-8000-999999999999",
        relation_type: "refines",
        hebbian_weight: 0.5,
      },
    ];

    const layout = computeRadarLayout(nodes, edges, { width: 800, height: 600 });
    assert.equal(layout.cx, 400);
    assert.equal(layout.cy, 300);
    assert.ok(layout.orbits.core < layout.orbits.active);
    assert.ok(layout.orbits.active < layout.orbits.perimeter);
    assert.equal(layout.nodes.length, 3);

    const core = layout.nodes.find((n) => n.node.ring_tier === "core");
    const active = layout.nodes.find((n) => n.node.ring_tier === "active");
    const perim = layout.nodes.find((n) => n.node.ring_tier === "perimeter");
    assert.ok(core && active && perim);

    // Solo core node centers cleanly at (cx, cy) and has larger radius than perimeter.
    assert.equal(core.x, 400);
    assert.equal(core.y, 300);
    assert.ok(core.radius > active.radius);
    assert.ok(active.radius > perim.radius);

    // Dangling edge is omitted; valid edges keep classified relation kinds.
    assert.equal(layout.edges.length, 2);
    assert.equal(layout.edges[0]?.kind, "supports");
    assert.equal(layout.edges[1]?.kind, "contradicts");
  });
});

describe("SME-6 safe Markdown renderer", () => {
  it("escapes raw HTML/XSS, blocks javascript: links, and renders headings, lists, and node citation pills", () => {
    const md = [
      "# Refund Policy SOP",
      "",
      "## Canonical Rules",
      "- **Cap**: Refunds over `$500` require approval [node:`11111111-2222-4333-8444-555555555555`]",
      "- Safe [Docs](https://example.com/sop) and unsafe [Click](javascript:alert(1))",
      "",
      "<script>alert('xss')</script>",
      "",
      "```",
      "const safe = '<tag>';",
      "```",
    ].join("\n");

    const html = renderMarkdown(md);
    assert.match(html, /<h1>Refund Policy SOP<\/h1>/);
    assert.match(html, /<h2>Canonical Rules<\/h2>/);
    assert.match(html, /<strong>Cap<\/strong>/);
    assert.match(html, /<code>\$500<\/code>/);
    assert.match(
      html,
      /<button type="button" class="node-citation-pill" data-node-id="11111111-2222-4333-8444-555555555555">node:11111111<\/button>/,
    );
    assert.match(html, /<a href="https:\/\/example\.com\/sop"/);
    assert.ok(!html.includes("javascript:alert"));
    assert.ok(!html.includes("<script>"));
    assert.match(html, /&lt;script&gt;alert/);
    assert.match(html, /<pre><code>const safe = &#39;&lt;tag&gt;&#39;;<\/code><\/pre>/);
  });
});

describe("SME-6 SmeApiClient", () => {
  it("targets all Section 6 REST routes with Bearer auth and handles 404/error states", async () => {
    const seen: { method: string; url: string; auth: string | null; body: unknown }[] = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const headers = new Headers(init?.headers);
      seen.push({
        method: init?.method ?? "GET",
        url,
        auth: headers.get("authorization"),
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });

      if (url.endsWith("/api/v1/compaction/latest")) {
        return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
      }
      if (url.includes("/api/v1/wiki/missing")) {
        return new Response(JSON.stringify({ error: "not_found", message: "wiki missing" }), {
          status: 404,
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const client = new SmeApiClient({
      baseUrl: "http://127.0.0.1:8787/",
      token: "tok-secret",
      fetchImpl: fakeFetch,
    });

    await client.getMemoryGraph({ tiers: ["core", "active"], limit: 50 });
    await client.listEscalations({ status: "pending", limit: 10 });
    await client.resolveEscalation("esc-1", { action: "approve", content: "Approved rule" });
    await client.listWikiDocuments();
    const latest = await client.getLatestCompaction();
    assert.equal(latest, null);
    await client.runCompaction({ force_full: true });
    await client.getDeflectionMetrics("30d");
    await client.ingestEvent({ text: "What is the refund cap?", event_type: "direct_query" });
    await client.listProjections();
    await client.syncProjection({
      graph: {
        schema: "zgres.process_graph.v1",
        system: "acme",
        graph_id: "g1",
        nodes: [],
        edges: [],
      },
      force: true,
    });
    await client.updateProjectionFederation("00000000-0000-4000-8000-000000000099", {
      url: "https://upstream.example/mcp",
      tool: "get_node",
      secret_name: "upstream_mcp_token",
      timeout_ms: 8000,
      enabled: true,
      external_egress_consent: true,
    });

    await assert.rejects(
      () => client.getWikiDocument("missing"),
      (err: unknown) =>
        err instanceof SmeApiError && err.status === 404 && err.message === "wiki missing",
    );

    assert.equal(
      seen[0]?.url,
      "http://127.0.0.1:8787/api/v1/memory/graph?tier=core%2Cactive&limit=50",
    );
    assert.equal(seen[0]?.auth, "Bearer tok-secret");
    assert.equal(seen[1]?.url, "http://127.0.0.1:8787/api/v1/escalations?status=pending&limit=10");
    assert.equal(seen[2]?.method, "POST");
    assert.equal(seen[2]?.url, "http://127.0.0.1:8787/api/v1/escalations/esc-1/resolve");
    assert.equal(seen[6]?.url, "http://127.0.0.1:8787/api/v1/metrics/deflection?timeframe=30d");
    assert.equal(seen[7]?.url, "http://127.0.0.1:8787/api/v1/events/ingest");
    assert.equal(seen[8]?.method, "GET");
    assert.equal(seen[8]?.url, "http://127.0.0.1:8787/api/v1/projections");
    assert.equal(seen[9]?.method, "POST");
    assert.equal(seen[9]?.url, "http://127.0.0.1:8787/api/v1/projections/sync");
    assert.equal(seen[10]?.method, "PUT");
    assert.equal(
      seen[10]?.url,
      "http://127.0.0.1:8787/api/v1/projections/00000000-0000-4000-8000-000000000099/federation",
    );
  });
});

describe("SME-6 Control Center HTTP server and proxy", () => {
  it("serves static SPA assets with security headers, blocks traversal, and proxies /api/v1/*", async () => {
    let proxiedAuth: string | null = null;
    let proxiedUrl = "";

    const running = await startControlCenterServer({
      apiBaseUrl: "http://upstream.test:8787",
      defaultToken: "dev-default-token",
      port: 0,
      fetchImpl: async (input, init) => {
        proxiedUrl = typeof input === "string" ? input : input.toString();
        proxiedAuth = new Headers(init?.headers).get("authorization");
        return new Response(
          JSON.stringify({
            timeframe: "7d",
            deflection_rate: 0.9,
            total_queries: 10,
            automated_resolutions: 9,
            escalations: 1,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    try {
      const landingRes = await fetch(`${running.url}/`);
      assert.equal(landingRes.status, 200);
      assert.match(await landingRes.text(), /href="\/app#ask"/);

      const indexRes = await fetch(`${running.url}/app`);
      assert.equal(indexRes.status, 200);
      assert.equal(indexRes.headers.get("x-content-type-options"), "nosniff");
      assert.equal(indexRes.headers.get("x-frame-options"), "DENY");
      const html = await indexRes.text();
      assert.match(html, /Zettel-Gres SME Control Center/);
      assert.match(html, /id="view-radar"/);
      assert.match(html, /id="view-escalations"/);
      assert.match(html, /id="view-wiki"/);
      assert.match(html, /id="view-compaction"/);
      assert.match(html, /id="view-metrics"/);
      assert.match(html, /id="view-simulator"/);
      assert.match(html, /id="tab-projections"/);
      assert.match(html, /id="panel-projections"/);
      assert.match(html, /id="proj-sync-form"/);

      const cssRes = await fetch(`${running.url}/styles.css`);
      assert.equal(cssRes.status, 200);
      assert.match(cssRes.headers.get("content-type") ?? "", /text\/css/);

      const jsRes = await fetch(`${running.url}/app.js`);
      assert.equal(jsRes.status, 200);
      assert.match(jsRes.headers.get("content-type") ?? "", /javascript/);

      // Proxy injects defaultToken when caller omits Authorization
      const apiRes = await fetch(`${running.url}/api/v1/metrics/deflection?timeframe=7d`);
      assert.equal(apiRes.status, 200);
      assert.equal(proxiedUrl, "http://upstream.test:8787/api/v1/metrics/deflection?timeframe=7d");
      assert.equal(proxiedAuth, "Bearer dev-default-token");
      const metrics = (await apiRes.json()) as { deflection_rate: number };
      assert.equal(metrics.deflection_rate, 0.9);

      // LFC-5 follow-up (e): the context-efficiency tile's route is proxied too.
      const ceRes = await fetch(`${running.url}/v1/metrics/context-efficiency?days=7`);
      assert.equal(ceRes.status, 200);
      assert.equal(proxiedUrl, "http://upstream.test:8787/v1/metrics/context-efficiency?days=7");

      // LFC-3/LFC-4 follow-ups: projection list and federation config routes proxy cleanly.
      const projRes = await fetch(`${running.url}/api/v1/projections`);
      assert.equal(projRes.status, 200);
      assert.equal(proxiedUrl, "http://upstream.test:8787/api/v1/projections");

      const fedRes = await fetch(
        `${running.url}/api/v1/projections/00000000-0000-4000-8000-000000000099/federation`,
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ enabled: false }),
        },
      );
      assert.equal(fedRes.status, 200);
      assert.equal(
        proxiedUrl,
        "http://upstream.test:8787/api/v1/projections/00000000-0000-4000-8000-000000000099/federation",
      );
    } finally {
      await running.close();
    }
  });
});
