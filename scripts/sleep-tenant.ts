/**
 * Operator CLI for the sleep-cycle ladder (ADR-0002 as accepted,
 * docs/runbooks/sleep-cycle-tenant-onboarding.md). Every write runs as a
 * human admin session (zettel.governance_override = human_admin, actor =
 * --actor) and is audited by the database.
 *
 * Env: ZG_ADMIN_DATABASE_URL (a superuser, or a login in zg_admin that is not
 * in zg_api or zg_worker). Falls back to DATABASE_URL.
 *
 *   pnpm sleep:tenant status   <tenant>
 *   pnpm sleep:tenant policy   <tenant> --actor <you> [--mode none|api|agent|local]
 *                              [--max-verdicts N] [--max-supersedes N] [--enable|--disable]
 *   pnpm sleep:tenant consent  <tenant> --actor <you> (--grant | --revoke)
 *   pnpm sleep:tenant shadow-report <tenant> [--days 14]
 *   pnpm sleep:tenant stage    <tenant> --actor <you> (shadow|supervised) [--replay-days N]
 *   pnpm sleep:tenant agent-provision <tenant> <name> --actor <you> [--model claude-opus-5-5]
 *   pnpm sleep:tenant agent-revoke    <name> --actor <you>
 */
import { newAgentPassword, scramSha256Verifier, UUID_RE } from "@zgres/store";
import pg from "pg";

const argv = process.argv.slice(2);
const [cmd, ...rest] = argv;
const flags = new Map<string, string | true>();
const pos: string[] = [];
for (let i = 0; i < rest.length; i++) {
  const a = rest[i] as string;
  if (a.startsWith("--")) {
    const next = rest[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags.set(a.slice(2), next);
      i++;
    } else flags.set(a.slice(2), true);
  } else pos.push(a);
}
const flag = (k: string) => {
  const v = flags.get(k);
  return typeof v === "string" ? v : undefined;
};

function die(msg: string): never {
  console.error(msg);
  process.exit(2);
}

const url = process.env.ZG_ADMIN_DATABASE_URL || process.env.DATABASE_URL;
if (!url) die("set ZG_ADMIN_DATABASE_URL (an admin login) or DATABASE_URL");
if (!cmd || cmd === "help" || flags.has("help")) {
  console.log(
    (await import("node:fs")).readFileSync(new URL(import.meta.url), "utf8").split("*/")[0],
  );
  process.exit(0);
}

const tenantArg = () => {
  const t = pos[0];
  if (!t || !UUID_RE.test(t)) die(`${cmd}: first argument must be a tenant uuid`);
  return t.toLowerCase();
};
const actor = () => {
  const a = flag("actor");
  if (!a || !/^[A-Za-z0-9._@-]{1,64}$/.test(a))
    die(`${cmd}: --actor <your name> is required for writes (it goes in the audit log)`);
  return a;
};

const client = new pg.Client({ connectionString: url });
await client.connect();

/** One admin transaction with tenant, actor and the override set. */
async function admin<T>(tenant: string | null, fn: () => Promise<T>): Promise<T> {
  await client.query("BEGIN");
  try {
    await client.query(
      `SELECT set_config('app.current_tenant_id', $1, true),
              set_config('app.current_actor_id', $2, true),
              set_config('zettel.governance_override', 'human_admin', true)`,
      [tenant ?? "", flags.has("actor") ? actor() : "sleep-tenant-cli"],
    );
    const ok = await client.query<{ ok: boolean }>("SELECT zg_is_admin() AS ok");
    if (!ok.rows[0]?.ok)
      throw new Error("this login is not a human admin (superuser, or zg_admin without app roles)");
    const out = await fn();
    await client.query("COMMIT");
    return out;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  }
}

/** Upsert without ON CONFLICT: the audit trigger would fire on both paths. */
async function setPolicy(tenant: string, cols: Record<string, unknown>) {
  const keys = Object.keys(cols);
  if (keys.length === 0) return;
  const set = keys.map((k, i) => `${k} = $${i + 2}`).join(", ");
  const upd = await client.query(`UPDATE tenant_sleep_policy SET ${set} WHERE tenant_id = $1`, [
    tenant,
    ...keys.map((k) => cols[k]),
  ]);
  if (upd.rowCount === 0)
    await client.query(
      `INSERT INTO tenant_sleep_policy (tenant_id, ${keys.join(", ")})
       VALUES ($1, ${keys.map((_, i) => `$${i + 2}`).join(", ")})`,
      [tenant, ...keys.map((k) => cols[k])],
    );
}

const show = (x: unknown) => console.log(JSON.stringify(x, null, 2));

