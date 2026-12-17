import assert from "node:assert/strict";
import { test } from "node:test";
import { StubEmbedder } from "@zgres/llm";
import type { TxRunner } from "@zgres/store";
import { bearerAuth, buildServer, newApiKey, parseApiKeys } from "../src/server.ts";

const TENANT = "aaaaaaaa-0000-4000-8000-000000000001";

test("api keys: entries parse, tokens map to their tenant, junk is rejected", () => {
  const { token, entry } = newApiKey(TENANT, "agent-1");
  const auth = bearerAuth(parseApiKeys(` ${entry} ,`));
  assert.deepEqual(auth(`Bearer ${token}`), { tenant: TENANT, actor: "agent-1" });
  assert.equal(auth(`Bearer ${token}x`), null);
  assert.equal(auth(token), null);
  assert.equal(auth(undefined), null);
  assert.throws(() => parseApiKeys("not-a-uuid:a:00"));
  assert.throws(() => parseApiKeys(`${TENANT}:a b:${"0".repeat(64)}`));
});

test("api keys: the optional admin scope parses; any other scope is rejected", () => {
  const { token, entry } = newApiKey(TENANT, "reviewer", { admin: true });
  assert.ok(entry.endsWith(":admin"));
  assert.deepEqual(bearerAuth(parseApiKeys(entry))(`Bearer ${token}`), {
    tenant: TENANT,
    actor: "reviewer",
    admin: true,
  });
  assert.throws(() => parseApiKeys(`${TENANT}:a:${"0".repeat(64)}:root`));
  assert.throws(() => parseApiKeys(`${TENANT}:a:${"0".repeat(64)}:admin:x`));
});

test("sleep trigger and audit routes validate input before touching the database", async () => {
  const { token, entry } = newApiKey(TENANT, "agent-1");
  const tx = (async () => {
    throw new Error("database must not be reached");
  }) as unknown as TxRunner;
  const app = buildServer({
    tx,
    embedder: new StubEmbedder(),
    authenticate: bearerAuth(parseApiKeys(entry)),
  });
  const headers = { authorization: `Bearer ${token}` };
  const bad = [
    ["POST", "/v1/workers/sleep-cycle/trigger", { jobs: ["dream"] }],
    ["POST", "/v1/workers/sleep-cycle/trigger", { incremental: false }],
    ["POST", "/v1/workers/sleep-cycle/trigger", { confidence_threshold: 2 }],
    ["GET", "/v1/workers/sleep-cycle/not-a-uuid", undefined],
    ["GET", "/v1/governance/audit?status=pending", undefined],
  ] as const;
  for (const [method, url, payload] of bad) {
    const r = await app.inject({ method, url, headers, payload });
    assert.equal(r.statusCode, 400, `${method} ${url}: ${r.body}`);
  }
  const notAdmin = await app.inject({
    method: "POST",
    url: "/v1/governance/audit/1/resolve",
    headers,
    payload: { action: "acknowledge", reason: "ok" },
  });
  assert.equal(notAdmin.statusCode, 403);
  const noAuth = await app.inject({ method: "GET", url: "/v1/governance/audit" });
  assert.equal(noAuth.statusCode, 401);
});

function appWith(tx: TxRunner) {
  const { token, entry } = newApiKey(TENANT, "agent-1");
  const app = buildServer({
    tx,
    embedder: new StubEmbedder(),
    authenticate: bearerAuth(parseApiKeys(entry)),
  });
  return { app, headers: { authorization: `Bearer ${token}` } };
}

const neverTx: TxRunner = async () => {
  throw new Error("db should not be reached");
};

test("ingest: 401 without a valid key, before any database work", async () => {
  const { app } = appWith(neverTx);
  const r = await app.inject({
    method: "POST",
    url: "/v1/memories/ingest",
    payload: { content: "x" },
  });
  assert.equal(r.statusCode, 401);
});

