// M8: per-tenant config overrides (migration 0035, ADR-0001 D27).
// An owner can move a tenant's ring thresholds within bounds, only in a human
// admin session, and every change is on the audit chain with its reason.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type AdminCtx, CliError, configReset, configSet, configShow } from "@zgres/cli";
import { StubEmbedder, StubTeacher, toVectorLiteral } from "@zgres/llm";
import { runSleepRun, savepointTx } from "@zgres/store";
import {
  floorOff,
  inTx,
  type Session,
  SYSTEM_TENANT,
  skip,
  TENANT_A,
  TENANT_B,
} from "./helpers.ts";

const stub = new StubEmbedder();
const admin = (s: Session, actor = "owner-ana"): AdminCtx => ({
  tx: savepointTx(s.client),
  actor,
  role: "zg_admin",
});
const rings = (s: Session, tenant: string) =>
  runSleepRun(
    { tx: savepointTx(s.client, { role: "zg_worker" }), teachers: { api: new StubTeacher() } },
    { tenant, actor: "zg-worker" },
    null,
    { trigger: "manual", jobs: ["rings"] },
  );

let seq = 0;
async function note(s: Session, tenant: string, ring: string, touches: number): Promise<string> {
  const content = `Config fact ${++seq}: service ${seq * 11} listens on ${7000 + seq}.`;
  const [v] = await stub.embed([content]);
  await s.as("zg_api", tenant);
  const { id } = await s.one<{ id: string }>(
    `INSERT INTO atomic_notes (content, embedding, ring) VALUES ($1, $2::vector, $3) RETURNING id`,
    [content, toVectorLiteral(v as number[]), ring],
  );
  await s.as("superuser", tenant, true);
  await s.q("UPDATE atomic_notes SET touch_count = $2 WHERE id = $1", [id, touches]);
  return id;
}

async function edge(s: Session, tenant: string, a: string, b: string, w: number) {
  await s.as("zg_api", tenant);
  await s.q(
    `INSERT INTO memory_edges (source_note_id, target_note_id, relation_type, hebbian_weight)
     VALUES ($1, $2, 'topical_association', $3)`,
    [a, b, w],
  );
}

async function ringOf(s: Session, id: string): Promise<string> {
  await s.as("superuser");
  return (await s.one<{ ring: string }>("SELECT ring FROM atomic_notes WHERE id = $1", [id])).ring;
}

async function floorFor(s: Session, tenant: string): Promise<number> {
  await s.as("zg_worker", tenant);
  const r = await s.one<{ v: string }>("SELECT zg_config_num('ring_edge_floor_weight', 0.40) AS v");
  return Number(r.v);
}

/** A tenant whose only promotable edge sits at 0.30, under the 0.40 install floor. */
async function weakEdgeTenant(s: Session, tenant: string) {
  const hub = await note(s, tenant, "connective", 0);
  const candidate = await note(s, tenant, "exterior", 3);
  await edge(s, tenant, candidate, hub, 0.3);
  return candidate;
}

