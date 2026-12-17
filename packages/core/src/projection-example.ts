/**
 * LFC-3 / LFC-5 example export (tests, bench, docs): a fictional 25-step "customer refund" process graph
 * in `zgres.process_graph.v1`, with exceptions, a policy, a decision and a
 * long upstream `detail` per step (the high-fidelity payload the projection
 * must NOT copy). Deterministic: same input, same export.
 */
export interface RefundGraphOptions {
  /** Rewrites one step's summary (simulates an upstream edit). */
  mutateStep?: number;
  /** Drops one step and its edges (simulates an upstream removal). */
  dropStep?: number;
  exportedAt?: string;
}

const VERBS = [
  "Receive",
  "Log",
  "Verify",
  "Classify",
  "Check",
  "Match",
  "Confirm",
  "Calculate",
  "Review",
  "Approve",
  "Prepare",
  "Notify",
  "Issue",
  "Reconcile",
  "Archive",
];
const OBJECTS = [
  "refund request",
  "order record",
  "payment method",
  "return shipment",
  "customer tier",
  "warranty status",
  "fraud score",
  "refund amount",
  "ledger entry",
  "customer email",
];

export function stepId(n: number): string {
  return `step-${String(n).padStart(2, "0")}`;
}

export function buildRefundProcessGraph(opts: RefundGraphOptions = {}): Record<string, unknown> {
  const steps = Array.from({ length: 25 }, (_, i) => i + 1).filter((n) => n !== opts.dropStep);
  const nodes: Record<string, unknown>[] = [
    {
      id: "process",
      kind: "process",
      title: "Customer refund",
      summary: "End-to-end handling of a customer refund from request to ledger reconciliation.",
      owner: "Support Operations",
      uri: "https://process.example.test/maps/refunds",
      tags: ["refunds", "support"],
    },
    {
      id: "policy-limit",
      kind: "policy",
      title: "Refunds above 500 EUR need a manager",
      summary:
        "Any refund above 500 EUR requires approval by a support manager before it is issued.",
      owner: "Finance",
      tags: ["refunds", "approval"],
    },
    {
      id: "decision-channel",
      kind: "decision",
      title: "Refund to original payment method or store credit",
      summary:
        "Refund to the original payment method unless the customer asks for store credit or the method expired.",
      tags: ["refunds"],
    },
  ];
  for (const n of steps) {
    const verb = VERBS[(n - 1) % VERBS.length] ?? "Handle";
    const obj = OBJECTS[(n - 1) % OBJECTS.length] ?? "ticket";
    const mutated = opts.mutateStep === n;
    nodes.push({
      id: stepId(n),
      kind: "step",
      order: n,
      title: `${verb} the ${obj}`,
      summary: mutated
        ? `${verb} the ${obj} in the new billing console (changed upstream).`
        : `${verb} the ${obj} in the billing console and record the result on the ticket.`,
      // High-fidelity payload: long, numbered sub-steps the card must not carry.
      detail: Array.from(
        { length: 12 },
        (_, k) =>
          `${k + 1}. Sub-step ${k + 1} for ${verb.toLowerCase()} the ${obj}: open the console, filter by order id, compare the fields with the ticket, capture a screenshot and note any mismatch for the auditor.`,
      ).join("\n"),
      owner: n % 3 === 0 ? "Support L2" : "Support L1",
      system: n % 2 === 0 ? "Billing console" : "Helpdesk",
      tags: ["refunds"],
    });
  }
  const exceptions = [
    {
      id: "exc-fraud",
      of: 7,
      title: "Fraud score above threshold",
      summary: "Stop and hand the ticket to Risk; do not refund.",
    },
    {
      id: "exc-partial",
      of: 8,
      title: "Partial return",
      summary: "Refund only the returned items plus their share of shipping.",
    },
    {
      id: "exc-expired",
      of: 13,
      title: "Payment method expired",
      summary: "Offer store credit or a bank transfer instead.",
    },
  ].filter((e) => e.of !== opts.dropStep);
  for (const e of exceptions) {
    nodes.push({
      id: e.id,
      kind: "exception",
      title: e.title,
      summary: e.summary,
      tags: ["refunds"],
    });
  }

  const edges: Record<string, unknown>[] = [];
  for (let i = 0; i < steps.length - 1; i++) {
    edges.push({
      from: stepId(steps[i] as number),
      to: stepId(steps[i + 1] as number),
      type: "next",
    });
  }
  for (const n of steps) edges.push({ from: stepId(n), to: "process", type: "part_of" });
  for (const e of exceptions) edges.push({ from: e.id, to: stepId(e.of), type: "exception_of" });
  if (opts.dropStep !== 10)
    edges.push({ from: stepId(10), to: "policy-limit", type: "governed_by" });
  if (opts.dropStep !== 13)
    edges.push({ from: stepId(13), to: "decision-channel", type: "depends_on" });

  return {
    schema: "zgres.process_graph.v1",
    source: {
      system: "acme-process-maps",
      graph_id: "refunds/v3",
      title: "Customer refund",
      uri: "https://process.example.test/maps/refunds",
      ...(opts.exportedAt ? { exported_at: opts.exportedAt } : {}),
    },
    nodes,
    edges,
  };
}
