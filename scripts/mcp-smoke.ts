/**
 * Smoke test for a running zettel-mcp over Streamable HTTP, with the official
 * MCP client: lists the tools, ingests a note, recalls it, and checks that an
 * unauthenticated request is refused.
 *
 *   ZG_MCP_URL=http://127.0.0.1:8788/mcp ZG_TOKEN=<token> pnpm mcp:smoke
 */
import assert from "node:assert/strict";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

const url = new URL(process.env.ZG_MCP_URL ?? "http://127.0.0.1:8788/mcp");
const token = process.env.ZG_TOKEN;
if (!token) throw new Error("ZG_TOKEN is required");

const anon = await fetch(url, {
  method: "POST",
  headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
});
assert.equal(anon.status, 401, "a request without a key is refused");

const client = new Client({ name: "zg-mcp-smoke", version: "0.1.0" });
await client.connect(
  new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  }),
);
const tools = (await client.listTools()).tools.map((t) => t.name).sort();
console.log("tools:", tools.join(", "));
assert.ok(tools.includes("tool_memory_recall"));

const call = async (name: string, args: Record<string, unknown>) => {
  const r = await client.callTool({ name, arguments: args });
  assert.notEqual(r.isError, true, `${name}: ${JSON.stringify(r.content)}`);
  return r.structuredContent as Record<string, unknown>;
};
const stamp = Date.now().toString(36);
const ing = await call("tool_memory_ingest", {
  content: `The MCP smoke run ${stamp} confirms that the zettel-mcp service answers over HTTP.`,
});
console.log("ingest:", ing.note_id, ing.action_taken);
const t0 = performance.now();
const rec = await call("tool_memory_recall", {
  query: `What does the MCP smoke run ${stamp} confirm?`,
  token_budget: 400,
});
console.log(`recall (${Math.round(performance.now() - t0)} ms): ${rec.finish_reason}`);
console.log(String(rec.answer).trim());
console.log("governance:", (rec.governance as { post_check?: string } | null)?.post_check);
assert.ok(
  (rec.context_note_ids as string[]).includes(String(ing.note_id)),
  "the new note was recalled",
);
await client.close();
console.log("mcp smoke: ok");
