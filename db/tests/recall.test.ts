// M3 exit criteria: hybrid recall (Query A), the weighted walk (Query B) with
// its cycle guard (doc 04 Test Case 3), the token-budgeted context builder,
// the SSE recall stream, and the neighbourhood inspector.
import assert from "node:assert/strict";
import { test } from "node:test";
import { bearerAuth, buildServer, newApiKey, parseApiKeys } from "@zgres/api";
import {
  ChatError,
  type ChatModel,
  type Embedder,
  EmbeddingError,
  StubChat,
  StubEmbedder,
  toVectorLiteral,
} from "@zgres/llm";
import { hybridSearch, neighborhood, savepointTx, traverse } from "@zgres/store";
import { inTx, type Session, skip, T0_NOTE, TENANT_A, TENANT_B } from "./helpers.ts";

const stub = new StubEmbedder();

/** Inserts an active note with its stub embedding, as zg_api in `tenant`. */
async function note(s: Session, tenant: string, content: string, extra = ""): Promise<string> {
  const [v] = await stub.embed([content]);
  await s.as("zg_api", tenant);
  const r = await s.one<{ id: string }>(
    `INSERT INTO atomic_notes (content, embedding, ring) VALUES ($1, $2::vector, 'core') RETURNING id`,
    [content, toVectorLiteral(v as number[])],
  );
  if (extra) {
    await s.as("superuser", tenant);
    await s.q(`UPDATE atomic_notes SET ${extra} WHERE id = $1`, [r.id]);
  }
  return r.id;
}

async function edge(
  s: Session,
  tenant: string,
  from: string,
  to: string,
  weight = 0.8,
  type = "extends",
): Promise<void> {
  await s.as("zg_api", tenant);
  await s.q(
    `INSERT INTO memory_edges (source_note_id, target_note_id, relation_type, hebbian_weight)
     VALUES ($1, $2, $3, $4)`,
    [from, to, type, weight],
  );
}

interface SseEvent {
  event: string;
  data: Record<string, unknown>;
}
function parseSse(body: string): SseEvent[] {
  return body
    .split("\n\n")
    .filter((b) => b.trim())
    .map((b) => {
      const event = b.match(/^event: (.+)$/m)?.[1] ?? "";
      const data = JSON.parse(b.match(/^data: (.+)$/m)?.[1] ?? "null");
      return { event, data };
    });
}

function api(s: Session, opts: { embedder?: Embedder; chat?: ChatModel } = {}) {
  const { token, entry } = newApiKey(TENANT_A, "agent-a");
  const app = buildServer({
    tx: savepointTx(s.client, { role: "zg_api" }),
    embedder: opts.embedder ?? stub,
    chat: opts.chat ?? new StubChat(),
    authenticate: bearerAuth(parseApiKeys(entry)),
  });
  return { app, headers: { authorization: `Bearer ${token}` } };
}

async function walk(s: Session, seeds: string[], maxHops = 3, maxForks = 3) {
  await s.as("zg_api", TENANT_A);
  return traverse(s.client, seeds, { maxHops, maxForks });
}

test("doc 04 Test Case 3: A->B->C->A terminates at max_hops 5", { skip }, async () => {
  await inTx(async (s) => {
    const a = await note(s, TENANT_A, "Node Alpha: zebracycle anchor about recursive walks.");
    const b = await note(s, TENANT_A, "Node Beta: second note in the loop.");
    const c = await note(s, TENANT_A, "Node Gamma: third note closes the loop.");
    await edge(s, TENANT_A, a, b, 0.9);
    await edge(s, TENANT_A, b, c, 0.9);
    await edge(s, TENANT_A, c, a, 0.9);

    const rows = await walk(s, [a], 5);
    assert.deepEqual(
      rows.map((r) => [r.note_id, r.depth]),
      [
        [a, 0],
        [b, 1],
        [c, 2],
      ],
    );
    for (const r of rows) assert.equal(new Set(r.path).size, r.path.length, "path repeats a note");

    // The same loop through the HTTP recall stream.
    const { app, headers } = api(s);
    const r = await app.inject({
      method: "POST",
      url: "/v1/memories/recall",
      headers,
      payload: { query: "zebracycle anchor", max_hops: 5 },
    });
    assert.equal(r.statusCode, 200, r.body);
    assert.match(String(r.headers["content-type"]), /^text\/event-stream/);
    const events = parseSse(r.body);
    assert.equal(events[0]?.event, "traversal_trace");
    assert.equal(events.at(-1)?.event, "complete");
    const done = events.at(-1)?.data as { context_note_ids: string[]; finish_reason: string };
    assert.equal(done.finish_reason, "stop");
    assert.ok(done.context_note_ids.includes(a));
    assert.equal(new Set(done.context_note_ids).size, done.context_note_ids.length);
  });
});

