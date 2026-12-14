/**
 * Recall reads (doc 02 Queries A and B, doc 04 §1.2 and §1.3, ADR-0001 D8, D15).
 *
 * The query is embedded before any connection is taken, then one read-only
 * transaction runs the hybrid entry-point search and the weighted walk. The
 * connection is released before synthesis starts, so a slow model never holds
 * a database connection.
 */
import {
  type CriticalityTier,
  type GateRule,
  HOP_ATTENUATION,
  MAX_FORKS,
  MAX_HOPS,
  type MemoryRing,
  RECALL_ANCHORS,
  RECALL_CANDIDATES,
  RECALL_MIN_SIMILARITY,
  type RecallNote,
  RRF_K,
  SYSTEM_TENANT_ID,
  TRAVERSAL_WEIGHT_FLOOR,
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
  const minSimilarity = opts.minSimilarity ?? RECALL_MIN_SIMILARITY;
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
       WHERE sim >= $6`
    : "SELECT NULL::uuid AS id, NULL::float8 AS sim, NULL::bigint AS r WHERE $1::text IS NULL AND $6::float8 IS NULL AND false";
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
    [vector ? toVectorLiteral(vector) : null, query, candidates, anchors, RRF_K, minSimilarity],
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
    ],
  );
  return rows.map((r) => ({ ...r, depth: Number(r.depth), weight: Number(r.weight) }));
}

interface NoteRow {
  id: string;
  tenant_id: string;
  content: string;
  summary: string | null;
  ring: MemoryRing;
  effective_tier: number;
}

export interface RecallTrace {
  anchors_identified: number;
  traversed_nodes: number;
  /** Database time for search plus walk. */
  execution_ms: number;
  embed_ms: number;
  /** "unavailable" when the query could not be embedded and recall ran lexically only. */
  semantic: "ok" | "unavailable";
}

export interface RecallResult {
  anchors: Anchor[];
  /** Output-scope rules active for this recall (ADR-0001 D16). */
  rules: GateRule[];
  /** Anchors first (by RRF), then walked notes by composite weight. */
  notes: RecallNote[];
  trace: RecallTrace;
}

export interface RecallParams {
  query: string;
  maxHops?: number;
  maxForks?: number;
  anchors?: number;
}

/** Embeds the query, then runs Query A and Query B in one read transaction. */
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
    const anchors = await hybridSearch(db, vector, params.query, { anchors: params.anchors });
    const walked = await traverse(
      db,
      anchors.map((a) => a.id),
      { maxHops: params.maxHops, maxForks: params.maxForks },
    );
    const ids = walked.map((w) => w.note_id);
    const { rows } = await db.query<NoteRow>(
      `SELECT id, tenant_id, content, summary, ring, effective_tier FROM atomic_notes WHERE id = ANY($1::uuid[])`,
      [ids],
    );
    const rules = await loadGateRules(db, ids);
    const execMs = performance.now() - t1;
    const byId = new Map(rows.map((r) => [r.id, r]));
    const anchorScore = new Map(anchors.map((a) => [a.id, a.rrf_score]));
    const top = anchors[0]?.rrf_score || 1;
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
        weight: isAnchor ? (anchorScore.get(n.id) ?? 0) / top : w.weight,
        relation_type: w.relation_type,
        edge_id: w.edge_id,
        parent_id: w.path.length > 1 ? (w.path[w.path.length - 2] ?? null) : null,
        system: n.tenant_id === SYSTEM_TENANT_ID,
      });
    }
    // Anchors lead in RRF order; walked notes follow by composite weight.
    notes.sort((a, b) => {
      if ((a.depth === 0) !== (b.depth === 0)) return a.depth === 0 ? -1 : 1;
      return b.weight - a.weight || a.depth - b.depth || (a.id < b.id ? -1 : 1);
    });
    return {
      anchors,
      rules,
      notes,
      trace: {
        anchors_identified: anchors.length,
        traversed_nodes: notes.length - anchors.length,
        execution_ms: Math.round(execMs * 10) / 10,
        embed_ms: Math.round(embedMs * 10) / 10,
        semantic: vector ? "ok" : "unavailable",
      },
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
