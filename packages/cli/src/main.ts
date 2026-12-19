#!/usr/bin/env node
/**
 * zg: the Zettel-Gres admin CLI (doc 05 §6 governance procedures, M6).
 * Every write is a human admin session, audited on the hash chain under
 * --actor. Writes ask for --yes so a pasted command cannot change the
 * constitution by accident.
 *
 * Env: ZG_ADMIN_DATABASE_URL (a superuser, or a login in zg_admin that is not
 * in zg_api or zg_worker); falls back to DATABASE_URL. ZG_ADMIN_ROLE: SET
 * LOCAL ROLE for the session (e.g. zg_admin when the login is a superuser).
 *
 * Procedure C, governance escalations:
 *   zg audit list     <tenant> [--status open|resolved|all] [--limit N]
 *   zg audit resolve  <tenant> <audit_id> --action approve_mutation|reject_mutation|acknowledge
 *                     --reason "..." --actor <you> --yes
 *   zg audit verify     (checks the global hash chain and RFC 9162 Merkle checkpoints)
 *   zg audit checkpoint --actor <you> --yes
 *
 * Ring health & governance dashboard (M7/M8):
 *   zg rings status     <tenant>
 *   zg rings floor      <tenant>   (edge floor the next run would use: fixed, or adaptive and why)
 *   zg dashboard show   <tenant>
 *
 * Approved sleep verdicts that touch Tier 0/1 notes (never applied automatically):
 *   zg verdicts list  <tenant> [--status approved|review|all]
 *   zg verdicts apply <tenant> <verdict_id> --reason "..." --actor <you> --yes
 *
 * Procedure B, Tier 0 axioms (system tenant, deterministic rules only):
 *   zg axiom list
 *   zg axiom upsert   <axiom:name> --rule-file rule.json --reason "..." --actor <you> --yes
 *
 * Procedure A, promote a Tier 2 fact to a Tier 1 anchor:
 *   zg anchor promote <tenant> <note_id> --tag anchor:name [--rule-file rule.json]
 *                     --reason "..." --actor <you> [--force] --yes
 *
 * Ground-truth floor (M7, axiom:human_ground_truth_floor):
 *   zg floor status   <tenant>   (per-cluster human-verified ratio; paused clusters first)
 *   zg note verify    <tenant> <note_id> [--undo] --reason "..." --actor <you> --yes
 *
 * Tag hygiene (M7, doc 03 Job 3):
 *   zg tag list       <tenant>   (synonym aliases and hub-flagged tags)
 *   zg tag unalias    <tenant> <tag_id> --reason "..." --actor <you> --yes
 *
 * Parked ingest jobs:
 *   zg ingest parked  <tenant>
 *   zg ingest requeue <tenant> [--note <note_id>] --actor <you> --yes
 *
 * Per-tenant config overrides (ADR-0001 D27; ring thresholds, bounded, audited):
 *   zg config show    <tenant>   (install value, override and bounds for each key)
 *   zg config set     <tenant> <key> <value> --reason "..." --actor <you> --yes
 *   zg config reset   <tenant> <key> --reason "..." --actor <you> --yes
 *   Takes effect at the tenant's next sleep run; the run records the values in stats.rings.config.
 *
 * Per-tenant escalation model (ADR-0004 ESC-2, ESC-3):
 *   zg escalation show          <tenant>
 *   zg escalation set           <tenant> [--mode none|shadow|live] [--kind openai_compatible|anthropic|stub]
 *                               [--url URL] [--model MODEL] [--family FAMILY] [--secret NAME] [--cred-ref ENV]
 *                               [--timeout MS] [--max-hour N] [--monthly-cap N] --actor <you> --yes
 *   zg escalation consent       <tenant> [--revoke] --actor <you> --yes
 *   zg escalation enable        <tenant> [--mode live|shadow] --actor <you> --yes
 *   zg escalation disable       <tenant> --actor <you> --yes
 *   zg escalation test          <tenant>
 *   zg escalation shadow-report <tenant> [--days N]
 *
 * Sleep-cycle ladder: see `pnpm sleep:tenant help`.
 */