test("walk: seed without inbound edges still walks, depth cap holds", { skip }, async () => {
  await inTx(async (s) => {
    const chain: string[] = [];
    for (let i = 0; i < 5; i++) chain.push(await note(s, TENANT_A, `chain link ${i}`));
    for (let i = 0; i < 4; i++)
      await edge(s, TENANT_A, chain[i] as string, chain[i + 1] as string, 1);
    const rows = await walk(s, [chain[0] as string], 2);
    assert.deepEqual(
      rows.map((r) => r.depth),
      [0, 1, 2],
    );
    assert.deepEqual(
      (await walk(s, [chain[0] as string], 6)).map((r) => r.note_id),
      chain,
    );
  });
});

test("walk: max_forks caps fan-out, best edges first", { skip }, async () => {
  await inTx(async (s) => {
    const hub = await note(s, TENANT_A, "hub");
    const kids: string[] = [];
    for (let i = 0; i < 6; i++) {
      const k = await note(s, TENANT_A, `spoke ${i}`);
      kids.push(k);
      await edge(s, TENANT_A, hub, k, 0.3 + i * 0.1);
    }
    const two = await walk(s, [hub], 3, 2);
    assert.deepEqual(
      two.slice(1).map((r) => r.note_id),
      [kids[5], kids[4]],
    );
    assert.equal((await walk(s, [hub], 3, 6)).length, 7);
    // Out-of-range forks are clamped to 1..6.
    assert.equal((await walk(s, [hub], 3, 99)).length, 7);
    assert.equal((await walk(s, [hub], 3, 0)).length, 2);
  });
});

test(
  "walk: weight floor, superseded_by, inactive notes and tenants stop the walk",
  { skip },
  async () => {
    await inTx(async (s) => {
      const root = await note(s, TENANT_A, "root");
      const weak = await note(s, TENANT_A, "weak");
      const old = await note(s, TENANT_A, "old");
      const gone = await note(s, TENANT_A, "quarantined one", "status = 'quarantined'");
      const ok = await note(s, TENANT_A, "ok");
      await edge(s, TENANT_A, root, weak, 0.05); // 0.85 * 0.05 < 0.05 floor
      await edge(s, TENANT_A, root, old, 0.9, "superseded_by");
      await edge(s, TENANT_A, root, gone, 0.9);
      await edge(s, TENANT_A, root, ok, 0.9, "contradicts");
      const rows = await walk(s, [root], 3, 6);
      assert.deepEqual(
        rows.map((r) => [r.note_id, r.relation_type]),
        [
          [root, null],
          [ok, "contradicts"],
        ],
      );
      // Tenant B cannot walk from A's note: RLS hides the seed.
      await s.as("zg_api", TENANT_B);
      assert.deepEqual(await traverse(s.client, [root]), []);
    });
  },
);

