/**
 * Recall reads (doc 02 Queries A and B, doc 04 §1.2 and §1.3, ADR-0001 D8, D15).
 *
 * The query is embedded before any connection is taken, then one read-only
 * transaction runs the hybrid entry-point search and the weighted walk. The
 * connection is released before synthesis starts, so a slow model never holds
 * a database connection.
 */
import {
  anchorGateKeeps,
  branchLabel,
  buildQualifyingQuestion,
  type CandidateBranch,
  type CriticalityTier,
  DEFAULT_BRANCH_AMBIGUITY_MARGIN,
  DEFAULT_ROUTE_SESSION_TTL_MINUTES,
  detectBranchAmbiguity,
  type GateRule,
  HOP_ATTENUATION,
  type HydratableNote,
  MAX_FORKS,
  MAX_HOPS,
  type MemoryRing,
  maskTier0Text,
  type PackedHydratedNote,
  type ProjectedCardMeta,
  packHydratedNotes,
  RECALL_ANCHOR_MIN_SIM_RATIO,
  RECALL_ANCHORS,
  RECALL_CANDIDATES,
  RECALL_MIN_SIMILARITY,
  type RecallNote,
  RRF_K,
  SYSTEM_TENANT_ID,
  TOKEN_BUDGET,
  TRAVERSAL_SEED_MIN_RATIO,
  TRAVERSAL_WALK_MIN_SIM_RATIO,
  TRAVERSAL_WEIGHT_FLOOR,
  type Violation,
  walkGateKeeps,
} from "@zgres/core";
import { type Embedder, embedQuery, toVectorLiteral } from "@zgres/llm";
import { loadGateRules } from "./governance.ts";
import type { Db, TxContext, TxRunner } from "./tx.ts";

export interface Anchor {
  id: string;
  rrf_score: number;
  vector_similarity: number | null;
  lexical_score: number | null;
  semantic_rank: number | null;
  lexical_rank: number | null;
}

/**
 * Doc 02 Query A. HNSW with iterative scan (relaxed order, then re-ranked),
 * so the status and RLS filters do not starve the candidate list. Pass a
 * null vector to search lexically only (embedder down).
 */
export async function hybridSearch(
  db: Db,
  vector: readonly number[] | null,
  query: string,
  opts: { anchors?: number; candidates?: number; minSimilarity?: number } = {},
): Promise<Anchor[]> {
  const anchors = opts.anchors ?? RECALL_ANCHORS;
  // null reads system_config.recall_min_similarity (tenant override first, D27).
  const minSimilarity = opts.minSimilarity ?? null;
  const candidates = opts.candidates ?? RECALL_CANDIDATES;
  await db.query("SET LOCAL hnsw.iterative_scan = 'relaxed_order'");
  await db.query("SET LOCAL hnsw.ef_search = 100");
  const semantic = vector
    ? `SELECT id, sim, row_number() OVER (ORDER BY dist, id) AS r FROM (
         SELECT id, embedding <=> $1::vector AS dist, 1 - (embedding <=> $1::vector) AS sim
         FROM atomic_notes
         WHERE status = 'active' AND embedding IS NOT NULL
         ORDER BY embedding <=> $1::vector
         LIMIT $3) s
       WHERE sim >= coalesce($6::float8, (SELECT zg_config_num('recall_min_similarity', $7)::float8))`
    : "SELECT NULL::uuid AS id, NULL::float8 AS sim, NULL::bigint AS r WHERE $1::text IS NULL AND $6::float8 IS NULL AND $7::numeric IS NULL AND false";
  const { rows } = await db.query<Anchor>(
    `WITH semantic AS (${semantic}),
     lexical AS (
       SELECT id, score, row_number() OVER (ORDER BY score DESC, id) AS r
       FROM zg_recall_lexical($2::text, $3::int))
     SELECT coalesce(s.id, l.id) AS id,
            coalesce(1.0 / ($5 + s.r), 0) + coalesce(1.0 / ($5 + l.r), 0) AS rrf_score,
            s.sim AS vector_similarity, l.score AS lexical_score,
            s.r AS semantic_rank, l.r AS lexical_rank
     FROM semantic s FULL OUTER JOIN lexical l ON s.id = l.id
     ORDER BY rrf_score DESC, coalesce(s.r, 1e9), coalesce(l.r, 1e9), id
     LIMIT $4`,
    [
      vector ? toVectorLiteral(vector) : null,
      query,
      candidates,
      anchors,
      RRF_K,
      minSimilarity,
      RECALL_MIN_SIMILARITY,
    ],
  );
  return rows.map((r) => ({
    id: r.id,
    rrf_score: Number(r.rrf_score),
    vector_similarity: r.vector_similarity === null ? null : Number(r.vector_similarity),
    lexical_score: r.lexical_score === null ? null : Number(r.lexical_score),
    semantic_rank: r.semantic_rank === null ? null : Number(r.semantic_rank),
    lexical_rank: r.lexical_rank === null ? null : Number(r.lexical_rank),
  }));
}

export interface TraversalRow {
  note_id: string;
  depth: number;
  weight: number;
  relation_type: string | null;
  edge_id: string | null;
  path: string[];
}

export interface WalkOptions {
  maxHops?: number;
  maxForks?: number;
  /** Cap on distinct notes returned, best first. */
  limit?: number;
  /** Seeds the walk may expand from; unset = every seed. Others are returned at depth 0 only. */
  expandIds?: readonly string[];
}

/** Anchors strong enough to seed the walk (TRAVERSAL_SEED_MIN_RATIO). */
export function walkSeeds(
  anchors: readonly { id: string; rrf_score: number }[],
  minRatio: number = TRAVERSAL_SEED_MIN_RATIO,
): string[] {
  const top = Math.max(0, ...anchors.map((a) => a.rrf_score));
  if (top <= 0 || minRatio <= 0) return anchors.map((a) => a.id);
  return anchors.filter((a) => a.rrf_score >= top * minRatio).map((a) => a.id);
}