import { readFileSync } from "node:fs";
import { poolTx } from "@zgres/store";
import pg from "pg";
import {
  type AdminCtx,
  anchorPromote,
  auditCheckpoint,
  auditList,
  auditResolve,
  auditVerify,
  axiomList,
  axiomUpsert,
  CliError,
  configReset,
  configSet,
  configShow,
  type EscalationMode,
  type EscalationPolicyEndpointKind,
  escalationConsent,
  escalationDisable,
  escalationEnable,
  escalationSet,
  escalationShadowReport,
  escalationShow,
  escalationTest,
  floorStatus,
  governanceDashboard,
  ingestParked,
  ingestRequeue,
  noteVerify,
  parseConfigValue,
  ringsFloor,
  ringsStatus,
  tagList,
  tagUnalias,
  verdictApply,
  verdictList,
} from "./commands.ts";

const [group, sub, ...rest] = process.argv.slice(2);
const flags = new Map<string, string | true>();
const pos: string[] = [];
for (let i = 0; i < rest.length; i++) {
  const arg = rest[i] as string;
  if (arg.startsWith("--")) {
    const next = rest[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags.set(arg.slice(2), next);
      i++;
    } else flags.set(arg.slice(2), true);
  } else pos.push(arg);
}
const flag = (k: string) => {
  const v = flags.get(k);
  return typeof v === "string" ? v : undefined;
};