test("walk: a note reached by two paths keeps its best one", { skip }, async () => {
  await inTx(async (s) => {
    const [a, b, c, d] = [
      await note(s, TENANT_A, "a"),
      await note(s, TENANT_A, "b"),
      await note(s, TENANT_A, "c"),
      await note(s, TENANT_A, "d"),
    ];
    await edge(s, TENANT_A, a, b, 0.9);
    await edge(s, TENANT_A, a, c, 0.5);
    await edge(s, TENANT_A, b, d, 0.9);
    await edge(s, TENANT_A, c, d, 0.9);
    const rows = await walk(s, [a], 3, 3);
    const dRow = rows.find((r) => r.note_id === d);
    assert.deepEqual(dRow?.path, [a, b, d]);
    assert.ok(Math.abs((dRow?.weight ?? 0) - 0.9 * 0.85 * 0.9 * 0.85) < 1e-9);
    assert.equal(rows.filter((r) => r.note_id === d).length, 1);
  });
});

test(
  "hybrid search fuses vector and lexical ranks, active and visible only",
  { skip },
  async () => {
    await inTx(async (s) => {
      const both = await note(s, TENANT_A, "Quokkaflux cycle guards use an array accumulator.");
      const lexOnly = await note(
        s,
        TENANT_A,
        "Totally different words but quokkaflux and an accumulator appear.",
      );
      await s.as("superuser");
      await s.q("UPDATE atomic_notes SET embedding = NULL WHERE id = $1", [lexOnly]);
      await note(s, TENANT_A, "Quokkaflux quarantined copy.", "status = 'quarantined'");
      await note(s, TENANT_B, "Quokkaflux in tenant B, array accumulator cycle guards.");

      await s.as("zg_api", TENANT_A);
      const q = "quokkaflux cycle guards array accumulator";
      const [v] = await stub.embed([q]);
      const hits = await hybridSearch(s.client, v as number[], q, { anchors: 10 });
      const ids = hits.map((h) => h.id);
      assert.equal(ids[0], both, "the note found by both sides ranks first");
      assert.ok(ids.includes(lexOnly), "lexical-only note is still found");
      const top = hits[0];
      assert.ok(top && top.semantic_rank === 1 && top.lexical_rank === 1);
      assert.ok(Math.abs((top?.rrf_score ?? 0) - 2 / 61) < 1e-9);
      const lex = hits.find((h) => h.id === lexOnly);
      assert.equal(lex?.semantic_rank, null);
      // Tenant B's identical note never appears, on either side.
      await s.as("superuser");
      const bId = (
        await s.one<{ id: string }>(
          "SELECT id FROM atomic_notes WHERE content LIKE 'Quokkaflux in tenant B%'",
        )
      ).id;
      await s.as("zg_api", TENANT_A);
      assert.ok(!ids.includes(bId));
      const lexIds = (
        await s.q<{ id: string }>("SELECT id FROM zg_recall_lexical($1, 200)", [q])
      ).rows.map((r) => r.id);
      assert.ok(
        lexIds.includes(both) && !lexIds.includes(bId),
        "definer lexical search is tenant-scoped",
      );
      await s.as("zg_api", null);
      assert.equal(
        (await s.q("SELECT id FROM zg_recall_lexical($1)", [q])).rowCount,
        0,
        "no tenant, no rows",
      );
      await s.as("zg_api", TENANT_A);
      // Lexical-only mode (embedder down) still finds both.
      // Lexical ORs the query's lexemes, so other notes sharing a word (e.g.
      // constitution notes on cycles) may follow, but the two full matches lead.
      const lexical = await hybridSearch(s.client, null, q, { anchors: 10 });
      assert.deepEqual(
        lexical
          .slice(0, 2)
          .map((h) => h.id)
          .sort(),
        [both, lexOnly].sort(),
      );
      // Below the similarity floor a vector neighbour is not a match.
      const [junk] = await stub.embed(["xylophonequartz zzyzx"]);
      assert.deepEqual(await hybridSearch(s.client, junk as number[], "xylophonequartz zzyzx"), []);
      // Stopword-only query: nothing lexical, no error.
      assert.deepEqual(await hybridSearch(s.client, null, "the of a"), []);
      // The constitution is readable by every tenant.
      const law = await hybridSearch(s.client, null, "secret exfiltration credentials", {
        anchors: 20,
      });
      assert.ok(law.some((h) => h.id === T0_NOTE));
    });
  },
);

