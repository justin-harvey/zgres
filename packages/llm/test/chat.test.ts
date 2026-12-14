import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import {
  ChatError,
  chatFromEnv,
  embedQuery,
  LlamaCppChat,
  LlamaCppEmbedder,
  StubChat,
  StubEmbedder,
} from "../src/index.ts";

async function collect(it: AsyncIterable<string>): Promise<string> {
  let s = "";
  for await (const p of it) s += p;
  return s;
}

async function serve(handler: (body: unknown, res: ServerResponse) => void) {
  const seen: unknown[] = [];
  const srv = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
    });
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : null;
      seen.push(body);
      handler(body, res);
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  return {
    url,
    seen,
    close: () =>
      new Promise<void>((r) => {
        srv.closeAllConnections();
        srv.close(() => r());
      }),
  };
}

const sse = (res: ServerResponse, chunks: string[]) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const c of chunks) res.write(c);
  res.end();
};
const delta = (content: string) =>
  `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;

test("stub chat quotes the first sentence of each context block with its ref", async () => {
  const chat = new StubChat();
  const user =
    "Memory notes:\n\n[1] (core ring, tier 2, anchor)\nCycles stop at a path array. More text.\n\n" +
    "[2] (core ring, tier 2, hop 1 via extends)\nDepth caps bound the walk.\n\nQuestion: how?";
  const out = await collect(chat.stream([{ role: "user", content: user }]));
  assert.equal(out, "Cycles stop at a path array. [1] Depth caps bound the walk. [2]");
  assert.equal(
    await collect(chat.stream([{ role: "user", content: "Memory notes:\n\n\n\nQuestion: x" }])),
    "The stored memory does not cover this question.",
  );
  assert.equal(
    await collect(chat.stream([{ role: "user", content: "" }], { maxTokens: 2 })),
    "The stored ",
  );
});

test("llama.cpp chat streams delta content, ignores reasoning, stops at [DONE]", async () => {
  const s = await serve((_b, res) =>
    sse(res, [
      `data: ${JSON.stringify({ choices: [{ delta: { role: "assistant" } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "hmm" } }] })}\n\n`,
      delta("Hel"),
      // A chunk boundary in the middle of a line must not lose text.
      'data: {"choices":[{"delta":{"con',
      'tent":"lo [1]"}}]}\n\n',
      "data: [DONE]\n\n",
      delta("after done"),
    ]),
  );
  try {
    const chat = new LlamaCppChat({ baseUrl: s.url });
    const out = await collect(chat.stream([{ role: "user", content: "q" }], { maxTokens: 64 }));
    assert.equal(out, "Hello [1]");
    const body = s.seen[0] as { stream: boolean; max_tokens: number; messages: unknown[] };
    assert.equal(body.stream, true);
    assert.equal(body.max_tokens, 64);
    assert.equal(body.messages.length, 1);
  } finally {
    await s.close();
  }
});

test("llama.cpp chat surfaces HTTP and in-stream errors as ChatError", async () => {
  const bad = await serve((_b, res) => {
    res.writeHead(503);
    res.end("loading model");
  });
  const err = await serve((_b, res) =>
    sse(res, [delta("par"), `data: ${JSON.stringify({ error: { message: "ctx full" } })}\n\n`]),
  );
  try {
    await assert.rejects(
      collect(new LlamaCppChat({ baseUrl: bad.url }).stream([{ role: "user", content: "q" }])),
      (e: Error) => e instanceof ChatError && /503: loading model/.test(e.message),
    );
    await assert.rejects(
      collect(new LlamaCppChat({ baseUrl: err.url }).stream([{ role: "user", content: "q" }])),
      (e: Error) => e instanceof ChatError && /ctx full/.test(e.message),
    );
  } finally {
    await bad.close();
    await err.close();
  }
});

test("llama.cpp chat times out a stalled stream and stops quietly when aborted", async () => {
  const stall = await serve((_b, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(delta("first"));
    // never ends
  });
  try {
    const chat = new LlamaCppChat({ baseUrl: stall.url, idleTimeoutMs: 150 });
    await assert.rejects(
      collect(chat.stream([{ role: "user", content: "q" }])),
      (e: Error) => e instanceof ChatError && /stalled after 150 ms/.test(e.message),
    );
    const ctrl = new AbortController();
    const got: string[] = [];
    const slow = new LlamaCppChat({ baseUrl: stall.url, idleTimeoutMs: 10_000 });
    for await (const p of slow.stream([{ role: "user", content: "q" }], { signal: ctrl.signal })) {
      got.push(p);
      ctrl.abort();
    }
    assert.deepEqual(got, ["first"]);
  } finally {
    await stall.close();
  }
});

test("chat request failure is a ChatError; env picks stub or llama.cpp", async () => {
  await assert.rejects(
    collect(
      new LlamaCppChat({ baseUrl: "http://127.0.0.1:9" }).stream([{ role: "user", content: "q" }]),
    ),
    (e: Error) => e instanceof ChatError && /chat request failed/.test(e.message),
  );
  assert.equal(chatFromEnv({}).model, "stub-extractive-v1");
  assert.ok(chatFromEnv({ ZG_CHAT_URL: "http://x:1" }) instanceof LlamaCppChat);
});

test("queries get Qwen3's instruction prefix; documents and the stub do not", async () => {
  const s = await serve((body, res) => {
    const input = (body as { input: string[] }).input;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        data: input.map((_t, index) => ({ index, embedding: [1, ...new Array(1023).fill(0)] })),
      }),
    );
  });
  try {
    const e = new LlamaCppEmbedder({ baseUrl: s.url });
    await embedQuery(e, "how do cycles stop?");
    await e.embed(["doc text"]);
    const [q, d] = s.seen as { input: string[] }[];
    assert.equal(
      q?.input[0],
      "Instruct: Given a question, retrieve memory notes that answer it\nQuery:how do cycles stop?",
    );
    assert.equal(d?.input[0], "doc text");
    const bare = new LlamaCppEmbedder({ baseUrl: s.url, queryInstruction: null });
    await embedQuery(bare, "plain");
    assert.equal((s.seen[2] as { input: string[] }).input[0], "plain");
  } finally {
    await s.close();
  }
  const stub = new StubEmbedder();
  assert.deepEqual(await embedQuery(stub, "same text"), (await stub.embed(["same text"]))[0]);
});