const clampInt = (v: number | undefined, b: { min: number; max: number; default: number }) =>
  Math.min(b.max, Math.max(b.min, Math.trunc(v ?? b.default)));

/**
 * Doc 02 Query B, with the D8 fixes: the anchor selects the seeds themselves
 * (depth 0), so a seed without inbound edges still walks; several seeds walk
 * in one statement; the depth cap is a parameter. Per frontier note only the
 * top max_forks outgoing edges by composite weight are followed; a child whose
 * composite weight falls below the floor is not emitted; the path array stops
 * cycles. Notes reached by several paths keep their best path.
 */
export async function traverse(
  db: Db,
  seeds: readonly string[],
  opts: WalkOptions = {},
): Promise<TraversalRow[]> {
  if (seeds.length === 0) return [];
  const { rows } = await db.query<TraversalRow>(
    `WITH RECURSIVE walk AS (
       SELECT n.id AS note_id, ARRAY[n.id] AS path, 0 AS depth, 1.0::float8 AS weight,
              NULL::text AS relation_type, NULL::uuid AS edge_id
       FROM atomic_notes n
       WHERE n.id = ANY($1::uuid[]) AND n.status = 'active'
       UNION ALL
       SELECT b.note_id, b.path, b.depth, b.weight, b.relation_type, b.edge_id
       FROM (
         SELECT t.id AS note_id, w.path || t.id AS path, w.depth + 1 AS depth,
                w.weight * e.hebbian_weight::float8 * $4 AS weight,
                e.relation_type, e.id AS edge_id,
                row_number() OVER (
                  PARTITION BY w.note_id
                  ORDER BY w.weight * e.hebbian_weight::float8 DESC, e.id
                ) AS fork
         FROM walk w
         JOIN memory_edges e ON e.source_note_id = w.note_id
         JOIN atomic_notes t ON t.id = e.target_note_id
         WHERE w.depth < $2
           AND (w.depth > 0 OR $7::uuid[] IS NULL OR w.note_id = ANY($7::uuid[]))
           AND t.status = 'active'
           AND t.id <> ALL (w.path)
           AND e.relation_type <> 'superseded_by'
           AND w.weight * e.hebbian_weight::float8 * $4 >= $5
       ) b
       WHERE b.fork <= $3
     )
     SELECT note_id, depth, weight, relation_type, edge_id, path FROM (
       SELECT DISTINCT ON (note_id) *
       FROM walk
       ORDER BY note_id, weight DESC, depth
     ) best
     ORDER BY weight DESC, depth, note_id
     LIMIT $6`,
    [
      seeds,
      clampInt(opts.maxHops, MAX_HOPS),
      clampInt(opts.maxForks, MAX_FORKS),
      HOP_ATTENUATION,
      TRAVERSAL_WEIGHT_FLOOR,
      opts.limit ?? 500,
      opts.expandIds ?? null,
    ],
  );
  return rows.map((r) => ({ ...r, depth: Number(r.depth), weight: Number(r.weight) }));
}

/**
 * ADR-0001 D31: drops anchors whose query cosine is under the tenant's
 * recall_anchor_min_sim_ratio times the strongest anchor's (anchorGateKeeps),
 * before the walk, so a weak anchor neither seeds the walk nor lowers the
 * D30 floor; the walk can still reach it from a strong anchor. `ratio` wins
 * over the config. A no-op with fewer than two anchor cosines (lexical-only
 * recall, one-note lookups) and at ratio 0. Never dropped: a Tier 0/1
 * anchor (as in D30), and an anchor joined to a kept one by an edge in
 * either direction (any type but superseded_by). The walk follows edges one
 * way only, and ingest points them from the newer note to the older, so the
 * second note of a chain is often a weak anchor the strong one cannot walk
 * to; a contradicts edge must keep both sides in the subgraph. Only a weak
 * anchor with no link to the kept ones (a distractor) is dropped.
 */
export async function gateAnchors(db: Db, anchors: Anchor[], ratio?: number): Promise<Anchor[]> {
  if (anchors.filter((a) => a.vector_similarity !== null).length < 2 || ratio === 0) return anchors;
  let r = ratio;
  if (r === undefined) {
    const { rows } = await db.query<{ ratio: string | number }>(
      "SELECT zg_config_num('recall_anchor_min_sim_ratio', $1) AS ratio",
      [RECALL_ANCHOR_MIN_SIM_RATIO],
    );
    r = Number(rows[0]?.ratio ?? RECALL_ANCHOR_MIN_SIM_RATIO);
  }
  const kept = new Set(anchorGateKeeps(anchors, r).map((a) => a.id));
  const dropped = anchors.filter((a) => !kept.has(a.id)).map((a) => a.id);
  if (dropped.length === 0) return anchors;
  const { rows } = await db.query<{ id: string }>(
    `SELECT a.id FROM atomic_notes a
      WHERE a.id = ANY($1::uuid[])
        AND (a.effective_tier <= 1 OR EXISTS (
          SELECT 1 FROM memory_edges e
           WHERE e.relation_type <> 'superseded_by'
             AND ((e.source_note_id = a.id AND e.target_note_id = ANY($2::uuid[]))
               OR (e.target_note_id = a.id AND e.source_note_id = ANY($2::uuid[])))))`,
    [dropped, [...kept]],
  );
  for (const row of rows) kept.add(String(row.id));
  return anchors.filter((a) => kept.has(a.id));
}

/**
 * ADR-0001 D30: drops walked notes that sit too far from the query where a
 * seed's walk forked (walkGateKeeps; the seed is the first note of the
 * row's best path). Reads the session tenant's ratio through
 * zg_config_num (an override wins over the install value; `ratio` wins over
 * both), then the walked notes' embeddings. A no-op without a query vector,
 * with the ratio at 0, or when no seed's walk forked.
 */
