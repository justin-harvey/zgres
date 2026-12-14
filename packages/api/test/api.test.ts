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
