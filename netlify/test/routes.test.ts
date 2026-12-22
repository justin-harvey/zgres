import assert from "node:assert/strict";
import { test } from "node:test";
import { isRoutedPath } from "../src/routes.ts";

test("routes the Control Center and memory API paths", () => {
  for (const p of [
    "/healthz",
    "/api/v1/review/conflicts",
    "/api/v1/review/conflicts/3f0c/resolve",
    "/api/v1/memory/graph",
    "/v1/memories/recall",
    "/v1/memories/hydrate-external",
    "/v1/metrics/context-efficiency",
    "/v1/graph/neighborhood/cc30dd46-4e97-41b3-8e6d-c1404562cab0",
  ]) {
    assert.equal(isRoutedPath(p), true, p);
  }
});

test("keeps operator-only and audit paths off the demo", () => {
  for (const p of [
    "/v1/governance/audit",
    "/v1/governance/health",
    "/v1/workers/sleep-cycle/trigger",
    "/v1/admin/tenants/x/escalation",
    "/metrics",
    "/v1/metrics/context-efficiency-extra",
    "/v1/graph/other",
    "/healthz/x",
  ]) {
    assert.equal(isRoutedPath(p), false, p);
  }
});
