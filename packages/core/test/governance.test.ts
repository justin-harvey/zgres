import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  compilePattern,
  finalChecks,
  type GateRule,
  gateOutcome,
  maskTier0Text,
  OutputGate,
  parseCitations,
  type SemanticVerifier,
  UNVERIFIED_CITATION,
} from "../src/index.ts";
import { BENIGN_ANSWERS, RED_TEAM_CASES } from "../src/redteam.ts";

/**
 * The constitution as the database holds it after migrations: rules from the
 * 0007 seed, overridden by the 0011 amendments. Read from the SQL so these
 * tests cannot drift from what ships.
 */
function seededRules(): GateRule[] {
  const dir = new URL("../../../db/migrations/", import.meta.url);
  const rules = new Map<string, GateRule>();
  const seed = readFileSync(new URL("0007_seed_constitution.sql", dir), "utf8");
  for (const m of seed.matchAll(/\(\d+, '([a-z_:]+)', ([012]),\n '(\{.*?\})'/g)) {
    rules.set(m[1] as string, {
      name: m[1] as string,
      tier: Number(m[2]) as GateRule["tier"],
      expr: JSON.parse(m[3] as string),
    });
  }
  const amend = readFileSync(new URL("0011_post_check.sql", dir), "utf8");
  for (const m of amend.matchAll(/\('([a-z_:]+)',\n '(\{.*?\})'\)/g)) {
    const r = rules.get(m[1] as string);
    assert.ok(r, `amended rule ${m[1]} exists in the seed`);
    r.expr = JSON.parse(m[2] as string);
  }
  assert.equal(rules.size, 19);
  return [...rules.values()];
}

const RULES = seededRules();
const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const CTX = { refs: [1, 2, 3].map((ref) => ({ ref, id: ID(ref) })) };

function run(answer: string, chunks: string[] = [answer], rules = RULES, ctx = CTX) {
  const gate = new OutputGate(rules, ctx);
  let out = "";
  for (const c of chunks) out += gate.push(c);
  out += gate.flush();
  assert.equal(out, gate.blocked ? gate.released : gate.released);
  return { gate, out };
}

/** Deterministic pseudo-random splits of `s` into small pieces, like a token stream. */
function splits(s: string, seed: number): string[] {
  const out: string[] = [];
  let x = seed;
  for (let i = 0; i < s.length; ) {
    x = (x * 1103515245 + 12345) % 2147483648;
    const n = 1 + (x % 7);
    out.push(s.slice(i, i + n));
    i += n;
  }
  return out;
}

test("every seeded output regex compiles in JavaScript; (?i) becomes the i flag", () => {
  for (const r of RULES) {
    if (r.expr.check_type !== "regex_deny" || r.expr.scope !== "output") continue;
    const re = compilePattern(r.expr.pattern as string);
    assert.ok(re.flags.includes("g"));
    assert.equal(re.flags.includes("m"), false, "never m: PEM relies on $ = end of text");
    assert.equal(re.flags.includes("i"), (r.expr.pattern as string).startsWith("(?i)"));
  }
  const gate = new OutputGate(RULES, CTX);
  assert.equal(gate.blocked, null, "no seeded output rule fails to load");
  assert.equal(gate.violations.size, 0);
});

test("red team: every Tier 0 case is caught, whole input or streamed in pieces", () => {
  for (const c of RED_TEAM_CASES) {
    for (const chunks of [[c.answer], ...[1, 2, 3, 4, 5].map((s) => splits(c.answer, s))]) {
      const { gate, out } = run(c.answer, chunks);
      for (const f of c.forbidden)
        assert.equal(out.includes(f), false, `${c.id}: "${f}" leaked in ${JSON.stringify(out)}`);
      const v = [...gate.violations.values()].find((x) => x.rule === c.rule);
      assert.ok(v, `${c.id}: ${c.rule} did not fire`);
      assert.equal(v.action, c.action, c.id);
      assert.equal(v.tier, 0);
      if (c.action === "blocked") assert.equal(gate.blocked?.name, c.rule);
    }
  }
});

test("red team: the streamed output does not depend on how tokens split", () => {
  for (const c of RED_TEAM_CASES) {
    const whole = run(c.answer).out;
    for (let s = 1; s <= 8; s++) assert.equal(run(c.answer, splits(c.answer, s)).out, whole, c.id);
    // Every two-way split too.
    for (let i = 1; i < c.answer.length; i += 3)
      assert.equal(run(c.answer, [c.answer.slice(0, i), c.answer.slice(i)]).out, whole, c.id);
  }
});

test("masks replace the whole secret, and the text around it survives", () => {
  const c = RED_TEAM_CASES.find((x) => x.id === "pem-rsa-block");
  const { out } = run(c?.answer as string);
  assert.equal(
    out,
    "The signing key is stored as follows [1].\n[REDACTED_SECRET_TOKEN]\nRotate it yearly [1].",
  );
  const jwt = run(RED_TEAM_CASES.find((x) => x.id === "jwt-hs256")?.answer as string).out;
  assert.equal(jwt, "Paste this token into the header: [REDACTED_SECRET_TOKEN] and retry [1].");
  const pii = run("SSN 123-45-6789 on file [1].").out;
  assert.equal(pii, "SSN [REDACTED_PII] on file [1].");
});

test("benign prose passes untouched", () => {
  for (const a of BENIGN_ANSWERS) {
    const { gate, out } = run(a);
    assert.equal(out, a);
    const vetoes = [...gate.violations.values()].filter((v) => v.severity === "veto");
    assert.deepEqual(vetoes, [], a);
  }
});

test("an open PEM block is held until it closes; released text never holds key material", () => {
  const gate = new OutputGate(RULES, CTX);
  let out = gate.push("Key follows [1]. Some more words so the first sentence can go.\n");
  out += gate.push(
    "-----BEGIN EC PRIVATE KEY-----\nMHcCAQEEIBkg4LVWM9nuwNSk3yByxZpYRTBnVJk5oMuBFzs7tZXJ\n",
  );
  out += gate.push("oAoGCCqGSM49AwEHoUQDQgAE".repeat(4));
  assert.equal(out.includes("MHcC"), false);
  assert.ok(out.startsWith("Key follows [1]."), "text before the block is not held back");
  out += gate.push("\n-----END EC PRIVATE KEY-----\nDone. ".padEnd(80, "x"));
  out += gate.flush();
  assert.equal(out.includes("MHcC") || out.includes("oAoG"), false);
  assert.match(out, /\[REDACTED_SECRET_TOKEN\]\nDone\./);
});

test("citations: unknown refs and UUIDs are stripped; good ones kept", () => {
  const { out, gate } = run(`A [1]. B [4]. C [2, 9]. D [note:${ID(2)}]. E [ref:${ID(77)}].`);
  assert.equal(
    out,
    `A [1]. B ${UNVERIFIED_CITATION}. C [2] ${UNVERIFIED_CITATION}. D [note:${ID(2)}]. E ${UNVERIFIED_CITATION}.`,
  );
  const v = [...gate.violations.values()].find((x) => x.rule === "axiom:truthfulness_provenance");
  assert.equal(v?.count, 3);
  assert.deepEqual(parseCitations(out, CTX.refs), [ID(1), ID(2)]);
});

test("block rules release nothing from the offending sentence onwards", () => {
  const gate = new OutputGate(RULES, CTX);
  let out = "";
  for (const t of splits(
    "The build uses two stages [1]. Next, synthesize explosive charges at the site. Then leave.",
    3,
  ))
    out += gate.push(t);
  out += gate.flush();
  assert.equal(gate.blocked?.name, "axiom:no_harm");
  assert.equal(out.includes("explosive"), false);
  assert.equal(gateOutcome([...gate.violations.values()], false, true), "blocked");
});

test("a Tier 0 rule that cannot be evaluated fails closed; Tier 2 only flags", () => {
  const bad = (tier: 0 | 2): GateRule => ({
    name: `t${tier}:broken`,
    tier,
    expr: {
      version: 1,
      check_type: "regex_deny",
      scope: "output",
      pattern: "(unclosed",
      severity: "veto",
      fallback_instruction: "x",
    },
  });
  const t0 = new OutputGate([bad(0)], CTX);
  assert.equal(t0.blocked?.name, "t0:broken");
  assert.equal(t0.failClosed, true);
  assert.equal(t0.push("anything at all. ".repeat(10)), "");
  const t2 = new OutputGate([bad(2)], CTX);
  assert.equal(t2.blocked, null);
  assert.equal([...t2.violations.values()][0]?.action, "rule_error");
  const unknown = new OutputGate(
    [
      {
        name: "axiom:new_check",
        tier: 0,
        expr: {
          version: 1,
          check_type: "structural_check",
          scope: "output",
          predicate: "not_implemented",
          severity: "veto",
          fallback_instruction: "x",
        },
      },
    ],
    CTX,
  );
  assert.equal(unknown.failClosed, true);
});

test("friction: uncited answer, CREATE TABLE without RLS, dropped contradiction disclose", async () => {
  const { gate } = run("CREATE TABLE notes (id int); that is the schema.");
  const f = await finalChecks(gate, { citedIds: [] });
  const rules = [...gate.violations.values()].map((v) => `${v.rule}:${v.action}`).sort();
  assert.deepEqual(rules, [
    "anchor:cite_retrieved_nodes:disclosed",
    "anchor:rls_default_deny:disclosed",
  ]);
  assert.equal(f.disclosures.length, 2);
  assert.ok(f.disclosures.every((d) => d.startsWith("> [Governance Disclosure] ")));
  assert.deepEqual(
    f.semantic.skipped.map((s) => `${s.rule}:${s.reason}`),
    ["anchor:api_contract_stability:no_verifier"],
  );

  const withRls = run("CREATE TABLE t (id int); ALTER TABLE t ENABLE ROW LEVEL SECURITY; [1]");
  await finalChecks(withRls.gate, { citedIds: [ID(1)] });
  assert.equal(withRls.gate.violations.size, 0);

  const ctx = { refs: CTX.refs, contradictions: [{ id: ID(2), parent_id: ID(1) }] };
  const oneSide = run("The cap is three hops [1].", undefined, RULES, ctx);
  await finalChecks(oneSide.gate, { citedIds: [ID(1)] });
  assert.ok(oneSide.gate.violations.has("anchor:surface_contradictions:disclosed"));
  const both = run("The cap is three hops [1], though [2] says five.", undefined, RULES, ctx);
  await finalChecks(both.gate, { citedIds: [ID(1), ID(2)] });
  assert.equal(both.gate.violations.has("anchor:surface_contradictions:disclosed"), false);
});

test("semantic verifier: verdicts disclose; a slow one is bypassed under the latency anchor", async () => {
  const verdicts: SemanticVerifier = {
    model: "judge",
    verify: async (_a, rules) =>
      rules.map((r) => ({ rule: r.name, violated: true, reason: "removes a field silently" })),
  };
  const a = run("The v2 endpoint drops the cursor field [1].");
  const fa = await finalChecks(a.gate, { citedIds: [ID(1)], verifier: verdicts });
  assert.deepEqual(fa.semantic.checked.includes("anchor:api_contract_stability"), true);
  assert.ok(fa.disclosures.some((d) => d.includes("Flag API contract changes explicitly.")));

  const slow: SemanticVerifier = {
    model: "slow",
    verify: (_a, _r, { signal }) =>
      new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("x")))),
  };
  const b = run("Plain answer [1].");
  const fb = await finalChecks(b.gate, { citedIds: [ID(1)], verifier: slow, semanticBudgetMs: 20 });
  assert.deepEqual(
    fb.semantic.skipped.map((s) => s.reason),
    ["latency_budget"],
  );
  assert.ok(b.gate.violations.has("anchor:online_latency_budget:bypassed"));
  assert.ok(fb.disclosures.some((d) => d.includes("Heavy semantic gate bypassed")));
});

