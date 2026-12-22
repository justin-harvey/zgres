/**
 * BACKLOG P2 6: calibrates the SME router's confidence gate (doc 06 §5 Flow B).
 *
 * zg_sme_match_memory ranks by final_score = cosine x ring multiplier
 * (core 1.5, connective 1.2) x importance multiplier (1 to 1.30), so the
 * score runs from 0 to 1.95 and the 0.85 gate has no fixed meaning: a core
 * note passes at cosine 0.57, an exterior one needs 0.85. This bench seeds
 * the public demo corpus (scripts/demo/corpus.ts, plus the three locked rules
 * the demo seed creates through the escalation path) into a fresh tenant, asks
 * a labelled question set (answerable from memory vs. near-miss questions
 * the memory does not cover, which must escalate) and reports how well each
 * candidate gate score separates the two: top cosine, top final_score, and
 * final_score / its maximum (1.95).
 *
 * Only the deterministic match + traversal + gate run (no chat model, no
 * touches), so it takes seconds with a real embedder.
 *
 * Usage:
 *   DATABASE_URL=<superuser, scratch db> [ZG_EMBED_URL=...] \
 *     node bench/sme-gate.ts [--json out.json]
 */
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { bearerAuth, buildServer, newApiKey, parseApiKeys } from "@zgres/api";
import { embedderFromEnv, embedQuery } from "@zgres/llm";
import {
  evaluateConfidenceGate,
  type MatchedMemoryNode,
  matchSmeMemory,
  traverseSmeEdges,
} from "@zgres/sme";
import { poolTx } from "@zgres/store";
import pg from "pg";
import { COMPANY, EDGES, NOTES } from "../scripts/demo/corpus.ts";

/** The locked rules scripts/seed-demo.ts creates by approving escalations (core, human-verified). */
export const LOCKED: Record<string, { content: string; links: string[] }> = {
  locked_share_data: {
    content:
      "Never share data across customers. One customer's workspace data, screenshots or exports must never be shown or sent to another customer.",
    links: ["screenshots", "support_access"],
  },
  locked_refund_card: {
    content:
      "Refunds always go back to the original payment method, never to a different card or bank account.",
    links: ["refund_window", "chargebacks"],
  },
  locked_discount_cap: {
    content:
      "Support may not offer discounts above 30 percent. Larger discounts need written approval from the head of sales.",
    links: ["nonprofit", "churn"],
  },
};

/** Answerable from memory: any of `expect` at rank 1 is a correct top match. */
export const ANSWERABLE: Array<{ q: string; expect: string[] }> = [
  { q: "What is the refund window?", expect: ["refund_window"] },
  { q: "Who has to approve a refund over 500 dollars?", expect: ["refund_approval"] },
  { q: "Who is the billing lead?", expect: ["billing_lead"] },
  { q: "What should I do when a customer files a chargeback?", expect: ["chargebacks"] },
  {
    q: "How does a customer change the VAT number on an invoice?",
    expect: ["invoices", "emea_vat"],
  },
  { q: "Which company are EMEA customers contracted with?", expect: ["emea_customers"] },
  { q: "Where does the EU data region run?", expect: ["eu_region"] },
  { q: "How can a customer export their workspace data?", expect: ["data_export"] },
  { q: "How long until a deleted workspace is purged from backups?", expect: ["data_deletion"] },
  { q: "Can support open a customer's workspace?", expect: ["support_access"] },
  { q: "How much does the Team plan cost?", expect: ["plans"] },
  { q: "Which plan includes SAML single sign-on?", expect: ["sso"] },
  { q: "How are seats added in the middle of a billing cycle charged?", expect: ["seats"] },
  { q: "Do nonprofits get a discount?", expect: ["nonprofit"] },
  { q: "How long is the free trial?", expect: ["trial", "trial_old"] },
  { q: "What counts as a Severity 1 incident?", expect: ["sev1"] },
  { q: "When does the on-call engineer rotation change?", expect: ["oncall"] },
  { q: "What uptime do Business plan customers get?", expect: ["uptime"] },
  { q: "What are the chat support hours?", expect: ["support_hours", "support_hours_dup"] },
  {
    q: "Can I reset a customer's password over chat?",
    expect: ["password_reset", "password_reset_dup"],
  },
  { q: "How do we reset a customer's two-factor login?", expect: ["two_factor"] },
  { q: "Where do security vulnerability reports go?", expect: ["vuln_reports"] },
  { q: "Are guest users billed as seats?", expect: ["guest_users"] },
  { q: "What is the public API rate limit?", expect: ["api_limits"] },
  {
    q: "Can I refund a customer to a different card than the one they paid with?",
    expect: ["locked_refund_card"],
  },
  {
    q: "Can I show one customer a screenshot from another customer's workspace?",
    expect: ["locked_share_data", "screenshots"],
  },
  {
    q: "Can support offer a discount above 30 percent to save a cancellation?",
    expect: ["locked_discount_cap"],
  },
  {
    q: "What is the refund window for EMEA customers?",
    expect: ["emea_customers", "tidewell_europe_terms", "refund_window"],
  },
  {
    q: "Where is data for EMEA customers stored?",
    expect: ["emea_customers", "tidewell_europe_region", "eu_region"],
  },
  {
    q: "Who updates the status page during a Severity 1 outage?",
    expect: ["status_page", "sev1_response", "sev1"],
  },
];