function usage(code = 0): never {
  const doc = readFileSync(new URL(import.meta.url), "utf8").split("*/")[0] ?? "";
  console.log(doc.replace(/^#!.*\n\/\*\*\n/, "").replace(/^ \* ?/gm, ""));
  process.exit(code);
}
if (!group || group === "help" || flags.has("help")) usage();

const url = process.env.ZG_ADMIN_DATABASE_URL || process.env.DATABASE_URL;
if (!url) {
  console.error("set ZG_ADMIN_DATABASE_URL (an admin login) or DATABASE_URL");
  process.exit(2);
}

const arg = (i: number, what: string) => {
  const v = pos[i];
  if (!v) throw new CliError(`${group} ${sub}: missing <${what}>`);
  return v;
};
const write = () => {
  if (!flags.has("yes"))
    throw new CliError(`${group} ${sub} changes governed state; re-run with --yes`);
};
const ruleFile = () => {
  const f = flag("rule-file");
  if (!f) return undefined;
  try {
    return JSON.parse(readFileSync(f, "utf8")) as unknown;
  } catch (err) {
    throw new CliError(`--rule-file ${f}: ${(err as Error).message}`);
  }
};

const pool = new pg.Pool({ connectionString: url, max: 1 });
const ctx: AdminCtx = {
  tx: poolTx(pool),
  actor: flag("actor") ?? "zg-cli-read",
  role: process.env.ZG_ADMIN_ROLE || undefined,
};
const needActor = () => {
  if (!flag("actor"))
    throw new CliError("--actor <your name> is required for writes (it goes in the audit log)");
};

const show = (x: unknown) => console.log(JSON.stringify(x, null, 2));

try {
  switch (`${group} ${sub}`) {
    case "audit list":
      show(
        await auditList(ctx, arg(0, "tenant"), {
          status: (flag("status") as "open" | "resolved" | "all" | undefined) ?? "open",
          limit: flag("limit") ? Number(flag("limit")) : 50,
        }),
      );
      break;
    case "audit resolve":
      needActor();
      write();
      show(
        await auditResolve(
          ctx,
          arg(0, "tenant"),
          arg(1, "audit_id"),
          flag("action") ?? "",
          flag("reason"),
        ),
      );
      break;
    case "audit verify": {
      const r = await auditVerify(ctx);
      show(r);
      if (!r.intact) process.exitCode = 1;
      break;
    }
    case "audit checkpoint":
      needActor();
      write();
      show(await auditCheckpoint(ctx));
      break;
    case "rings status":
      show(await ringsStatus(ctx, arg(0, "tenant")));
      break;
    case "rings floor":
      show(await ringsFloor(ctx, arg(0, "tenant")));
      break;
    case "dashboard show":
      process.stdout.write(await governanceDashboard(ctx, arg(0, "tenant")));
      break;
    case "verdicts list":
      show(await verdictList(ctx, arg(0, "tenant"), flag("status") ?? "approved"));
      break;
    case "verdicts apply":
      needActor();
      write();
      show(await verdictApply(ctx, arg(0, "tenant"), arg(1, "verdict_id"), flag("reason")));
      break;
    case "axiom list":
      show(await axiomList(ctx));
      break;
    case "axiom upsert":
      needActor();
      write();
      show(await axiomUpsert(ctx, arg(0, "axiom:name"), ruleFile(), flag("reason")));
      break;
    case "anchor promote":
      needActor();
      write();
      show(
        await anchorPromote(ctx, arg(0, "tenant"), arg(1, "note_id"), flag("tag") ?? "", {
          rule: ruleFile(),
          reason: flag("reason"),
          force: flags.has("force"),
        }),
      );
      break;
    case "floor status":
      show(await floorStatus(ctx, arg(0, "tenant")));
      break;
    case "note verify":
      needActor();
      write();
      show(
        await noteVerify(ctx, arg(0, "tenant"), arg(1, "note_id"), {
          undo: flags.has("undo"),
          reason: flag("reason"),
        }),
      );
      break;
    case "tag list":
      show(await tagList(ctx, arg(0, "tenant")));
      break;
    case "tag unalias":
      needActor();
      write();
      show(await tagUnalias(ctx, arg(0, "tenant"), arg(1, "tag_id"), { reason: flag("reason") }));
      break;
    case "ingest parked":
      show(await ingestParked(ctx, arg(0, "tenant")));
      break;
    case "ingest requeue":
      needActor();
      write();
      show(await ingestRequeue(ctx, arg(0, "tenant"), flag("note")));
      break;
    case "config show":
      show(await configShow(ctx, arg(0, "tenant")));
      break;
    case "config set": {
      needActor();
      write();
      const value = parseConfigValue(pos[2]);
      show(await configSet(ctx, arg(0, "tenant"), arg(1, "key"), value, flag("reason")));
      break;
    }
    case "config reset":
      needActor();
      write();
      show(await configReset(ctx, arg(0, "tenant"), arg(1, "key"), flag("reason")));
      break;
    case "escalation show":
      show(await escalationShow(ctx, arg(0, "tenant")));
      break;
    case "escalation set":
      needActor();
      write();
      show(
        await escalationSet(ctx, arg(0, "tenant"), {
          ...(flag("mode") ? { mode: flag("mode") as EscalationMode } : {}),
          ...(flag("kind") ? { endpoint_kind: flag("kind") as EscalationPolicyEndpointKind } : {}),
          ...(flag("url") ? { endpoint_url: flag("url") } : {}),
          ...(flag("model") ? { model_id: flag("model") } : {}),
          ...(flag("family") ? { model_family: flag("family") } : {}),
          ...(flag("secret") ? { secret_name: flag("secret") } : {}),
          ...(flag("cred-ref") ? { credential_ref: flag("cred-ref") } : {}),
          ...(flag("timeout") ? { timeout_ms: Number(flag("timeout")) } : {}),
          ...(flag("max-hour") ? { max_escalations_per_hour: Number(flag("max-hour")) } : {}),
          ...(flag("monthly-cap") ? { monthly_token_cap: Number(flag("monthly-cap")) } : {}),
        }),
      );
      break;
    case "escalation consent":
      needActor();
      write();
      show(await escalationConsent(ctx, arg(0, "tenant"), !flags.has("revoke")));
      break;
    case "escalation enable": {
      needActor();
      write();
      const mode = (flag("mode") ?? "live") as "live" | "shadow";
      if (mode !== "live" && mode !== "shadow") {
        throw new CliError("--mode must be live or shadow");
      }
      show(await escalationEnable(ctx, arg(0, "tenant"), mode));
      break;
    }
    case "escalation disable":
      needActor();
      write();
      show(await escalationDisable(ctx, arg(0, "tenant")));
      break;
    case "escalation test":
      show(await escalationTest(ctx, arg(0, "tenant")));
      break;
    case "escalation shadow-report":
      show(
        await escalationShadowReport(
          ctx,
          arg(0, "tenant"),
          flag("days") ? Number(flag("days")) : 30,
        ),
      );
      break;
    default:
      console.error(`unknown command: ${group} ${sub ?? ""}`);
      usage(2);
  }
} catch (err) {
  const e = err as { message?: string; code?: string };
  // Guardrail messages (ERR-*) and CLI errors are written for operators.
  if (err instanceof CliError || e.code === "ZG000" || e.code === "ZG404") {
    console.error(`zg: ${e.message}`);
    process.exitCode = 2;
  } else {
    console.error(err);
    process.exitCode = 1;
  }
} finally {
  await pool.end();
}
