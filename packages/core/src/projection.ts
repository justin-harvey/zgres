/**
 * LFC-3 external context-graph projection (ADR-0006 D3, D5; ADR-0005 D5).
 *
 * Pure, dependency-free. Validates an untrusted `zgres.process_graph.v1`
 * export strictly (unknown keys rejected, bounded sizes, safe URI schemes) and
 * projects every upstream node into ONE bounded low-fidelity card plus typed
 * edges. The card never carries the full procedure: it carries a pointer
 * (`external_ref_id`, `source_uri`) so execution queries hydrate upstream.
 *
 * Card text depends only on the node itself and the graph title, never on its
 * neighbours, so changing one step revises exactly one card.
 */
import { createHash } from "node:crypto";

export const PROCESS_GRAPH_SCHEMA = "zgres.process_graph.v1";

export const PROJECTION_NODE_KINDS = [
  "process",
  "step",
  "exception",
  "policy",
  "decision",
] as const;
export type ProjectionNodeKind = (typeof PROJECTION_NODE_KINDS)[number];

/** Kinds whose cards stand for multi-step execution (ADR-0006 D5). */
export const PROCEDURAL_NODE_KINDS: ReadonlySet<ProjectionNodeKind> = new Set([
  "process",
  "step",
  "exception",
]);

export const PROJECTION_EDGE_TYPES = [
  "next",
  "part_of",
  "exception_of",
  "governed_by",
  "depends_on",
  "extends",
  "refines",
  "supports",
  "contradicts",
  "exemplifies",
] as const;
export type ProjectionEdgeType = (typeof PROJECTION_EDGE_TYPES)[number];

export type ProjectedRelation =
  | "depends_on"
  | "extends"
  | "refines"
  | "supports"
  | "contradicts"
  | "exemplifies";

export const PROJECTION_LIMITS = {
  maxNodes: 2_000,
  maxEdges: 10_000,
  maxIdChars: 128,
  maxTitleChars: 200,
  maxSummaryChars: 600,
  maxDetailChars: 20_000,
  maxLabelChars: 120,
  maxTags: 16,
  maxUriChars: 2_048,
  /** Hard cap on a projected card's `content` (about 150 tokens). */
  maxCardChars: 600,
  /** Cap on the card's `summary` label. */
  maxCardSummaryChars: 120,
} as const;

export interface ProcessGraphSource {
  system: string;
  graph_id: string;
  title?: string;
  uri?: string;
  exported_at?: string;
}

export interface ProcessGraphNode {
  id: string;
  kind: ProjectionNodeKind;
  title: string;
  summary?: string;
  detail?: string;
  order?: number;
  owner?: string;
  system?: string;
  uri?: string;
  tags?: string[];
}

export interface ProcessGraphEdge {
  from: string;
  to: string;
  type: ProjectionEdgeType;
}

export interface ProcessGraphV1 {
  schema: typeof PROCESS_GRAPH_SCHEMA;
  source: ProcessGraphSource;
  nodes: ProcessGraphNode[];
  edges: ProcessGraphEdge[];
}

export interface ProjectionIssue {
  path: string;
  message: string;
}

export class ProjectionValidationError extends Error {
  override name = "ProjectionValidationError";
  readonly issues: ProjectionIssue[];
  constructor(issues: ProjectionIssue[]) {
    super(
      `invalid process graph: ${issues
        .slice(0, 5)
        .map((i) => `${i.path || "(root)"}: ${i.message}`)
        .join("; ")}${issues.length > 5 ? ` (+${issues.length - 5} more)` : ""}`,
    );
    this.issues = issues;
  }
}

const SYSTEM_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/;
const TAG_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
// Control characters other than tab and newline are rejected outright.
// biome-ignore lint/suspicious/noControlCharactersInRegex: deliberate control-char filter
const CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f]/;
const SAFE_URI_SCHEMES = new Set(["https:", "mcp:"]);