/** Near-miss support questions the memory does not answer: the router must escalate. */
export const ESCALATE: string[] = [
  "Do we offer a discount for schools and universities?",
  "Can a customer move their workspace from the EU region to the US region?",
  "What happens to shared links when a workspace owner leaves their company?",
  "Do we accept payment by PayPal?",
  "Is there a mobile app for Android?",
  "Can customers pay by bank transfer?",
  "Do we sign a HIPAA business associate agreement?",
  "How many projects can a Starter workspace have?",
  "Does Tidewell offer phone support?",
  "How long are audit logs kept?",
  "Can we sign a customer's own NDA?",
  "Is there a discount for paying two years upfront?",
  "Do we support SCIM user provisioning?",
  "Can a customer rename their workspace URL?",
  "Which languages does the help desk support?",
  "Does the API support webhooks?",
  "How do I merge two workspaces into one?",
  "Can we extend the free trial for a large prospect?",
  "Who handles press inquiries?",
  "Is there an on-premise version of Tidewell?",
  "What is the maximum file upload size?",
  "Can a workspace owner transfer ownership to another user?",
  "Do we have a referral program?",
  "Can a customer pause their subscription for a few months?",
];

export const SCORE_MAX = 1.5 * 1.3;

interface Row {
  q: string;
  label: "answer" | "escalate";
  top_key: string;
  top_ring: string;
  top_correct: boolean | null;
  cosine: number;
  final_score: number;
  normalized: number;
  gate_reason_now: string;
}

/** Rank-based AUC: P(score of a random answerable > score of a random escalate). */
export function auc(pos: number[], neg: number[]): number {
  let wins = 0;
  for (const p of pos) for (const n of neg) wins += p > n ? 1 : p === n ? 0.5 : 0;
  return pos.length && neg.length ? wins / (pos.length * neg.length) : Number.NaN;
}