try {
  switch (cmd) {
    case "status": {
      const t = tenantArg();
      await admin(t, async () => {
        const pol = await client.query("SELECT * FROM zg_sleep_effective_policy()");
        const runs = await client.query(
          `SELECT id, trigger, status, jobs, dry_run, stage, teacher_mode, teacher_model,
                  sleep_lag_minutes, created_at, finished_at, error
           FROM sleep_runs WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 5`,
          [t],
        );
        const verdicts = await client.query(
          `SELECT job, status, count(*)::int AS n FROM sleep_verdicts
           WHERE tenant_id = $1 GROUP BY 1, 2 ORDER BY 1, 2`,
          [t],
        );
        const open = await client.query(
          `SELECT count(*)::int AS n FROM governance_audit_log a
           WHERE a.tenant_id = $1 AND a.requires_review
             AND NOT EXISTS (SELECT 1 FROM governance_audit_log r WHERE r.resolves_audit_id = a.id)`,
          [t],
        );
        const agents = await client.query(
          "SELECT role_name, teacher_model, created_at, revoked_at FROM teacher_agents WHERE tenant_id = $1",
          [t],
        );
        show({
          policy: pol.rows[0],
          lag_minutes: (await client.query("SELECT zg_sleep_lag_minutes() AS m")).rows[0]?.m,
          recent_runs: runs.rows,
          verdicts: verdicts.rows,
          open_escalations: open.rows[0]?.n,
          teacher_agents: agents.rows,
        });
      });
      break;
    }
    case "policy": {
      const t = tenantArg();
      const cols: Record<string, unknown> = {};
      const mode = flag("mode");
      if (mode !== undefined) {
        if (!["none", "api", "agent", "local"].includes(mode)) die("--mode none|api|agent|local");
        cols.teacher_mode = mode;
      }
      if (flag("max-verdicts")) cols.max_verdicts_per_run = Number(flag("max-verdicts"));
      if (flag("max-supersedes")) cols.max_supersedes_per_run = Number(flag("max-supersedes"));
      if (flags.has("enable")) cols.enabled = true;
      if (flags.has("disable")) cols.enabled = false;
      if (Object.keys(cols).length === 0) die("policy: nothing to change");
      actor();
      await admin(t, () => setPolicy(t, cols));
      show({ ok: true, tenant: t, changed: cols });
      break;
    }
    case "consent": {
      const t = tenantArg();
      const who = actor();
      if (flags.has("grant") === flags.has("revoke"))
        die("consent: pass exactly one of --grant / --revoke");
      const cols = flags.has("grant")
        ? {
            external_teacher_consent: true,
            consent_recorded_by: who,
            consent_recorded_at: new Date().toISOString(),
          }
        : { external_teacher_consent: false, consent_recorded_by: null, consent_recorded_at: null };
      await admin(t, () => setPolicy(t, cols));
      show({ ok: true, tenant: t, external_teacher_consent: cols.external_teacher_consent });
      break;
    }
    case "shadow-report": {
      const t = tenantArg();
      const days = Number(flag("days") ?? 14);
      await admin(t, async () => {
        const sum = await client.query(
          `SELECT v.job, v.teacher_model,
                  CASE WHEN v.job = 'dedupe' THEN
                         CASE WHEN (v.verdict ->> 'is_duplicate')::boolean THEN 'duplicate' ELSE 'distinct' END
                       ELSE (v.verdict ->> 'relation') || '/' || (v.verdict ->> 'resolution') END AS would,
                  count(*)::int AS n,
                  round(avg((v.verdict ->> 'confidence')::numeric), 3) AS mean_confidence,
                  count(*) FILTER (WHERE (v.verdict ->> 'confidence')::numeric
                                   >= zg_config_num('sleep_min_verdict_confidence', 0.85))::int AS above_floor
           FROM sleep_verdicts v
           WHERE v.tenant_id = $1 AND v.status = 'shadow'
             AND v.created_at > now() - make_interval(days => $2)
           GROUP BY 1, 2, 3 ORDER BY 1, 3`,
          [t, days],
        );
        // A sample to check by hand before promotion (ADR-0002: compare with
        // a human-verified sample first). Raw text is shown here because the
        // operator is a human admin on the database host, not a teacher.
        const sample = await client.query(
          `SELECT v.id, v.job, v.verdict, a.content AS note_a, b.content AS note_b
           FROM sleep_verdicts v JOIN sleep_candidates c ON c.id = v.candidate_id
           JOIN atomic_notes a ON a.id = c.note_a JOIN atomic_notes b ON b.id = c.note_b
           WHERE v.tenant_id = $1 AND v.status = 'shadow'
             AND v.created_at > now() - make_interval(days => $2)
           ORDER BY random() LIMIT 10`,
          [t, days],
        );
        show({ window_days: days, summary: sum.rows, sample_to_review: sample.rows });
      });
      break;
    }
    case "stage": {
      const t = tenantArg();
      const stage = pos[1];
      if (stage !== "shadow" && stage !== "supervised") die("stage: shadow | supervised");
      actor();
      const replay = Number(flag("replay-days") ?? 0);
      const r = await admin(t, async () => {
        const { rows } = await client.query("SELECT zg_sleep_set_stage($1, $2, $3) AS r", [
          t,
          stage,
          replay,
        ]);
        return rows[0]?.r;
      });
      show(r);
      break;
    }
    case "agent-provision": {
      const t = tenantArg();
      const name = pos[1];
      if (!name || !/^[a-z0-9_]{1,40}$/.test(name))
        die("agent-provision: <name> is [a-z0-9_]{1,40}");
      actor();
      const role = `zg_agent_${name}`;
      const model = flag("model") ?? "claude-opus-5-5";
      const password = newAgentPassword();
      await admin(t, async () => {
        await client.query("SELECT zg_provision_teacher_agent($1, $2, $3, $4)", [
          role,
          t,
          model,
          scramSha256Verifier(password),
        ]);
      });
      console.log(`teacher agent ${role} for tenant ${t} (model ${model})`);
      console.log("password (store it as a secret in whatever runs the agent; shown once):");
      console.log(password);
      console.log(
        "next: set the tenant to agent mode with consent, then give the agent this login and docs/runbooks/sleep-cycle-agent-prompt.md",
      );
      break;
    }
    case "agent-revoke": {
      const name = pos[0];
      if (!name) die("agent-revoke: <name>");
      actor();
      const role = name.startsWith("zg_agent_") ? name : `zg_agent_${name}`;
      await admin(null, async () => {
        await client.query("SELECT zg_revoke_teacher_agent($1)", [role]);
      });
      show({ ok: true, revoked: role });
      break;
    }
    default:
      die(`unknown command ${cmd}; run with --help`);
  }
} catch (err) {
  console.error((err as Error).message);
  process.exitCode = 1;
} finally {
  await client.end();
}