test("override: lowers the ring floor for one tenant only, and the run records it", { skip }, () =>
  inTx(async (s) => {
    await floorOff(s);
    const a = await weakEdgeTenant(s, TENANT_A);
    const b = await weakEdgeTenant(s, TENANT_B);

    const set = (await configSet(
      admin(s),
      TENANT_A,
      "ring_edge_floor_weight",
      0.25,
      "small knowledge base: ingest edges start at 0.24-0.34",
    )) as Record<string, unknown>;
    assert.equal(set.changed, true);
    assert.equal(Number(set.install_value), 0.4);

    assert.equal(await floorFor(s, TENANT_A), 0.25);
    assert.equal(await floorFor(s, TENANT_B), 0.4);
    // No tenant (cron enqueue, migrations): the install value.
    await s.as("zg_worker");
    assert.equal(
      Number(
        (await s.one<{ v: string }>("SELECT zg_config_num('ring_edge_floor_weight', 0.40) AS v")).v,
      ),
      0.4,
    );

    const ra = await rings(s, TENANT_A);
    const rb = await rings(s, TENANT_B);
    assert.equal(await ringOf(s, a), "connective");
    assert.equal(await ringOf(s, b), "exterior");

    const cfgA = (ra.stats.rings as Record<string, unknown>).config as {
      values: Record<string, number>;
      overridden: string[];
    };
    const cfgB = (rb.stats.rings as Record<string, unknown>).config as typeof cfgA;
    assert.equal(Number(cfgA.values.ring_edge_floor_weight), 0.25);
    assert.deepEqual(cfgA.overridden, ["ring_edge_floor_weight"]);
    assert.equal(Number(cfgB.values.ring_edge_floor_weight), 0.4);
    assert.deepEqual(cfgB.overridden, []);
    // The ring counters are still there alongside the config snapshot.
    assert.equal((ra.stats.rings as Record<string, unknown>).exterior_to_connective, 1);

    const show = await configShow(admin(s), TENANT_A);
    const floor = show.find((r) => r.key === "ring_edge_floor_weight");
    assert.deepEqual(
      {
        install: floor?.install_value,
        override: floor?.override_value,
        effective: floor?.effective_value,
        source: floor?.source,
        by: floor?.set_by,
      },
      { install: 0.4, override: 0.25, effective: 0.25, source: "tenant", by: "owner-ana" },
    );
    assert.equal(show.find((r) => r.key === "ring_core_min_citations")?.source, "install");
  }),
);

test("override: bounds, allow-list, reason, tenant and admin session are enforced", { skip }, () =>
  inTx(async (s) => {
    const ctx = admin(s);
    const refuses = async (p: Promise<unknown>, re: RegExp) =>
      assert.rejects(p, (e: Error) => re.test(e.message));

    await refuses(
      configSet(ctx, TENANT_A, "ring_edge_floor_weight", 4, "typo"),
      /^ERR-CONFIG: .*between 0.05 and 0.95/,
    );
    await refuses(configSet(ctx, TENANT_A, "ring_edge_floor_weight", 0, "zero"), /^ERR-CONFIG/);
    await refuses(
      configSet(ctx, TENANT_A, "ring_connective_min_edges", 1.5, "half"),
      /whole number/,
    );
    await refuses(
      configSet(ctx, TENANT_A, "ring_core_min_citations", 1, "too loose"),
      /between 2 and 100/,
    );
    await refuses(
      configSet(ctx, TENANT_A, "sleep_max_batch_size", 10, "not allowed"),
      /cannot be overridden/,
    );
    await refuses(
      configSet(ctx, TENANT_A, "ring_edge_floor_weight", 0.3, "  "),
      /--reason is required/,
    );
    await refuses(
      configSet(ctx, SYSTEM_TENANT, "ring_edge_floor_weight", 0.3, "x"),
      /system tenant/,
    );
    await refuses(
      configSet(ctx, "not-a-uuid", "ring_edge_floor_weight", 0.3, "x"),
      /tenant must be a uuid/,
    );
    await assert.rejects(
      configSet(ctx, TENANT_A, "ring_edge_floor_weight", 0.3, undefined),
      CliError,
    );
    // ring_connective_min_edges 0 (backlog option c) is in bounds.
    await configSet(ctx, TENANT_A, "ring_connective_min_edges", 0, "promote on touches alone");

    // Not a human admin: the API and worker roles, or zg_admin without the override.
    await s.as("zg_api", TENANT_A);
    await s.denied(
      "INSERT INTO tenant_config_overrides (key, value_numeric, reason) VALUES ('ring_edge_floor_weight', 0.3, 'x')",
      [],
      "permission denied",
      "42501",
    );
    await s.as("zg_worker", TENANT_A);
    await s.denied(
      "SELECT zg_admin_set_config('ring_edge_floor_weight', 0.3, 'x')",
      [],
      "permission denied",
      "42501",
    );
    await s.as("zg_admin", TENANT_A, false);
    await s.denied(
      "SELECT zg_admin_set_config('ring_edge_floor_weight', 0.3, 'x')",
      [],
      "ERR-NO-ESCALATION",
    );
    // A tenant reads its own overrides, never another tenant's.
    await s.as("zg_api", TENANT_B);
    const seen = await s.one<{ n: string }>("SELECT count(*) AS n FROM tenant_config_overrides");
    assert.equal(Number(seen.n), 0);
    await s.as("zg_api", TENANT_A);
    const own = await s.one<{ n: string }>("SELECT count(*) AS n FROM tenant_config_overrides");
    assert.equal(Number(own.n), 1);
  }),
);