test("recall SSE: trace, deltas, cited complete; budget honoured", { skip }, async () => {
  await inTx(async (s) => {
    const a = await note(
      s,
      TENANT_A,
      "Wombatgraph walks stop cycles with a path array. The array holds visited ids.",
    );
    const b = await note(s, TENANT_A, "Depth caps bound every wombatgraph walk to a few hops.");
    await edge(s, TENANT_A, a, b, 0.9);
    const { app, headers } = api(s);
    const r = await app.inject({
      method: "POST",
      url: "/v1/memories/recall",
      headers,
      payload: { query: "how does wombatgraph stop cycles", token_budget: 600 },
    });
    assert.equal(r.statusCode, 200, r.body);
    const events = parseSse(r.body);
    const names = events.map((e) => e.event);
    assert.equal(names[0], "traversal_trace");
    // M4: deltas, then the gate's verdict, then complete.
    assert.equal(names.at(-2), "governance_status");
    assert.ok(names.slice(1, -2).every((n) => n === "delta") && names.length > 4);
    const trace = events[0]?.data as Record<string, number | string>;
    assert.ok((trace.anchors_identified as number) >= 1);
    assert.equal(trace.semantic, "ok");
    assert.ok((trace.context_tokens as number) <= 600);
    assert.equal(typeof trace.execution_ms, "number");
    const answer = events
      .filter((e) => e.event === "delta")
      .map((e) => e.data.token)
      .join("");
    assert.match(answer, /\[1\]/);
    const done = events.at(-1)?.data as Record<string, unknown>;
    assert.deepEqual((done.citation_ids as string[]).slice(0, 1), [a]);
    assert.ok((done.context_note_ids as string[]).includes(b));
    assert.equal(done.model, "stub-extractive-v1");
    assert.equal(typeof done.ttft_ms, "number");
    assert.match(String(done.queue_touch_id), /^\d+$/);

    // A tight budget drops notes rather than overrun.
    const tight = parseSse(
      (
        await app.inject({
          method: "POST",
          url: "/v1/memories/recall",
          headers,
          payload: { query: "wombatgraph cycles depth", token_budget: 128 },
        })
      ).body,
    );
    const t = tight[0]?.data as Record<string, number>;
    assert.ok((t.context_tokens as number) <= 128);
  });
});

test(
  "recall SSE: no matches, model failure and embedder outage degrade cleanly",
  { skip },
  async () => {
    await inTx(async (s) => {
      await note(s, TENANT_A, "Narwhalindex notes are about sourdough timing.");
      const recallOnce = async (opts: Parameters<typeof api>[1], query: string) => {
        const { app, headers } = api(s, opts);
        const r = await app.inject({
          method: "POST",
          url: "/v1/memories/recall",
          headers,
          payload: { query, interactive: true },
        });
        assert.equal(r.statusCode, 200, r.body);
        return parseSse(r.body);
      };

      const none = await recallOnce({}, "xylophonequartz zzyzx");
      assert.equal((none.at(-1)?.data as { finish_reason: string }).finish_reason, "no_context");
      assert.equal((none[0]?.data as { interactive: string }).interactive, "unavailable");

      const broken: ChatModel = {
        model: "broken",
        // biome-ignore lint/correctness/useYield: fails before the first token
        async *stream() {
          throw new ChatError("chat request failed: ECONNREFUSED");
        },
      };
      const failed = await recallOnce({ chat: broken }, "narwhalindex sourdough");
      assert.deepEqual(
        failed.map((e) => e.event),
        ["traversal_trace", "error", "governance_status", "complete"],
      );
      const done = failed.at(-1)?.data as { finish_reason: string; context_note_ids: string[] };
      assert.equal(done.finish_reason, "synthesis_error");
      assert.equal(done.context_note_ids.length >= 1, true, "context is still returned");

      const down: Embedder = {
        model: "down",
        dims: 1024,
        embed: async () => {
          throw new EmbeddingError("embedding request failed");
        },
      };
      const lexical = await recallOnce({ embedder: down }, "narwhalindex sourdough");
      assert.equal((lexical[0]?.data as { semantic: string }).semantic, "unavailable");
      assert.ok((lexical[0]?.data as { anchors_identified: number }).anchors_identified >= 1);
    });
  },
);

