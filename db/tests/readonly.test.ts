// Public-demo mode: a READ ONLY pool plus buildServer({ readOnly }) answers
// recall from committed data and records nothing; Postgres refuses writes.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { bearerAuth, buildServer, newApiKey, parseApiKeys } from "@zgres/api";
import { StubEmbedder } from "@zgres/llm";
import { poolTx } from "@zgres/store";
import pg from "pg";
import { skip, url } from "./helpers.ts";

test(
  "read-only pool: writes fail in Postgres, recall completes and skips its audit",
  { skip },
  async () => {
    const pool = new pg.Pool({ connectionString: url, max: 2 });
    try {
      const tx = poolTx(pool, { role: "zg_api", readOnly: true });
      const tenant = randomUUID();
      await assert.rejects(
        tx({ tenant, actor: "visitor" }, (db) =>
          db.query("INSERT INTO atomic_notes (content, ring) VALUES ('x', 'core')"),
        ),
        (err: { code?: string }) => err.code === "25006",
      );

      const { token, entry } = newApiKey(tenant, "visitor");
      const app = buildServer({
        tx,
        embedder: new StubEmbedder(),
        authenticate: bearerAuth(parseApiKeys(entry)),
        readOnly: true,
        corsOrigins: ["https://cc.example"],
      });
      const r = await app.inject({
        method: "POST",
        url: "/v1/memories/recall",
        headers: { authorization: `Bearer ${token}`, origin: "https://cc.example" },
        payload: { query: "what does the governance constitution require" },
      });
      assert.equal(r.statusCode, 200);
      // The SSE stream hijacks the reply; the CORS header must survive it.
      assert.equal(r.headers["access-control-allow-origin"], "https://cc.example");
      assert.doesNotMatch(r.body, /event: error/);
      assert.match(r.body, /"audit":"skipped_read_only"/);
      assert.match(r.body, /event: complete/);
    } finally {
      await pool.end();
    }
  },
);