test("override: set, change and reset each write an audit row; the chain verifies", { skip }, () =>
  inTx(async (s) => {
    await s.as("superuser");
    const { max } = await s.one<{ max: string }>(
      "SELECT coalesce(max(id), 0)::text AS max FROM governance_audit_log",
    );
    const ctx = admin(s);
    await configSet(ctx, TENANT_A, "ring_edge_floor_weight", 0.3, "first pass");
    const same = (await configSet(ctx, TENANT_A, "ring_edge_floor_weight", 0.3, "again")) as {
      changed: boolean;
    };
    assert.equal(same.changed, false);
    await configSet(admin(s, "owner-ben"), TENANT_A, "ring_edge_floor_weight", 0.25, "bench 2c");
    const reset = (await configReset(
      ctx,
      TENANT_A,
      "ring_edge_floor_weight",
      "back to install",
    )) as {
      changed: boolean;
      removed_override: string;
    };
    assert.equal(reset.changed, true);
    assert.equal(Number(reset.removed_override), 0.25);
    const noop = (await configReset(ctx, TENANT_A, "ring_edge_floor_weight", "nothing")) as {
      changed: boolean;
    };
    assert.equal(noop.changed, false);
    assert.equal(await floorFor(s, TENANT_A), 0.4);

    // Direct DML by an admin goes through the same guard.
    await s.as("zg_admin", TENANT_A, true);
    await s.q("SELECT set_config('app.current_actor_id', 'owner-cy', true)");
    await s.q(
      "INSERT INTO tenant_config_overrides (key, value_numeric, reason) VALUES ('ring_core_stale_days', 60, 'direct')",
    );
    await s.denied(
      "UPDATE tenant_config_overrides SET value_numeric = 1000 WHERE key = 'ring_core_stale_days'",
      [],
      "ERR-CONFIG",
    );
    await s.denied(
      "DELETE FROM tenant_config_overrides WHERE key = 'ring_core_stale_days'",
      [],
      "ERR-CONFIG",
    );

    await s.as("superuser");
    const { rows } = await s.q<{
      action: string;
      actor: string;
      tenant_id: string;
      reason: string;
      previous_state: { value: number } | null;
      new_state: { value: number } | null;
    }>(
      `SELECT action, actor, tenant_id::text, reason, previous_state, new_state
       FROM governance_audit_log WHERE id > $1 AND target_table = 'tenant_config_overrides' ORDER BY id`,
      [max],
    );
    assert.deepEqual(
      rows.map((r) => [
        r.action,
        r.actor,
        r.reason,
        r.previous_state?.value ?? null,
        r.new_state?.value ?? null,
      ]),
      [
        ["tenant_config:insert", "owner-ana", "first pass", null, 0.3],
        ["tenant_config:update", "owner-ben", "bench 2c", 0.3, 0.25],
        ["tenant_config:delete", "owner-ana", "back to install", 0.25, null],
        ["tenant_config:insert", "owner-cy", "direct", null, 60],
      ],
    );
    assert.ok(rows.every((r) => r.tenant_id === TENANT_A));
    const chain = await s.one<{ bad: string | null }>("SELECT zg_verify_audit_chain() AS bad");
    assert.equal(chain.bad, null);
  }),
);