const SOURCE_KEYS = new Set(["system", "graph_id", "title", "uri", "exported_at"]);
const NODE_KEYS = new Set([
  "id",
  "kind",
  "title",
  "summary",
  "detail",
  "order",
  "owner",
  "system",
  "uri",
  "tags",
]);
const EDGE_KEYS = new Set(["from", "to", "type"]);
const ROOT_KEYS = new Set(["schema", "source", "nodes", "edges"]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

class Checker {
  readonly issues: ProjectionIssue[] = [];
  fail(path: string, message: string): void {
    if (this.issues.length < 100) this.issues.push({ path, message });
  }
  keys(obj: Record<string, unknown>, allowed: ReadonlySet<string>, path: string): void {
    for (const k of Object.keys(obj)) {
      if (!allowed.has(k)) this.fail(path ? `${path}.${k}` : k, "unknown key");
    }
  }
  text(
    v: unknown,
    path: string,
    opts: { max: number; required?: boolean; multiline?: boolean },
  ): string | undefined {
    if (v === undefined || v === null) {
      if (opts.required) this.fail(path, "required");
      return undefined;
    }
    if (typeof v !== "string") {
      this.fail(path, "must be a string");
      return undefined;
    }
    const s = opts.multiline ? v.replace(/\r\n?/g, "\n").trim() : v.replace(/\s+/g, " ").trim();
    if (CONTROL_RE.test(s)) {
      this.fail(path, "contains control characters");
      return undefined;
    }
    if (!opts.multiline && s.includes("\n")) {
      this.fail(path, "must be a single line");
      return undefined;
    }
    if (s.length === 0) {
      if (opts.required) this.fail(path, "must not be empty");
      return undefined;
    }
    if (s.length > opts.max) {
      this.fail(path, `must be at most ${opts.max} characters`);
      return undefined;
    }
    return s;
  }
  uri(v: unknown, path: string): string | undefined {
    const s = this.text(v, path, { max: PROJECTION_LIMITS.maxUriChars });
    if (s === undefined) return undefined;
    let parsed: URL;
    try {
      parsed = new URL(s);
    } catch {
      this.fail(path, "must be an absolute URI");
      return undefined;
    }
    if (!SAFE_URI_SCHEMES.has(parsed.protocol)) {
      this.fail(path, "scheme must be https: or mcp:");
      return undefined;
    }
    if (parsed.username || parsed.password) {
      this.fail(path, "must not carry credentials");
      return undefined;
    }
    return s;
  }
}

/**
 * Strictly validates an untrusted process-graph export. Throws
 * ProjectionValidationError listing every problem (capped at 100).
 */
export function parseProcessGraph(input: unknown): ProcessGraphV1 {
  const c = new Checker();
  if (!isPlainObject(input))
    throw new ProjectionValidationError([{ path: "", message: "must be an object" }]);
  c.keys(input, ROOT_KEYS, "");
  if (input.schema !== PROCESS_GRAPH_SCHEMA) c.fail("schema", `must be "${PROCESS_GRAPH_SCHEMA}"`);

  const source: ProcessGraphSource = { system: "", graph_id: "" };
  if (!isPlainObject(input.source)) {
    c.fail("source", "must be an object");
  } else {
    const s = input.source;
    c.keys(s, SOURCE_KEYS, "source");
    if (typeof s.system !== "string" || !SYSTEM_RE.test(s.system)) {
      c.fail("source.system", "must match ^[a-z0-9][a-z0-9._-]{0,63}$");
    } else source.system = s.system;
    if (typeof s.graph_id !== "string" || !ID_RE.test(s.graph_id)) {
      c.fail("source.graph_id", "must be 1-128 chars of [A-Za-z0-9._:/@-]");
    } else source.graph_id = s.graph_id;
    const title = c.text(s.title, "source.title", { max: PROJECTION_LIMITS.maxTitleChars });
    if (title) source.title = title;
    const uri = c.uri(s.uri, "source.uri");
    if (uri) source.uri = uri;
    if (s.exported_at !== undefined) {
      if (typeof s.exported_at !== "string" || Number.isNaN(Date.parse(s.exported_at))) {
        c.fail("source.exported_at", "must be an ISO date");
      } else source.exported_at = s.exported_at;
    }
  }

  const nodes: ProcessGraphNode[] = [];
  const nodeIds = new Set<string>();
  if (!Array.isArray(input.nodes)) {
    c.fail("nodes", "must be an array");
  } else if (input.nodes.length === 0) {
    c.fail("nodes", "must not be empty");
  } else if (input.nodes.length > PROJECTION_LIMITS.maxNodes) {
    c.fail("nodes", `at most ${PROJECTION_LIMITS.maxNodes} nodes`);
  } else {
    for (const [i, raw] of (input.nodes as unknown[]).entries()) {
      const p = `nodes[${i}]`;
      if (!isPlainObject(raw)) {
        c.fail(p, "must be an object");
        continue;
      }
      c.keys(raw, NODE_KEYS, p);
      const before = c.issues.length;
      let id = "";
      if (typeof raw.id !== "string" || !ID_RE.test(raw.id)) {
        c.fail(`${p}.id`, "must be 1-128 chars of [A-Za-z0-9._:/@-]");
      } else if (nodeIds.has(raw.id)) {
        c.fail(`${p}.id`, `duplicate node id "${raw.id}"`);
      } else id = raw.id;
      const kind = raw.kind as ProjectionNodeKind;
      if (!PROJECTION_NODE_KINDS.includes(kind)) {
        c.fail(`${p}.kind`, `must be one of ${PROJECTION_NODE_KINDS.join(", ")}`);
      }
      const title = c.text(raw.title, `${p}.title`, {
        max: PROJECTION_LIMITS.maxTitleChars,
        required: true,
      });
      const summary = c.text(raw.summary, `${p}.summary`, {
        max: PROJECTION_LIMITS.maxSummaryChars,
        multiline: true,
      });
      const detail = c.text(raw.detail, `${p}.detail`, {
        max: PROJECTION_LIMITS.maxDetailChars,
        multiline: true,
      });
      let order: number | undefined;
      if (raw.order !== undefined) {
        if (
          !Number.isInteger(raw.order) ||
          (raw.order as number) < 0 ||
          (raw.order as number) > 100_000
        ) {
          c.fail(`${p}.order`, "must be an integer 0-100000");
        } else order = raw.order as number;
      }
      const owner = c.text(raw.owner, `${p}.owner`, { max: PROJECTION_LIMITS.maxLabelChars });
      const system = c.text(raw.system, `${p}.system`, { max: PROJECTION_LIMITS.maxLabelChars });
      const uri = c.uri(raw.uri, `${p}.uri`);
      let tags: string[] | undefined;
      if (raw.tags !== undefined) {
        if (!Array.isArray(raw.tags) || raw.tags.length > PROJECTION_LIMITS.maxTags) {
          c.fail(`${p}.tags`, `must be an array of at most ${PROJECTION_LIMITS.maxTags} tags`);
        } else {
          const seen = new Set<string>();
          raw.tags.forEach((t, j) => {
            const v = typeof t === "string" ? t.trim().toLowerCase() : "";
            if (!TAG_RE.test(v)) c.fail(`${p}.tags[${j}]`, "must match ^[a-z0-9][a-z0-9_-]{0,47}$");
            else seen.add(v);
          });
          tags = [...seen].sort();
        }
      }
      if (c.issues.length !== before || !id || !title) continue;
      nodeIds.add(id);
      nodes.push({
        id,
        kind,
        title,
        ...(summary ? { summary } : {}),
        ...(detail ? { detail } : {}),
        ...(order !== undefined ? { order } : {}),
        ...(owner ? { owner } : {}),
        ...(system ? { system } : {}),
        ...(uri ? { uri } : {}),
        ...(tags && tags.length > 0 ? { tags } : {}),
      });
    }
  }

  const edges: ProcessGraphEdge[] = [];
  const rawEdges = input.edges ?? [];
  if (!Array.isArray(rawEdges)) {
    c.fail("edges", "must be an array");
  } else if (rawEdges.length > PROJECTION_LIMITS.maxEdges) {
    c.fail("edges", `at most ${PROJECTION_LIMITS.maxEdges} edges`);
  } else {
    for (const [i, raw] of (rawEdges as unknown[]).entries()) {
      const p = `edges[${i}]`;
      if (!isPlainObject(raw)) {
        c.fail(p, "must be an object");
        continue;
      }
      c.keys(raw, EDGE_KEYS, p);
      const from = typeof raw.from === "string" ? raw.from : "";
      const to = typeof raw.to === "string" ? raw.to : "";
      const type = raw.type as ProjectionEdgeType;
      if (!nodeIds.has(from)) {
        c.fail(`${p}.from`, "must reference a node id");
        continue;
      }
      if (!nodeIds.has(to)) {
        c.fail(`${p}.to`, "must reference a node id");
        continue;
      }
      if (from === to) {
        c.fail(p, "self loops are not allowed");
        continue;
      }
      if (!PROJECTION_EDGE_TYPES.includes(type)) {
        c.fail(`${p}.type`, `must be one of ${PROJECTION_EDGE_TYPES.join(", ")}`);
        continue;
      }
      edges.push({ from, to, type });
    }
  }

  if (c.issues.length > 0) throw new ProjectionValidationError(c.issues);
  return { schema: PROCESS_GRAPH_SCHEMA, source, nodes, edges };
}

/** Maps an upstream edge onto a memory_edges relation, oriented source -> target. */
export function mapProjectionEdge(edge: ProcessGraphEdge): {
  source: string;
  target: string;
  relation: ProjectedRelation;
} {
  switch (edge.type) {
    case "next":
      // "a then b": b depends on a having happened.
      return { source: edge.to, target: edge.from, relation: "depends_on" };
    case "part_of":
    case "exception_of":
      return { source: edge.from, target: edge.to, relation: "refines" };
    case "governed_by":
      return { source: edge.from, target: edge.to, relation: "depends_on" };
    default:
      return { source: edge.from, target: edge.to, relation: edge.type };
  }
}

export interface ProjectedCard {
  nodeId: string;
  kind: ProjectionNodeKind;
  externalRefId: string;
  sourceUri: string;
  title: string;
  summary: string;
  content: string;
  contentHash: string;
  /** Tier 2 tag names to attach (`lfc:*` base tags + `ext:*` upstream tags). */
  tags: string[];
  procedural: boolean;
  /** True when the card leaves out upstream detail (hydrate the source for it). */
  lossy: boolean;
  order: number | null;
}

export interface ProjectedEdge {
  sourceNodeId: string;
  targetNodeId: string;
  relation: ProjectedRelation;
}

export interface GraphProjection {
  system: string;
  graphId: string;
  title: string | null;
  sourceUri: string | null;
  /** Prefix shared by every card's external_ref_id in this graph. */
  refPrefix: string;
  graphHash: string;
  cards: ProjectedCard[];
  edges: ProjectedEdge[];
}

const KIND_LABEL: Record<ProjectionNodeKind, string> = {
  process: "Process",
  step: "Step",
  exception: "Exception",
  policy: "Policy",
  decision: "Decision",
};

function sha256(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

/** Truncates at a word boundary and appends an ellipsis when cut. */
export function clipText(s: string, max: number): string {
  if (s.length <= max) return s;
  const cut = s.slice(0, Math.max(0, max - 1));
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

function firstParagraph(s: string): string {
  return (s.split(/\n\s*\n/)[0] ?? s).replace(/\s+/g, " ").trim();
}

/** `lfc:<system>/<graph>#<node>`; components URI-encoded so the prefix is unambiguous. */
export function projectionRefPrefix(system: string, graphId: string): string {
  return `lfc:${system}/${encodeURIComponent(graphId)}#`;
}

function buildCard(graph: ProcessGraphV1, node: ProcessGraphNode, prefix: string): ProjectedCard {
  const L = PROJECTION_LIMITS;
  const graphLabel = graph.source.title ?? graph.source.graph_id;
  const procedural = PROCEDURAL_NODE_KINDS.has(node.kind);
  const ordinal = node.kind === "step" && node.order !== undefined ? ` ${node.order}` : "";
  const heading =
    node.kind === "process"
      ? `Process "${node.title}"`
      : `${KIND_LABEL[node.kind]}${ordinal} in "${graphLabel}": ${node.title}`;

  const body = node.summary
    ? firstParagraph(node.summary)
    : node.detail
      ? firstParagraph(node.detail)
      : "";
  const facts = [
    node.owner ? `Owner: ${node.owner}.` : "",
    node.system ? `System: ${node.system}.` : "",
  ]
    .filter(Boolean)
    .join(" ");
  const lossy =
    procedural || Boolean(node.detail && node.detail.replace(/\s+/g, " ").trim() !== body);
  const pointer = lossy ? "Full detail lives in the source; hydrate it before executing." : "";

  // Reserve room for the fixed parts, then clip the free-text body to fit.
  const fixed = [heading, facts, pointer].filter(Boolean).join("\n");
  const room = L.maxCardChars - fixed.length - (body ? 1 : 0);
  const clippedBody = body && room > 20 ? clipText(body, room) : "";
  const content = clipText(
    [heading, clippedBody, facts, pointer].filter(Boolean).join("\n"),
    L.maxCardChars,
  );
  const summary = clipText(node.title, L.maxCardSummaryChars);

  const externalRefId = `${prefix}${encodeURIComponent(node.id)}`;
  const sourceUri =
    node.uri ??
    (graph.source.uri
      ? `${graph.source.uri}#${encodeURIComponent(node.id)}`
      : `mcp://${graph.source.system}/${encodeURIComponent(graph.source.graph_id)}/${encodeURIComponent(node.id)}`);

  const tags = [
    "lfc:projected",
    `lfc:source:${graph.source.system}`,
    ...(procedural ? ["lfc:procedural"] : []),
    ...(node.tags ?? []).map((t) => `ext:${t}`),
  ].sort();

  const contentHash = sha256(
    JSON.stringify({ v: 1, kind: node.kind, summary, content, source_uri: sourceUri, tags }),
  );
  return {
    nodeId: node.id,
    kind: node.kind,
    externalRefId,
    sourceUri,
    title: node.title,
    summary,
    content,
    contentHash,
    tags,
    procedural,
    lossy,
    order: node.order ?? null,
  };
}

/**
 * Projects a validated graph into bounded cards and deduplicated typed edges.
 * `graphHash` ignores `exported_at` so a re-export of identical content is a no-op.
 */
export function projectProcessGraph(graph: ProcessGraphV1): GraphProjection {
  const prefix = projectionRefPrefix(graph.source.system, graph.source.graph_id);
  const cards = graph.nodes.map((n) => buildCard(graph, n, prefix));

  const seen = new Set<string>();
  const edges: ProjectedEdge[] = [];
  for (const e of graph.edges) {
    const m = mapProjectionEdge(e);
    const key = `${m.source}\u0000${m.target}\u0000${m.relation}`;
    if (seen.has(key)) continue;
    seen.add(key);
    edges.push({ sourceNodeId: m.source, targetNodeId: m.target, relation: m.relation });
  }

  const canonical = {
    schema: graph.schema,
    source: {
      system: graph.source.system,
      graph_id: graph.source.graph_id,
      title: graph.source.title ?? null,
      uri: graph.source.uri ?? null,
    },
    nodes: [...graph.nodes].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    edges: [...edges].sort((a, b) => {
      const ka = `${a.sourceNodeId}\u0000${a.targetNodeId}\u0000${a.relation}`;
      const kb = `${b.sourceNodeId}\u0000${b.targetNodeId}\u0000${b.relation}`;
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    }),
  };
  return {
    system: graph.source.system,
    graphId: graph.source.graph_id,
    title: graph.source.title ?? null,
    sourceUri: graph.source.uri ?? null,
    refPrefix: prefix,
    graphHash: sha256(JSON.stringify(canonical)),
    cards,
    edges,
  };
}