test("recall: 401 and 400 before any database work", { skip }, async () => {
  await inTx(async (s) => {
    const { app, headers } = api(s);
    const unauth = await app.inject({
      method: "POST",
      url: "/v1/memories/recall",
      payload: { query: "x" },
    });
    assert.equal(unauth.statusCode, 401);
    for (const payload of [
      {},
      { query: "   " },
      { query: "x", max_hops: 7 },
      { query: "x", max_forks: 0 },
      { query: "x", token_budget: 50 },
      { query: "x", surprise: true },
    ]) {
      const r = await app.inject({ method: "POST", url: "/v1/memories/recall", headers, payload });
      assert.equal(r.statusCode, 400, JSON.stringify(payload));
    }
  });
});

test("neighbourhood: both directions, depth, caps, tenant scoping", { skip }, async () => {
  await inTx(async (s) => {
    const root = await note(s, TENANT_A, "root of the hood");
    const out = await note(s, TENANT_A, "outbound");
    const inb = await note(s, TENANT_A, "inbound");
    const far = await note(s, TENANT_A, "two hops away", "status = 'quarantined'");
    const other = await note(s, TENANT_B, "tenant B note");
    await edge(s, TENANT_A, root, out, 0.7, "topical_association");
    await edge(s, TENANT_A, inb, root, 0.6);
    await edge(s, TENANT_A, out, far, 0.5);

    const tx = savepointTx(s.client, { role: "zg_api" });
    const A = { tenant: TENANT_A, actor: "agent-a" };
    const one = await neighborhood(tx, A, root);
    assert.ok(one);
    assert.deepEqual(one.nodes.map((n) => n.id).sort(), [root, out, inb].sort());
    assert.equal(one.edges.length, 2);
    assert.equal(one.truncated, false);
    const two = await neighborhood(tx, A, root, { depth: 2 });
    const farNode = two?.nodes.find((n) => n.id === far);
    assert.equal(farNode?.depth, 2);
    assert.equal(farNode?.status, "quarantined");
    assert.equal(two?.edges.length, 3);
    const capped = await neighborhood(tx, A, root, { depth: 2, maxNodes: 2 });
    assert.equal(capped?.nodes.length, 2);
    assert.equal(capped?.truncated, true);
    assert.equal(await neighborhood(tx, A, other), null);

    const { app, headers } = api(s);
    const r = await app.inject({ url: `/v1/graph/neighborhood/${root}?depth=1`, headers });
    assert.equal(r.statusCode, 200, r.body);
    const body = r.json<{ root_id: string; nodes: { tier: number; decay_rate: number }[] }>();
    assert.equal(body.root_id, root);
    assert.equal(body.nodes[0]?.tier, 2);
    assert.equal(body.nodes[0]?.decay_rate, 0.015);
    const e = r.json<{ edges: { edge_type: string; hebbian_weight: number }[] }>().edges;
    assert.deepEqual(
      e.map((x) => [x.edge_type, x.hebbian_weight]),
      [
        ["topical_association", 0.7],
        ["extends", 0.6],
      ],
    );
    assert.equal(
      (await app.inject({ url: `/v1/graph/neighborhood/${other}`, headers })).statusCode,
      404,
    );
    assert.equal(
      (await app.inject({ url: "/v1/graph/neighborhood/nope", headers })).statusCode,
      400,
    );
    assert.equal(
      (await app.inject({ url: `/v1/graph/neighborhood/${root}?depth=9`, headers })).statusCode,
      400,
    );
    assert.equal((await app.inject({ url: `/v1/graph/neighborhood/${root}` })).statusCode, 401);
  });
});