test("ingest: schema rejects blank, NUL, unknown fields and bad hints", async () => {
  const { app, headers } = appWith(neverTx);
  for (const payload of [
    {},
    { content: "   " },
    { content: "a\u0000b" },
    { content: "ok", extra: 1 },
    { content: "ok", ring_hint: "inner" },
    { content: "ok", tier_hint: 3 },
  ]) {
    const r = await app.inject({ method: "POST", url: "/v1/memories/ingest", headers, payload });
    assert.equal(r.statusCode, 400, JSON.stringify(payload));
  }
});

test("ingest: a database outage before persistence is a 503, not a 201", async () => {
  const { app, headers } = appWith(async () => {
    throw new Error("connection refused");
  });
  const r = await app.inject({
    method: "POST",
    url: "/v1/memories/ingest",
    headers,
    payload: { content: "anything" },
  });
  assert.equal(r.statusCode, 503);
});

test("recall: 401 without a key and 400 on bad input, before any database work", async () => {
  const { app, headers } = appWith(neverTx);
  const unauth = await app.inject({
    method: "POST",
    url: "/v1/memories/recall",
    payload: { query: "x" },
  });
  assert.equal(unauth.statusCode, 401);
  for (const payload of [
    { query: "" },
    { query: "a\u0000b" },
    { query: "x".repeat(4001) },
    { query: "x", max_hops: 1.5 },
    { query: "x", token_budget: 20_000 },
    {
      query: "x",
      route_session_id: "not-a-uuid",
      selected_branch_id: "aaaaaaaa-0000-4000-8000-000000000001",
    },
    { query: "x", route_session_id: "aaaaaaaa-0000-4000-8000-000000000001" },
    { query: "x", selected_branch_id: "aaaaaaaa-0000-4000-8000-000000000001" },
  ]) {
    const r = await app.inject({ method: "POST", url: "/v1/memories/recall", headers, payload });
    assert.equal(r.statusCode, 400, JSON.stringify(payload).slice(0, 80));
  }
});

test("recall: a database failure before streaming is a 503, not a broken stream", async () => {
  const failing: TxRunner = async () => {
    throw new Error("connection refused");
  };
  const { app, headers } = appWith(failing);
  const r = await app.inject({
    method: "POST",
    url: "/v1/memories/recall",
    headers,
    payload: { query: "anything" },
  });
  assert.equal(r.statusCode, 503);
  assert.deepEqual(r.json(), { error: "recall_unavailable" });
});

test("neighborhood: 401, bad ids and bad params are rejected before the database", async () => {
  const { app, headers } = appWith(neverTx);
  const id = "aaaaaaaa-0000-4000-8000-0000000000ff";
  assert.equal((await app.inject({ url: `/v1/graph/neighborhood/${id}` })).statusCode, 401);
  for (const url of [
    "/v1/graph/neighborhood/not-a-uuid",
    `/v1/graph/neighborhood/${id}?depth=0`,
    `/v1/graph/neighborhood/${id}?depth=4`,
    `/v1/graph/neighborhood/${id}?max_nodes=1000`,
    `/v1/graph/neighborhood/${id}?unknown=1`,
  ]) {
    assert.equal((await app.inject({ url, headers })).statusCode, 400, url);
  }
});

test("healthz names the embedder and chat model", async () => {
  const { app } = appWith(neverTx);
  const r = await app.inject({ url: "/healthz" });
  assert.deepEqual(r.json(), { ok: true, embedder: "stub-hash-v1", chat: "stub-extractive-v1" });
});

