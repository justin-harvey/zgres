import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import {
  cosine,
  EMBEDDING_DIMS,
  EmbeddingError,
  LlamaCppEmbedder,
  StubEmbedder,
  toVectorLiteral,
} from "../src/index.ts";

test("stub embedder is deterministic, unit length, 1024-d", async () => {
  const e = new StubEmbedder();
  const [a, b] = await e.embed(["Postgres CTE cycle guard", "Postgres CTE cycle guard"]);
  assert.ok(a && b);
  assert.equal(a.length, EMBEDDING_DIMS);
  assert.deepEqual(a, b);
  assert.ok(Math.abs(cosine(a, a) - 1) < 1e-9);
});

test("stub embedder puts shared-word texts closer than unrelated ones", async () => {
  const e = new StubEmbedder();
  const [base, near, far] = await e.embed([
    "recursive CTE cycle detection with an array accumulator",
    "cycle detection in a recursive CTE using an array",
    "sourdough bread needs a long cold fermentation",
  ]);
  assert.ok(base && near && far);
  assert.ok(cosine(base, near) > 0.5, `near ${cosine(base, near)}`);
  assert.ok(cosine(base, far) < 0.2, `far ${cosine(base, far)}`);
});

test("toVectorLiteral rejects non-finite components", () => {
  assert.equal(toVectorLiteral([0.5, -1]), "[0.5,-1]");
  assert.throws(() => toVectorLiteral([Number.NaN]), EmbeddingError);
});

async function fakeServer(
  handler: (body: { input: string[] }) => { status: number; json: unknown },
): Promise<{ url: string; close: () => Promise<void> }> {
  const srv = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
    });
    req.on("end", () => {
      const { status, json } = handler(JSON.parse(raw));
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(json));
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((r) => srv.close(() => r())),
  };
}

test("llama.cpp client orders by index and normalises", async () => {
  const s = await fakeServer(({ input }) => ({
    status: 200,
    json: {
      data: input
        .map((_, i) => ({ index: i, embedding: [3 + i, 4, ...new Array(2).fill(0)] }))
        .reverse(),
    },
  }));
  try {
    const e = new LlamaCppEmbedder({ baseUrl: s.url, dims: 4 });
    const [a, b] = await e.embed(["x", "y"]);
    assert.deepEqual(a, [0.6, 0.8, 0, 0]);
    assert.ok(b && Math.abs(Math.hypot(...b) - 1) < 1e-12);
  } finally {
    await s.close();
  }
});

test("llama.cpp client turns bad responses into EmbeddingError", async () => {
  const cases: { status: number; json: unknown }[] = [
    { status: 503, json: { error: "loading model" } },
    { status: 200, json: { data: [] } },
    { status: 200, json: { data: [{ index: 0, embedding: [1, 2] }] } },
  ];
  for (const c of cases) {
    const s = await fakeServer(() => c);
    try {
      const e = new LlamaCppEmbedder({ baseUrl: s.url, dims: 4 });
      await assert.rejects(e.embed(["x"]), EmbeddingError);
    } finally {
      await s.close();
    }
  }
  const down = new LlamaCppEmbedder({ baseUrl: "http://127.0.0.1:9", dims: 4, timeoutMs: 500 });
  await assert.rejects(down.embed(["x"]), EmbeddingError);
});