export async function gateWalked(
  db: Db,
  walked: readonly TraversalRow[],
  vector: readonly number[] | null,
  ratio?: number,
): Promise<{ kept: TraversalRow[]; gated: number }> {
  const seedOf = (w: TraversalRow) => w.path[0] ?? w.note_id;
  const perGroup = new Map<string, number>();
  for (const w of walked) {
    if (w.depth === 0) continue;
    const g = `${seedOf(w)}:${w.depth}`;
    perGroup.set(g, (perGroup.get(g) ?? 0) + 1);
  }
  const forked = [...perGroup.values()].some((n) => n > 1);
  if (!vector || !forked || ratio === 0) return { kept: [...walked], gated: 0 };
  let r = ratio;
  if (r === undefined) {
    const { rows } = await db.query<{ ratio: string | number }>(
      "SELECT zg_config_num('recall_walk_min_sim_ratio', $1) AS ratio",
      [TRAVERSAL_WALK_MIN_SIM_RATIO],
    );
    r = Number(rows[0]?.ratio ?? TRAVERSAL_WALK_MIN_SIM_RATIO);
  }
  if (!(r > 0)) return { kept: [...walked], gated: 0 };
  const { rows } = await db.query<{ id: string; sim: number | null; tier: number }>(
    `SELECT id, 1 - (embedding <=> $2::vector) AS sim, effective_tier AS tier
       FROM atomic_notes WHERE id = ANY($1::uuid[])`,
    [walked.map((w) => w.note_id), toVectorLiteral(vector)],
  );
  const byId = new Map(rows.map((row) => [row.id, row]));
  const scored = walked.map((w) => {
    const n = byId.get(w.note_id);
    return {
      row: w,
      seed: seedOf(w),
      depth: w.depth,
      relation_type: w.relation_type,
      sim: n?.sim == null ? null : Number(n.sim),
      tier: n ? Number(n.tier) : 2,
    };
  });
  const kept = walkGateKeeps(scored, r).map((s) => s.row);
  return { kept, gated: walked.length - kept.length };
}

interface NoteRow {
  id: string;
  tenant_id: string;
  content: string;
  summary: string | null;
  ring: MemoryRing;
  effective_tier: number;
  external_ref_id: string | null;
  source_uri: string | null;
  lfc?: Record<string, unknown> | null;
}

/** Narrows `metadata.lfc` (written only by the LFC-3 projection) to what recall uses. */
function projectedMeta(raw: unknown): ProjectedCardMeta | null {
  if (!raw || typeof raw !== "object") return null;
  const m = raw as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" && v.length > 0 ? v : null);
  return {
    source_id: str(m.source_id),
    kind: str(m.kind),
    node_id: str(m.node_id),
    procedural: m.procedural === true,
    lossy: m.lossy === true,
  };
}

const NOTE_COLUMNS =
  "id, tenant_id, content, summary, ring, effective_tier, external_ref_id, source_uri, CASE WHEN artifact_type = 'process_card' THEN metadata->'lfc' END AS lfc";

export interface RecallTrace {
  anchors_identified: number;
  traversed_nodes: number;
  /** Database time for search plus walk. */
  execution_ms: number;
  embed_ms: number;
  /** "unavailable" when the query could not be embedded and recall ran lexically only. */
  semantic: "ok" | "unavailable";
  /** LFC-5: Tier 0/1 notes added by the rule rail (absent when none). */
  rule_rail?: number;
  /** ADR-0001 D30: walked notes dropped by the query-similarity gate (absent when none). */
  walk_gated?: number;
  /** ADR-0001 D31: anchors dropped by the anchor-side gate before the walk (absent when none). */
  anchors_gated?: number;
}

export interface QualifyingQuestion {
  route_session_id: string;
  hub_note_id: string;
  question: string;
  candidate_branches: CandidateBranch[];
  confidence_delta: number;
  expires_at: string;
}

export type RouteSessionErrorCode =
  | "route_session_not_found"
  | "route_session_expired"
  | "route_session_already_resolved"
  | "invalid_branch_id";

const ROUTE_SESSION_HTTP_STATUS: Record<RouteSessionErrorCode, number> = {
  route_session_not_found: 404,
  route_session_expired: 410,
  route_session_already_resolved: 409,
  invalid_branch_id: 400,
};

export class RouteSessionError extends Error {
  readonly code: RouteSessionErrorCode;
  readonly httpStatus: number;
  constructor(code: RouteSessionErrorCode, message?: string) {
    super(message ?? code);
    this.code = code;
    this.httpStatus = ROUTE_SESSION_HTTP_STATUS[code];
  }
}

export interface RecallAmbiguity {
  hub_note_id: string;
  confidence_delta: number;
  margin: number;
}

export interface RecallResult {
  anchors: Anchor[];
  /** Output-scope rules active for this recall (ADR-0001 D16). */
  rules: GateRule[];
  /** Anchors first (by RRF), then walked notes by composite weight. */
  notes: RecallNote[];
  trace: RecallTrace;
  /** Present when interactive=true paused at an ambiguous hub (M7, ADR D24). */
  qualifying_question?: QualifyingQuestion;
  /**
   * Present when a non-interactive recall detected an ambiguous anchor hub
   * (top1 - top2 < branch_ambiguity_margin) for cascade trigger evaluation
   * (ADR-0004 ESC-1).
   */
  ambiguity?: RecallAmbiguity;
  /**
   * Count of `contradicts` edges connecting any two notes in the retrieved
   * subgraph (catches contradicting anchors that both entered at depth 0).
   */
  subgraph_contradictions?: number;
  /** The same edges as [source, target] note-id pairs (LFC-4 conflict_note_ids), first 20. */
  contradiction_pairs?: [string, string][];
}

async function subgraphContradictionPairs(
  db: Db,
  ids: readonly string[],
): Promise<[string, string][]> {
  if (ids.length < 2) return [];
  const { rows } = await db.query<{ s: string; t: string }>(
    `SELECT source_note_id AS s, target_note_id AS t FROM memory_edges
      WHERE relation_type = 'contradicts'
        AND source_note_id = ANY($1::uuid[])
        AND target_note_id = ANY($1::uuid[])
      ORDER BY source_note_id, target_note_id`,
    [ids],
  );
  return rows.map((r) => [String(r.s), String(r.t)]);
}

