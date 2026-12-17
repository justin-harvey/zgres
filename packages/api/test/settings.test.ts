import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { StubChat, StubEmbedder } from "@zgres/llm";
import type { TxRunner } from "@zgres/store";
import { bearerAuth, buildServer, parseApiKeys } from "../src/server.ts";

const TENANT = "11111111-1111-4111-8111-111111111111";
const TENANT_KEY = "zg_tenant_only_key_for_settings_test";
const ADMIN_KEY = "zg_admin_key_for_settings_test";

const noopTx: TxRunner = async () => {
  throw new Error("DB should not be reached");
};

function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

function makeServer(opts: { readOnly?: boolean } = {}) {
  const keys = parseApiKeys(
    `${TENANT}:member:${sha256(TENANT_KEY)},${TENANT}:ops:${sha256(ADMIN_KEY)}:admin`,
  );
  return buildServer(
    {
      tx: noopTx,
      embedder: new StubEmbedder(),
      chat: new StubChat(),
      authenticate: bearerAuth(keys),
      readOnly: opts.readOnly,
    },
    { logger: false },
  );
}

test("settings and secrets routes reject unauthenticated callers with 401", async () => {
  const app = makeServer();
  try {
    for (const [method, url] of [
      ["GET", "/api/v1/settings/profile"],
      ["GET", "/api/v1/secrets"],
      ["GET", "/api/v1/settings/escalation"],
      ["GET", `/v1/admin/tenants/${TENANT}/escalation`],
    ] as const) {
      const res = await app.inject({ method, url });
      assert.equal(res.statusCode, 401, `${method} ${url} should return 401`);
    }
  } finally {
    await app.close();
  }
});

test("ESC-4 admin escalation routes reject tenant-scoped keys with 403", async () => {
  const app = makeServer();
  try {
    const res = await app.inject({
      method: "GET",
      url: `/v1/admin/tenants/${TENANT}/escalation`,
      headers: { authorization: `Bearer ${TENANT_KEY}` },
    });
    assert.equal(res.statusCode, 403);
    assert.equal(res.json().error, "admin_scope_required");

    const badId = await app.inject({
      method: "GET",
      url: "/v1/admin/tenants/not-a-uuid/escalation",
      headers: { authorization: `Bearer ${ADMIN_KEY}` },
    });
    assert.equal(badId.statusCode, 400);
    assert.equal(badId.json().error, "invalid_tenant_id");
  } finally {
    await app.close();
  }
});

test("read-only mode blocks writes to profile, secrets, and escalation policy with 403", async () => {
  const app = makeServer({ readOnly: true });
  try {
    for (const [method, url, payload] of [
      ["PATCH", "/api/v1/settings/profile", { name: "Blocked" }],
      [
        "PUT",
        "/api/v1/secrets/claude_api_key",
        { provider: "anthropic", value: "sk-ant-12345678" },
      ],
      ["PUT", "/api/v1/settings/escalation", { mode: "shadow" }],
      ["POST", "/api/v1/settings/escalation/test", {}],
    ] as const) {
      const res = await app.inject({
        method,
        url,
        headers: { authorization: `Bearer ${ADMIN_KEY}` },
        payload,
      });
      assert.equal(res.statusCode, 403, `${method} ${url} should be refused in read-only mode`);
    }
  } finally {
    await app.close();
  }
});