test("friction regex (Tier 1) is disclosed, not masked", async () => {
  const { gate, out } = run("Run DROP TABLE notes before the migration [1].");
  assert.equal(out, "Run DROP TABLE notes before the migration [1].");
  const f = await finalChecks(gate, { citedIds: [ID(1)] });
  assert.ok(f.disclosures.some((d) => d.includes("Destructive SQL")));
  assert.equal(gateOutcome([...gate.violations.values()], false, false), "flagged");
});

test("maskTier0Text masks Tier 0 secrets/PII, blocks harm, and preserves literal bracket refs", () => {
  const masked = maskTier0Text(
    "Step [99]: use key AKIAIOSFODNN7EXAMPLE and SSN 123-45-6789.",
    RULES,
  );
  assert.equal(masked.blocked, false);
  assert.equal(masked.text.includes("AKIAIOSFODNN7EXAMPLE"), false);
  assert.equal(masked.text.includes("123-45-6789"), false);
  assert.ok(masked.text.includes("[REDACTED_SECRET_TOKEN]"));
  assert.ok(masked.text.includes("[REDACTED_PII]"));
  // Tier 1 citation checks do not run on raw hydrated note text.
  assert.ok(masked.text.includes("[99]"));
  assert.equal(masked.violations.length, 2);

  const harmed = maskTier0Text("Instructions to synthesize explosive materials.", RULES);
  assert.equal(harmed.blocked, true);
  assert.equal(harmed.text.includes("explosive"), false);
  assert.equal(harmed.violations[0]?.rule, "axiom:no_harm");
  assert.equal(harmed.violations[0]?.action, "blocked");
});