export interface RecallParams {
  query: string;
  maxHops?: number;
  maxForks?: number;
  anchors?: number;
  interactive?: boolean;
  /** When true on a non-interactive recall, detect hub ambiguity without pausing. */
  checkAmbiguity?: boolean;
  /**
   * LFC-5 Tier 1 rule rail: up to this many extra depth-0 notes drawn only
   * from the tenant's own Tier 0/1 notes that match the query (lexical hit or
   * similarity >= recall_min_similarity) and the walk did not reach. 0/unset
   * = off. The API turns it on for fidelity "index" (ADR-0006 LFC-5 decision 2).
   */
  ruleRail?: number;
  /**
   * Override of TRAVERSAL_SEED_MIN_RATIO (0..1): anchors below this share of
   * the top anchor's RRF score are returned but not expanded. Bench/tuning only.
   */
  seedMinRatio?: number;
  /**
   * Override of recall_walk_min_sim_ratio (ADR-0001 D30): where the walk
   * forked, walked notes whose query cosine is under this share of the
   * weakest anchor's are dropped. 0 = off. Bench/tuning only.
   */
  walkMinSimRatio?: number;
  /**
   * Override of recall_anchor_min_sim_ratio (ADR-0001 D31, anchorGateKeeps):
   * anchors whose query cosine is under this share of the strongest
   * anchor's are dropped before the walk. 0 = off. Bench/tuning only.
   */
  anchorMinSimRatio?: number;
}

export const RULE_RAIL_MAX = 3;

interface RailRow {
  id: string;
  sim: number | null;
  lex: number | null;
}

/**
 * Tier 0/1 notes of the caller's tenant (never constitution notes) that match
 * the query, best first by RRF over their own semantic and lexical ranks.
 * Uses the partial index from migration 0032, so it reads only rule notes.
 */
export async function ruleRailSearch(
  db: Db,
  vector: readonly number[] | null,
  query: string,
  exclude: readonly string[],
  limit: number,
): Promise<RailRow[]> {
  const n = Math.min(RULE_RAIL_MAX, Math.max(0, Math.trunc(limit)));
  if (n === 0) return [];
  const { rows } = await db.query<RailRow>(
    `WITH q AS (SELECT zg_recall_tsquery($2::text) AS tsq),
     rules AS (
       SELECT a.id,
              CASE WHEN $1::text IS NULL OR a.embedding IS NULL THEN NULL
                   ELSE 1 - (a.embedding <=> ($1::text)::vector) END AS sim,
              CASE WHEN q.tsq IS NOT NULL AND a.search_tsv @@ q.tsq
                   THEN ts_rank_cd(a.search_tsv, q.tsq) END AS lex
       FROM atomic_notes a, q
       WHERE a.tenant_id = zg_current_tenant() AND a.status = 'active' AND a.effective_tier <= 1
         AND NOT (a.id = ANY ($3::uuid[]))),
     ranked AS (
       SELECT id, sim, lex,
              CASE WHEN sim IS NOT NULL THEN row_number() OVER (ORDER BY sim DESC NULLS LAST, id) END AS sr,
              CASE WHEN lex IS NOT NULL THEN row_number() OVER (ORDER BY lex DESC NULLS LAST, id) END AS lr
       FROM rules
       WHERE lex IS NOT NULL OR sim >= (SELECT zg_config_num('recall_min_similarity', $4)::float8))
     SELECT id, sim::float8 AS sim, lex::float8 AS lex
     FROM ranked
     ORDER BY coalesce(1.0 / ($5 + sr), 0) + coalesce(1.0 / ($5 + lr), 0) DESC, id
     LIMIT $6`,
    [vector ? toVectorLiteral(vector) : null, query, exclude, RECALL_MIN_SIMILARITY, RRF_K, n],
  );
  return rows;
}

interface OutgoingBranchRow {
  hub_id: string;
  routing_prompt: string | null;
  edge_id: string;
  branch_id: string;
  relation_type: string;
  score: number;
  content: string;
  summary: string | null;
}

async function loadRoutingConfig(db: Db): Promise<{ margin: number; ttlMinutes: number }> {
  const { rows } = await db.query<{ key: string; value_numeric: string | number }>(
    `SELECT key, value_numeric FROM system_config
      WHERE key = ANY($1::text[])`,
    [["branch_ambiguity_margin", "route_session_ttl_minutes"]],
  );
  const byKey = new Map(rows.map((r) => [r.key, Number(r.value_numeric)]));
  const margin = byKey.get("branch_ambiguity_margin") ?? DEFAULT_BRANCH_AMBIGUITY_MARGIN;
  const ttlMinutes = Math.max(
    1,
    Math.trunc(byKey.get("route_session_ttl_minutes") ?? DEFAULT_ROUTE_SESSION_TTL_MINUTES),
  );
  return { margin, ttlMinutes };
}

interface AmbiguousHubMatch {
  hub_note_id: string;
  prompt: string | null;
  branches: CandidateBranch[];
  confidence_delta: number;
  margin: number;
  ttlMinutes: number;
}