test("read-only mode: writes are refused before the database, reads and recall pass the gate", async () => {
  const { token, entry } = newApiKey(TENANT, "visitor");
  const app = buildServer({
    tx: neverTx,
    embedder: new StubEmbedder(),
    authenticate: bearerAuth(parseApiKeys(entry)),
    readOnly: true,
    sme: { enabled: true },
  });
  const headers = { authorization: `Bearer ${token}` };
  const health = await app.inject({ method: "GET", url: "/healthz" });
  assert.equal(health.json().read_only, true);
  const writes = [
    ["POST", "/v1/memories/ingest", { content: "x" }],
    ["POST", "/api/v1/identities", { internal_user_id: "x" }],
    ["POST", "/api/v1/escalations/abc/resolve", { action: "reject" }],
    ["POST", "/api/v1/compaction/run", {}],
    ["POST", "/api/v1/events/ingest", {}],
    ["POST", "/v1/workers/sleep-cycle/trigger", {}],
    ["DELETE", "/v1/memories/x", undefined],
  ] as const;
  for (const [method, url, payload] of writes) {
    const r = await app.inject({ method, url, headers, payload });
    assert.equal(r.statusCode, 403, `${method} ${url}`);
    assert.equal(r.json().error, "read_only");
  }
  // Recall and hydrate get past the gate: bad bodies return 400 from the routes themselves.
  const recall = await app.inject({
    method: "POST",
    url: "/v1/memories/recall?x=1",
    headers,
    payload: {},
  });
  assert.equal(recall.statusCode, 400);
  const hydrate = await app.inject({
    method: "POST",
    url: "/v1/memories/hydrate",
    headers,
    payload: {},
  });
  assert.equal(hydrate.statusCode, 400);
});

test("recall fidelity and hydrate schemas validate inputs before touching the database", async () => {
  const { app, headers } = appWith(neverTx);
  const unauth = await app.inject({
    method: "POST",
    url: "/v1/memories/hydrate",
    payload: { note_ids: [TENANT] },
  });
  assert.equal(unauth.statusCode, 401);

  for (const payload of [
    {},
    { note_ids: [] },
    { note_ids: ["not-a-uuid"] },
    { note_ids: [TENANT], token_budget: 10 },
    { note_ids: [TENANT], extra: true },
  ]) {
    const r = await app.inject({ method: "POST", url: "/v1/memories/hydrate", headers, payload });
    assert.equal(r.statusCode, 400, JSON.stringify(payload));
  }

  const badFidelity = await app.inject({
    method: "POST",
    url: "/v1/memories/recall",
    headers,
    payload: { query: "test", fidelity: "raw" },
  });
  assert.equal(badFidelity.statusCode, 400);

  const badSummary = await app.inject({
    method: "POST",
    url: "/v1/memories/ingest",
    headers,
    payload: { content: "ok", summary: "   " },
  });
  assert.equal(badSummary.statusCode, 400);
});

test("writable mode: healthz does not claim read-only", async () => {
  const { app } = appWith(neverTx);
  const r = await app.inject({ method: "GET", url: "/healthz" });
  assert.equal(r.json().read_only, undefined);
});

test("cors: only listed origins get headers; preflight answers 204 with private-network", async () => {
  const { entry } = newApiKey(TENANT, "agent-1");
  const app = buildServer({
    tx: neverTx,
    embedder: new StubEmbedder(),
    authenticate: bearerAuth(parseApiKeys(entry)),
    corsOrigins: ["https://cc.example"],
  });
  const ok = await app.inject({
    method: "GET",
    url: "/healthz",
    headers: { origin: "https://cc.example" },
  });
  assert.equal(ok.headers["access-control-allow-origin"], "https://cc.example");
  const other = await app.inject({
    method: "GET",
    url: "/healthz",
    headers: { origin: "https://evil.example" },
  });
  assert.equal(other.headers["access-control-allow-origin"], undefined);
  const pre = await app.inject({
    method: "OPTIONS",
    url: "/v1/memories/ingest",
    headers: {
      origin: "https://cc.example",
      "access-control-request-method": "POST",
      "access-control-request-private-network": "true",
    },
  });
  assert.equal(pre.statusCode, 204);
  assert.match(String(pre.headers["access-control-allow-headers"]), /authorization/);
  assert.equal(pre.headers["access-control-allow-private-network"], "true");
  const none = buildServer({
    tx: neverTx,
    embedder: new StubEmbedder(),
    authenticate: bearerAuth(parseApiKeys(entry)),
  });
  const r = await none.inject({
    method: "GET",
    url: "/healthz",
    headers: { origin: "https://cc.example" },
  });
  assert.equal(r.headers["access-control-allow-origin"], undefined);
});