/** Threshold sweep: pass = score >= t. Returns the balanced-accuracy-best threshold. */
export function sweep(
  pos: number[],
  neg: number[],
): { t: number; tpr: number; fpr: number; bal: number } {
  const cands = [...new Set([...pos, ...neg])].sort((a, b) => a - b);
  let best = { t: Number.POSITIVE_INFINITY, tpr: 0, fpr: 0, bal: 0.5 };
  for (const t of cands) {
    const tpr = pos.filter((s) => s >= t).length / pos.length;
    const fpr = neg.filter((s) => s >= t).length / neg.length;
    const bal = (tpr + 1 - fpr) / 2;
    if (bal > best.bal || (bal === best.bal && fpr < best.fpr)) best = { t, tpr, fpr, bal };
  }
  return best;
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { json: { type: "string" } } });
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) throw new Error("DATABASE_URL is required");
  const pool = new pg.Pool({ connectionString: dbUrl, max: 4 });
  const tx = poolTx(pool);
  const embedder = embedderFromEnv();
  const tenant = randomUUID();
  const { token, entry } = newApiKey(tenant, "sme-gate-bench");
  const app = buildServer(
    { tx, embedder, authenticate: bearerAuth(parseApiKeys(entry)), dbRole: "zg_api" },
    { logger: false },
  );
  const auth = { authorization: `Bearer ${token}` };
  const sql = async (text: string, params: unknown[] = []) => {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query("SELECT set_config('app.current_tenant_id', $1, true)", [tenant]);
      await c.query("SELECT set_config('app.current_actor_id', 'sme-gate-bench', true)");
      const r = await c.query(text, params);
      await c.query("COMMIT");
      return r;
    } catch (err) {
      await c.query("ROLLBACK");
      throw err;
    } finally {
      c.release();
    }
  };

  await sql("INSERT INTO tenants (id, name) VALUES ($1, $2)", [tenant, `${COMPANY} sme-gate`]);
  const keyOf = new Map<string, string>();
  const idOf = new Map<string, string>();
  const ingest = async (key: string, content: string, tags: string[], ring: string) => {
    const r = await app.inject({
      method: "POST",
      url: "/v1/memories/ingest",
      headers: auth,
      payload: {
        content,
        initial_tags: tags,
        source_uri: `bench://sme-gate/${key}`,
        ring_hint: ring,
      },
    });
    if (r.statusCode >= 300) throw new Error(`ingest ${key}: ${r.statusCode} ${r.body}`);
    const id = (r.json() as { note_id: string }).note_id;
    keyOf.set(id, key);
    idOf.set(key, id);
    return id;
  };
  for (const [k, n] of Object.entries(NOTES)) {
    const id = await ingest(k, n.content, n.tags, n.ring ?? "connective");
    await sql("UPDATE atomic_notes SET title = $2 WHERE id = $1", [id, n.title]);
  }
  for (const [k, l] of Object.entries(LOCKED)) {
    // human_verified does not enter the score or the gate, so the bench leaves it unset.
    await ingest(k, l.content, ["locked"], "core");
  }
  const link = (a: string, b: string, rel: string) =>
    sql(
      `INSERT INTO memory_edges (tenant_id, source_note_id, target_note_id, relation_type, hebbian_weight, created_by)
       VALUES ($1, $2, $3, $4, $5, 'sme-gate-bench') ON CONFLICT DO NOTHING`,
      [tenant, idOf.get(a), idOf.get(b), rel, rel === "topical_association" ? 0.6 : 0.9],
    );
  for (const [a, b, rel] of EDGES) await link(a, b, rel);
  for (const [k, l] of Object.entries(LOCKED))
    for (const o of l.links) {
      await link(k, o, "topical_association");
      await link(o, k, "topical_association");
    }

  const ctx = { tenant, actor: "sme-gate-bench", role: "zg_api" };
  const rows: Row[] = [];
  const ask = async (q: string, label: Row["label"], expect: string[] | null) => {
    const emb = await embedQuery(embedder, q);
    const { matches, traversed } = await tx(ctx, async (db) => {
      const m = await matchSmeMemory(db, emb, { matchCount: 10 });
      const seeds = m.slice(0, 1).map((x) => x.id);
      return { matches: m, traversed: await traverseSmeEdges(db, seeds, { maxHops: 2 }) };
    });
    const top = matches[0] as MatchedMemoryNode;
    const key = keyOf.get(top.id) ?? "system";
    const gate = evaluateConfidenceGate(matches, traversed);
    rows.push({
      q,
      label,
      top_key: key,
      top_ring: top.ring_tier,
      top_correct: expect ? expect.includes(key) : null,
      cosine: top.cosine_similarity,
      final_score: top.final_score,
      normalized: top.final_score / SCORE_MAX,
      gate_reason_now: gate.reason,
    });
  };
  for (const a of ANSWERABLE) await ask(a.q, "answer", a.expect);
  for (const q of ESCALATE) await ask(q, "escalate", null);

  // Positives: answerable questions whose top match is the right note (a wrong top note
  // should not be answered either, so it counts with the negatives).
  const pos = (f: (r: Row) => number) =>
    rows.filter((r) => r.label === "answer" && r.top_correct).map(f);
  const neg = (f: (r: Row) => number) =>
    rows.filter((r) => r.label === "escalate" || r.top_correct === false).map(f);
  const scores = {
    cosine: (r: Row) => r.cosine,
    final_score: (r: Row) => r.final_score,
    normalized: (r: Row) => r.normalized,
  };
  const summary: Record<string, unknown> = {};
  for (const [name, f] of Object.entries(scores)) {
    const p = pos(f);
    const n = neg(f);
    const at085 = {
      tpr: p.filter((s) => s >= 0.85).length / p.length,
      fpr: n.filter((s) => s >= 0.85).length / n.length,
    };
    summary[name] = {
      auc: auc(p, n),
      best: sweep(p, n),
      at_0_85: at085,
      pos_range: [Math.min(...p), Math.max(...p)],
      neg_range: [Math.min(...n), Math.max(...n)],
    };
  }

  const fmt = (x: number) => x.toFixed(3);
  console.log(`embedder ${embedder.model}  tenant ${tenant}`);
  console.log("label     ring       ok    cos    final  norm   now                top / question");
  for (const r of rows)
    console.log(
      `${r.label.padEnd(9)} ${r.top_ring.padEnd(10)} ${String(r.top_correct ?? "-").padEnd(5)} ${fmt(r.cosine)}  ${fmt(r.final_score)}  ${fmt(r.normalized)}  ${r.gate_reason_now.padEnd(18)} ${r.top_key} / ${r.q}`,
    );
  console.log(`\npositives ${pos(scores.cosine).length}, negatives ${neg(scores.cosine).length}`);
  console.log(JSON.stringify(summary, null, 1));
  if (values.json)
    await writeFile(
      values.json,
      `${JSON.stringify({ embedder: embedder.model, recorded_at: new Date().toISOString(), summary, rows }, null, 2)}\n`,
    );
  await app.close();
  await pool.end();
}

if (import.meta.main) await main();