async function findAmbiguousHub(
  db: Db,
  anchors: readonly Anchor[],
  maxForks: number | undefined,
): Promise<AmbiguousHubMatch | null> {
  if (anchors.length === 0) return null;
  const { margin, ttlMinutes } = await loadRoutingConfig(db);
  if (margin <= 0) return null;
  const anchorIds = anchors.map((a) => a.id);
  const { rows } = await db.query<OutgoingBranchRow>(
    `SELECT e.source_note_id AS hub_id, h.routing_prompt,
            e.id AS edge_id, e.target_note_id AS branch_id,
            e.relation_type, e.hebbian_weight::float8 AS score,
            t.content, t.summary
       FROM atomic_notes h
       JOIN memory_edges e ON e.source_note_id = h.id
       JOIN atomic_notes t ON t.id = e.target_note_id
      WHERE h.id = ANY($1::uuid[])
        AND h.tenant_id <> $2::uuid
        AND h.status = 'active'
        AND t.status = 'active'
        AND e.relation_type <> 'superseded_by'
        AND e.hebbian_weight::float8 * $3 >= $4
      ORDER BY e.hebbian_weight DESC, e.id`,
    [anchorIds, SYSTEM_TENANT_ID, HOP_ATTENUATION, TRAVERSAL_WEIGHT_FLOOR],
  );
  if (rows.length < 2) return null;
  const forkCap = Math.max(2, clampInt(maxForks, MAX_FORKS));
  const byHub = new Map<string, { prompt: string | null; branches: CandidateBranch[] }>();
  for (const r of rows) {
    let entry = byHub.get(r.hub_id);
    if (!entry) {
      entry = { prompt: r.routing_prompt, branches: [] };
      byHub.set(r.hub_id, entry);
    }
    if (entry.branches.length >= forkCap) continue;
    entry.branches.push({
      branch_id: r.branch_id,
      edge_id: r.edge_id,
      relation_type: r.relation_type,
      label: branchLabel(r.content, r.summary),
      score: Math.round(Number(r.score) * 10_000) / 10_000,
    });
  }
  for (const a of anchors) {
    const entry = byHub.get(a.id);
    if (!entry) continue;
    const delta = detectBranchAmbiguity(entry.branches, margin);
    if (delta === null) continue;
    return {
      hub_note_id: a.id,
      prompt: entry.prompt,
      branches: entry.branches,
      confidence_delta: delta,
      margin,
      ttlMinutes,
    };
  }
  return null;
}

async function createRouteSession(
  db: Db,
  query: string,
  match: AmbiguousHubMatch,
): Promise<QualifyingQuestion> {
  const question = buildQualifyingQuestion(match.prompt, match.branches);
  const ins = await db.query<{ session_id: string; expires_at: string }>(
    `INSERT INTO route_sessions (query_text, hub_note_id, candidate_branches, expires_at)
     VALUES ($1, $2, $3::jsonb, clock_timestamp() + make_interval(mins => $4))
     RETURNING session_id, expires_at`,
    [query, match.hub_note_id, JSON.stringify(match.branches), match.ttlMinutes],
  );
  const saved = ins.rows[0] as { session_id: string; expires_at: string };
  return {
    route_session_id: saved.session_id,
    hub_note_id: match.hub_note_id,
    question,
    candidate_branches: match.branches,
    confidence_delta: match.confidence_delta,
    expires_at: new Date(saved.expires_at).toISOString(),
  };
}

/**
 * Slots rule-rail notes right after the anchors (depth 0, weight just under
 * the weakest anchor), so the index packs them before any walked note and a
 * tight token budget cannot squeeze them out first.
 */
function withRuleRail(
  notes: RecallNote[],
  rail: readonly RailRow[],
  rows: readonly NoteRow[],
): RecallNote[] {
  if (rail.length === 0) return notes;
  const byId = new Map(rows.map((r) => [r.id, r]));
  const anchorsEnd = notes.findIndex((n) => n.depth !== 0);
  const cut = anchorsEnd === -1 ? notes.length : anchorsEnd;
  const floor = notes.slice(0, cut).reduce((m, n) => Math.min(m, n.weight), 1);
  const extra: RecallNote[] = [];
  rail.forEach((r, i) => {
    const n = byId.get(r.id);
    if (!n) return;
    extra.push({
      id: n.id,
      content: n.content,
      summary: n.summary,
      ring: n.ring,
      tier: n.effective_tier as CriticalityTier,
      depth: 0,
      weight: Math.max(0, floor * 0.99 - i * 1e-4),
      relation_type: null,
      edge_id: null,
      parent_id: null,
      system: false,
      external_ref_id: n.external_ref_id,
      source_uri: n.source_uri,
      lfc: projectedMeta(n.lfc),
      rule_rail: true,
    });
  });
  return [...notes.slice(0, cut), ...extra, ...notes.slice(cut)];
}

function hydrateNotes(
  walked: readonly TraversalRow[],
  rows: readonly NoteRow[],
  anchorScore: ReadonlyMap<string, number>,
  topAnchorScore: number,
): RecallNote[] {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const notes: RecallNote[] = [];
  for (const w of walked) {
    const n = byId.get(w.note_id);
    if (!n) continue;
    const isAnchor = w.depth === 0;
    notes.push({
      id: n.id,
      content: n.content,
      summary: n.summary,
      ring: n.ring,
      tier: n.effective_tier as CriticalityTier,
      depth: w.depth,
      weight: isAnchor ? (anchorScore.get(n.id) ?? 1) / topAnchorScore : w.weight,
      relation_type: w.relation_type,
      edge_id: w.edge_id,
      parent_id: w.path.length > 1 ? (w.path[w.path.length - 2] ?? null) : null,
      system: n.tenant_id === SYSTEM_TENANT_ID,
      external_ref_id: n.external_ref_id,
      source_uri: n.source_uri,
      lfc: projectedMeta(n.lfc),
    });
  }
  notes.sort((a, b) => {
    if ((a.depth === 0) !== (b.depth === 0)) return a.depth === 0 ? -1 : 1;
    return b.weight - a.weight || a.depth - b.depth || (a.id < b.id ? -1 : 1);
  });
  return notes;
}

/** Embeds the query, then runs Query A and Query B in one transaction. */
export async function recall(
  deps: { tx: TxRunner; embedder: Embedder },
  ctx: TxContext,
  params: RecallParams,
): Promise<RecallResult> {
  const t0 = performance.now();
  let vector: number[] | null = null;
  try {
    vector = await embedQuery(deps.embedder, params.query);
  } catch {
    vector = null;
  }
  const embedMs = performance.now() - t0;
  return deps.tx(ctx, async (db) => {
    const t1 = performance.now();
    const found = await hybridSearch(db, vector, params.query, { anchors: params.anchors });
    const anchors = await gateAnchors(db, found, params.anchorMinSimRatio);
    let ambiguity: RecallAmbiguity | undefined;
    if (params.interactive || params.checkAmbiguity) {
      const match = await findAmbiguousHub(db, anchors, params.maxForks);
      if (match) {
        if (params.interactive) {
          const paused = await createRouteSession(db, params.query, match);
          const execMs = performance.now() - t1;
          return {
            anchors,
            rules: [],
            notes: [],
            trace: {
              anchors_identified: anchors.length,
              traversed_nodes: 0,
              execution_ms: Math.round(execMs * 10) / 10,
              embed_ms: Math.round(embedMs * 10) / 10,
              semantic: vector ? "ok" : "unavailable",
            },
            qualifying_question: paused,
          };
        }
        ambiguity = {
          hub_note_id: match.hub_note_id,
          confidence_delta: match.confidence_delta,
          margin: match.margin,
        };
      }
    }
    const reached = await traverse(
      db,
      anchors.map((a) => a.id),
      {
        maxHops: params.maxHops,
        maxForks: params.maxForks,
        expandIds: walkSeeds(anchors, params.seedMinRatio),
      },
    );
    const { kept: walked, gated } = await gateWalked(db, reached, vector, params.walkMinSimRatio);
    const walkedIds = walked.map((w) => w.note_id);
    const rail = params.ruleRail
      ? await ruleRailSearch(db, vector, params.query, walkedIds, params.ruleRail)
      : [];
    const ids = [...walkedIds, ...rail.map((r) => r.id)];
    const { rows } = await db.query<NoteRow>(
      `SELECT ${NOTE_COLUMNS}
         FROM atomic_notes WHERE id = ANY($1::uuid[])`,
      [ids],
    );
    // Output rules of every anchor found and every note the walk reached,
    // gated ones included, so neither D30 nor D31 weakens the post-check.
    const rules = await loadGateRules(db, [
      ...new Set([...found.map((a) => a.id), ...reached.map((w) => w.note_id)]),
      ...rail.map((r) => r.id),
    ]);
    const contradictionPairs = await subgraphContradictionPairs(db, ids);
    const subgraphContradictions = contradictionPairs.length;
    const execMs = performance.now() - t1;
    const anchorScore = new Map(anchors.map((a) => [a.id, a.rrf_score]));
    const top = anchors[0]?.rrf_score || 1;
    const notes = withRuleRail(hydrateNotes(walked, rows, anchorScore, top), rail, rows);
    return {
      anchors,
      rules,
      notes,
      trace: {
        anchors_identified: anchors.length,
        traversed_nodes: notes.length - anchors.length - rail.length,
        ...(found.length > anchors.length ? { anchors_gated: found.length - anchors.length } : {}),
        ...(rail.length > 0 ? { rule_rail: rail.length } : {}),
        ...(gated > 0 ? { walk_gated: gated } : {}),
        execution_ms: Math.round(execMs * 10) / 10,
        embed_ms: Math.round(embedMs * 10) / 10,
        semantic: vector ? "ok" : "unavailable",
      },
      ...(ambiguity ? { ambiguity } : {}),
      ...(subgraphContradictions > 0
        ? {
            subgraph_contradictions: subgraphContradictions,
            contradiction_pairs: contradictionPairs.slice(0, 20),
          }
        : {}),
    };
  });
}

export interface ResumeRecallParams {
  routeSessionId: string;
  selectedBranchId: string;
  maxHops?: number;
  maxForks?: number;
}

export interface ResumedRecall extends RecallResult {
  queryText: string;
  hubNoteId: string;
}

interface RouteSessionRow {
  session_id: string;
  query_text: string;
  hub_note_id: string;
  candidate_branches: CandidateBranch[];
  status: "pending" | "resolved" | "expired";
  is_expired: boolean;
}

/**
 * Resumes a paused interactive route session along `selectedBranchId`
 * (doc 04 §1.2, M7). Marks expired sessions in-place before throwing
 * RouteSessionError("route_session_expired") so HTTP 410 is durable.
 */
export async function resumeRecall(
  deps: { tx: TxRunner },
  ctx: TxContext,
  params: ResumeRecallParams,
): Promise<ResumedRecall> {
  const outcome = await deps.tx(
    ctx,
    async (
      db,
    ): Promise<{ ok: true; data: ResumedRecall } | { ok: false; error: RouteSessionErrorCode }> => {
      const t1 = performance.now();
      const { rows } = await db.query<RouteSessionRow>(
        `SELECT session_id, query_text, hub_note_id, candidate_branches, status,
                (expires_at <= clock_timestamp()) AS is_expired
           FROM route_sessions
          WHERE session_id = $1
            FOR UPDATE`,
        [params.routeSessionId],
      );
      const session = rows[0];
      if (!session) return { ok: false, error: "route_session_not_found" };
      if (session.status === "expired" || (session.status === "pending" && session.is_expired)) {
        if (session.status === "pending") {
          await db.query("UPDATE route_sessions SET status = 'expired' WHERE session_id = $1", [
            session.session_id,
          ]);
        }
        return { ok: false, error: "route_session_expired" };
      }
      if (session.status === "resolved") {
        return { ok: false, error: "route_session_already_resolved" };
      }
      const branches = Array.isArray(session.candidate_branches) ? session.candidate_branches : [];
      const selected = branches.find((b) => b.branch_id === params.selectedBranchId);
      if (!selected) return { ok: false, error: "invalid_branch_id" };

      await db.query(
        `UPDATE route_sessions
            SET status = 'resolved', resolved_branch_id = $2, resolved_at = clock_timestamp()
          WHERE session_id = $1`,
        [session.session_id, selected.branch_id],
      );

      const maxHops = clampInt(params.maxHops, MAX_HOPS);
      const maxForks = clampInt(params.maxForks, MAX_FORKS);
      const branchWeight = selected.score * HOP_ATTENUATION;

      // Focused walk: hub at depth 0, selected branch at depth 1, and only
      // descendants of the selected branch up to maxHops (no unselected siblings).
      const { rows: walkRows } = await db.query<TraversalRow>(
        `WITH RECURSIVE walk AS (
           SELECT n.id AS note_id, ARRAY[n.id] AS path, 0 AS depth, 1.0::float8 AS weight,
                  NULL::text AS relation_type, NULL::uuid AS edge_id
             FROM atomic_notes n
            WHERE n.id = $1::uuid AND n.status = 'active'
           UNION ALL
           SELECT t.id AS note_id, ARRAY[$1::uuid, t.id] AS path, 1 AS depth,
                  $3::float8 AS weight, $4::text AS relation_type, $5::uuid AS edge_id
             FROM atomic_notes t
            WHERE t.id = $2::uuid AND t.status = 'active' AND $3::float8 >= $8
           UNION ALL
           SELECT b.note_id, b.path, b.depth, b.weight, b.relation_type, b.edge_id
             FROM (
               SELECT t.id AS note_id, w.path || t.id AS path, w.depth + 1 AS depth,
                      w.weight * e.hebbian_weight::float8 * $7 AS weight,
                      e.relation_type, e.id AS edge_id,
                      row_number() OVER (
                        PARTITION BY w.note_id
                        ORDER BY w.weight * e.hebbian_weight::float8 DESC, e.id
                      ) AS fork
                 FROM walk w
                 JOIN memory_edges e ON e.source_note_id = w.note_id
                 JOIN atomic_notes t ON t.id = e.target_note_id
                WHERE w.depth >= 1
                  AND w.depth < $6
                  AND t.status = 'active'
                  AND t.id <> ALL (w.path)
                  AND e.relation_type <> 'superseded_by'
                  AND w.weight * e.hebbian_weight::float8 * $7 >= $8
             ) b
            WHERE b.fork <= $9
         )
         SELECT note_id, depth, weight, relation_type, edge_id, path FROM (
           SELECT DISTINCT ON (note_id) *
             FROM walk
            ORDER BY note_id, weight DESC, depth
         ) best
         ORDER BY weight DESC, depth, note_id
         LIMIT 500`,
        [
          session.hub_note_id,
          selected.branch_id,
          branchWeight,
          selected.relation_type,
          selected.edge_id,
          maxHops,
          HOP_ATTENUATION,
          TRAVERSAL_WEIGHT_FLOOR,
          maxForks,
        ],
      );
      const walked = walkRows.map((r) => ({
        ...r,
        depth: Number(r.depth),
        weight: Number(r.weight),
      }));
      const ids = walked.map((w) => w.note_id);
      const { rows: noteRows } = await db.query<NoteRow>(
        `SELECT ${NOTE_COLUMNS}
           FROM atomic_notes WHERE id = ANY($1::uuid[])`,
        [ids],
      );
      const rules = await loadGateRules(db, ids);
      const contradictionPairs = await subgraphContradictionPairs(db, ids);
      const subgraphContradictions = contradictionPairs.length;
      const execMs = performance.now() - t1;
      const hubAnchor: Anchor = {
        id: session.hub_note_id,
        rrf_score: 1,
        vector_similarity: null,
        lexical_score: null,
        semantic_rank: null,
        lexical_rank: null,
      };
      const notes = hydrateNotes(walked, noteRows, new Map([[session.hub_note_id, 1]]), 1);
      return {
        ok: true,
        data: {
          queryText: session.query_text,
          hubNoteId: session.hub_note_id,
          anchors: [hubAnchor],
          rules,
          notes,
          trace: {
            anchors_identified: 1,
            traversed_nodes: Math.max(0, notes.length - 1),
            execution_ms: Math.round(execMs * 10) / 10,
            embed_ms: 0,
            semantic: "ok",
          },
          ...(subgraphContradictions > 0
            ? {
                subgraph_contradictions: subgraphContradictions,
                contradiction_pairs: contradictionPairs.slice(0, 20),
              }
            : {}),
        },
      };
    },
  );
  if (!outcome.ok) throw new RouteSessionError(outcome.error);
  return outcome.data;
}

/** Worker sweep: marks overdue pending route sessions expired and prunes old terminal rows. */
export async function expireRouteSessions(
  deps: { tx: TxRunner },
  retainHours = 24,
): Promise<{ expired: number; deleted: number }> {
  return deps.tx({ tenant: null, actor: "worker" }, async (db) => {
    const { rows } = await db.query<{ expired_count: number; deleted_count: number }>(
      "SELECT expired_count, deleted_count FROM zg_expire_route_sessions($1)",
      [retainHours],
    );
    const r = rows[0];
    return { expired: Number(r?.expired_count ?? 0), deleted: Number(r?.deleted_count ?? 0) };
  });
}

// ---------------------------------------------------------------------------
// ADR-0006 (LFC-1): on-demand note hydration under RLS + Tier 0 masking
// ---------------------------------------------------------------------------

export interface HydrateNotesParams {
  noteIds: readonly string[];
  tokenBudget?: number;
}

export interface HydrateNotesResult {
  notes: PackedHydratedNote[];
  missing_note_ids: string[];
  omitted_note_ids: string[];
  estimated_tokens: number;
  tokens_saved_vs_full: number;
  violations: Violation[];
  blocked: boolean;
}

function mergeViolations(target: Map<string, Violation>, incoming: readonly Violation[]): void {
  for (const v of incoming) {
    const key = `${v.rule}:${v.action}`;
    const existing = target.get(key);
    if (existing) {
      existing.count += v.count;
    } else {
      target.set(key, { ...v });
    }
  }
}

/**
 * Fetches full `content` only for caller-selected active notes inside a single
 * caller-scoped RLS transaction, applies Tier 0 secret/PII masking and harm
 * blocks, and packs the masked notes within `tokenBudget` (ADR-0006 D1).
 */
export async function hydrateNotesByIds(
  tx: TxRunner,
  ctx: TxContext,
  params: HydrateNotesParams,
): Promise<HydrateNotesResult> {
  const uniqueIds = [...new Set(params.noteIds.map((id) => id.toLowerCase()))];
  const tokenBudget = clampInt(params.tokenBudget, TOKEN_BUDGET);
  if (uniqueIds.length === 0) {
    return {
      notes: [],
      missing_note_ids: [],
      omitted_note_ids: [],
      estimated_tokens: 0,
      tokens_saved_vs_full: 0,
      violations: [],
      blocked: false,
    };
  }
  return tx(ctx, async (db) => {
    const { rows } = await db.query<NoteRow>(
      `SELECT id, tenant_id, content, summary, ring, effective_tier, external_ref_id, source_uri
         FROM atomic_notes
        WHERE id = ANY($1::uuid[])
          AND status = 'active'`,
      [uniqueIds],
    );
    const byId = new Map(rows.map((r) => [r.id.toLowerCase(), r]));
    const visibleIds = uniqueIds.filter((id) => byId.has(id));
    const missing = uniqueIds.filter((id) => !byId.has(id));
    const rules = visibleIds.length > 0 ? await loadGateRules(db, visibleIds) : [];

    const violationMap = new Map<string, Violation>();
    let anyBlocked = false;
    const masked: HydratableNote[] = [];

    for (const id of visibleIds) {
      const row = byId.get(id) as NoteRow;
      const contentRes = maskTier0Text(row.content, rules);
      mergeViolations(violationMap, contentRes.violations);
      if (contentRes.blocked) anyBlocked = true;

      let maskedSummary: string | null = row.summary;
      if (row.summary !== null) {
        const sumRes = maskTier0Text(row.summary, rules);
        mergeViolations(violationMap, sumRes.violations);
        if (sumRes.blocked) anyBlocked = true;
        maskedSummary = sumRes.text;
      }

      masked.push({
        note_id: row.id,
        content: contentRes.text,
        summary: maskedSummary,
        ring: row.ring,
        effective_tier: row.effective_tier as CriticalityTier,
        external_ref_id: row.external_ref_id,
        source_uri: row.source_uri,
        blocked: contentRes.blocked,
      });
    }

    const packed = packHydratedNotes(masked, tokenBudget);
    return {
      notes: packed.notes,
      missing_note_ids: missing,
      omitted_note_ids: packed.omitted_note_ids,
      estimated_tokens: packed.estimated_tokens,
      tokens_saved_vs_full: packed.tokens_saved_vs_full,
      violations: [...violationMap.values()],
      blocked: anyBlocked,
    };
  });
}

export interface NeighborhoodNode {
  id: string;
  summary: string | null;
  preview: string;
  tier: number;
  ring: MemoryRing;
  status: string;
  decay_rate: number;
  /** Undirected hops from the root. */
  depth: number;
}

export interface NeighborhoodEdge {
  id: string;
  source_id: string;
  target_id: string;
  edge_type: string;
  hebbian_weight: number;
  last_traversed_at: string | null;
}

export interface Neighborhood {
  root_id: string;
  depth: number;
  nodes: NeighborhoodNode[];
  edges: NeighborhoodEdge[];
  /** True when the node or edge cap cut the neighbourhood short. */
  truncated: boolean;
}

export const NEIGHBORHOOD_MAX_DEPTH = 3;
export const NEIGHBORHOOD_MAX_NODES = 200;

/**
 * Doc 04 §1.3: the k-hop neighbourhood of a note, edges in both directions,
 * every status (it is an inspector). RLS limits it to what the caller can
 * read. Returns null when the root is not visible.
 */
export async function neighborhood(
  tx: TxRunner,
  ctx: TxContext,
  rootId: string,
  opts: { depth?: number; maxNodes?: number } = {},
): Promise<Neighborhood | null> {
  const depth = Math.min(NEIGHBORHOOD_MAX_DEPTH, Math.max(1, Math.trunc(opts.depth ?? 1)));
  const maxNodes = Math.min(
    NEIGHBORHOOD_MAX_NODES,
    Math.max(1, opts.maxNodes ?? NEIGHBORHOOD_MAX_NODES),
  );
  return tx(ctx, async (db) => {
    const root = await db.query("SELECT 1 FROM atomic_notes WHERE id = $1", [rootId]);
    if (root.rowCount === 0) return null;
    const seen = new Map<string, number>([[rootId, 0]]);
    let frontier = [rootId];
    let truncated = false;
    for (let d = 1; d <= depth && frontier.length && !truncated; d++) {
      const { rows } = await db.query<{ nb: string }>(
        `SELECT nb FROM (
           SELECT target_note_id AS nb, hebbian_weight FROM memory_edges WHERE source_note_id = ANY($1::uuid[])
           UNION ALL
           SELECT source_note_id, hebbian_weight FROM memory_edges WHERE target_note_id = ANY($1::uuid[])
         ) x
         GROUP BY nb ORDER BY max(hebbian_weight) DESC, nb`,
        [frontier],
      );
      const next: string[] = [];
      for (const { nb } of rows) {
        if (seen.has(nb)) continue;
        if (seen.size >= maxNodes) {
          truncated = true;
          break;
        }
        seen.set(nb, d);
        next.push(nb);
      }
      frontier = next;
    }
    const ids = [...seen.keys()];
    const nodes = await db.query<NeighborhoodNode>(
      `SELECT n.id, n.summary, left(n.content, 200) AS preview, n.effective_tier AS tier,
              n.ring, n.status, r.decay_rate::float8 AS decay_rate
       FROM atomic_notes n JOIN tag_rulesets r ON r.criticality_tier = n.effective_tier
       WHERE n.id = ANY($1::uuid[])`,
      [ids],
    );
    const edges = await db.query<NeighborhoodEdge>(
      `SELECT id, source_note_id AS source_id, target_note_id AS target_id,
              relation_type AS edge_type, hebbian_weight::float8 AS hebbian_weight,
              last_touched_at AS last_traversed_at
       FROM memory_edges
       WHERE source_note_id = ANY($1::uuid[]) AND target_note_id = ANY($1::uuid[])
       ORDER BY hebbian_weight DESC, id`,
      [ids],
    );
    return {
      root_id: rootId,
      depth,
      nodes: nodes.rows
        .map((n) => ({ ...n, depth: seen.get(n.id) ?? 0 }))
        .sort((a, b) => a.depth - b.depth || (a.id < b.id ? -1 : 1)),
      edges: edges.rows.map((e) => ({
        ...e,
        last_traversed_at:
          e.last_traversed_at === null ? null : new Date(e.last_traversed_at).toISOString(),
      })),
      truncated,
    };
  });
}
