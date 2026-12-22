/**
 * Loader and converter for MuSiQue JSONL datasets into Zettel-Gres EvalDataset format.
 *
 * Supports two edge-construction modes so multi-hop traversal can be evaluated
 * honestly without leaking ground-truth decomposition links:
 *   - "entity" (default, non-oracle): links notes via Wikipedia title mentions
 *     and shared rare multi-word proper-noun entities across the corpus.
 *   - "oracle": links supporting paragraphs directly along MuSiQue's
 *     question_decomposition `#k` dependency DAG (upper-bound traversal check).
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename } from "node:path";

export interface EvalDoc {
  key: string;
  content: string;
  ring?: "core" | "connective" | "exterior";
}

export interface EvalEdge {
  from: string;
  to: string;
  relation: "depends_on" | "extends" | "exemplifies";
  weight?: number;
}

export type EvalQueryKind = "direct" | "two_hop" | "three_hop" | "four_hop";

export interface EvalQuery {
  id: string;
  kind: EvalQueryKind;
  question: string;
  required_keys: string[];
}

export interface EvalDataset {
  name: string;
  docs: EvalDoc[];
  edges: EvalEdge[];
  queries: EvalQuery[];
  meta?: Record<string, unknown>;
}

export type MusiqueEdgeMode = "entity" | "oracle";

export interface MusiqueLoadOptions {
  /** Max queries to sample (0 = all). Default 60, balanced across hop counts. */
  limit?: number;
  /** Questions to skip per hop bucket before sampling (held-out sets). Default 0. */
  offset?: number;
  /** Hop counts to include (subset of [2, 3, 4]). Default [2, 3, 4]. */
  hops?: number[];
  /** Edge construction mode. Default "entity" (non-oracle). */
  edges?: MusiqueEdgeMode;
  /** Max document frequency for shared-entity edges. Default 8. */
  maxEntityDf?: number;
  /** Max outgoing edges per note in entity mode. Default 12. */
  maxOutDegree?: number;
}

interface MusiqueParagraph {
  idx: number;
  title: string;
  paragraph_text: string;
  is_supporting?: boolean;
}

interface MusiqueStep {
  id: number | string;
  question: string;
  answer: string;
  paragraph_support_idx: number;
}

interface MusiqueItem {
  id: string;
  question: string;
  paragraphs: MusiqueParagraph[];
  question_decomposition: MusiqueStep[];
  answer?: string;
  answerable?: boolean;
}

const STOP_ENTITIES = new Set([
  "united states",
  "new york",
  "world war",
  "united kingdom",
  "north america",
  "south america",
  "los angeles",
  "san francisco",
  "european union",
  "soviet union",
]);

function cleanWikiTitle(title: string): string {
  return title
    .replace(/\s*\([^)]*\)\s*$/, "")
    .trim()
    .toLowerCase();
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractEntities(title: string, text: string): Set<string> {
  const ents = new Set<string>();
  const cleanTitle = cleanWikiTitle(title);
  if (cleanTitle.length >= 4 && !STOP_ENTITIES.has(cleanTitle)) {
    ents.add(cleanTitle);
  }
  const re =
    /\b[A-Z][a-zA-Z0-9'-]+(?:\s+(?:of|the|and|de|la|del|von|van|in|for)?\s*[A-Z0-9][a-zA-Z0-9'-]*){1,3}\b/g;
  for (const m of text.matchAll(re)) {
    const e = m[0].trim().toLowerCase();
    if (e.length >= 5 && !STOP_ENTITIES.has(e)) {
      ents.add(e);
    }
  }
  return ents;
}

function hopKind(hops: number): EvalQueryKind {
  if (hops <= 1) return "direct";
  if (hops === 2) return "two_hop";
  if (hops === 3) return "three_hop";
  return "four_hop";
}

function selectBalanced(
  items: MusiqueItem[],
  hops: number[],
  limit: number,
  offset = 0,
): MusiqueItem[] {
  const buckets = new Map<number, MusiqueItem[]>();
  for (const h of hops) buckets.set(h, []);
  for (const item of items) {
    if (item.answerable === false) continue;
    const h = item.question_decomposition?.length ?? 0;
    const bucket = buckets.get(h);
    if (bucket) bucket.push(item);
  }
  if (offset > 0) for (const [h, bucket] of buckets) buckets.set(h, bucket.slice(offset));
  if (limit <= 0) {
    return hops.flatMap((h) => buckets.get(h) ?? []);
  }
  const selected: MusiqueItem[] = [];
  const cursors = new Map<number, number>(hops.map((h) => [h, 0]));
  while (selected.length < limit) {
    let progressed = false;
    for (const h of hops) {
      if (selected.length >= limit) break;
      const bucket = buckets.get(h) ?? [];
      const cur = cursors.get(h) ?? 0;
      const item = bucket[cur];
      if (item) {
        selected.push(item);
        cursors.set(h, cur + 1);
        progressed = true;
      }
    }
    if (!progressed) break;
  }
  return selected;
}

export function convertMusiqueItems(
  items: MusiqueItem[],
  opts: MusiqueLoadOptions & { sourceName?: string } = {},
): EvalDataset {
  const hops = opts.hops && opts.hops.length > 0 ? opts.hops : [2, 3, 4];
  const limit = opts.limit ?? 60;
  const edgeMode: MusiqueEdgeMode = opts.edges ?? "entity";
  const maxEntityDf = opts.maxEntityDf ?? 8;
  const maxOutDegree = opts.maxOutDegree ?? 12;

  const selected = selectBalanced(items, hops, limit, Math.max(0, opts.offset ?? 0));

  // 1. Deduplicate paragraphs across selected questions
  const hashToKey = new Map<string, string>();
  const docRecords: Array<{ key: string; title: string; text: string }> = [];
  const docs: EvalDoc[] = [];

  function registerParagraph(p: MusiqueParagraph): string {
    const hash = createHash("sha1")
      .update(p.title)
      .update("\0")
      .update(p.paragraph_text)
      .digest("hex")
      .slice(0, 12);
    const existing = hashToKey.get(hash);
    if (existing) return existing;
    const key = `m_${docRecords.length}`;
    hashToKey.set(hash, key);
    docRecords.push({ key, title: p.title, text: p.paragraph_text });
    docs.push({
      key,
      content: `${p.title}: ${p.paragraph_text}`,
      ring: "connective",
    });
    return key;
  }

  const queries: EvalQuery[] = [];
  const oracleEdgePairs = new Set<string>();
  const oracleEdges: EvalEdge[] = [];

  for (const item of selected) {
    const idxToKey = new Map<number, string>();
    for (const p of item.paragraphs) {
      idxToKey.set(p.idx, registerParagraph(p));
    }

    const reqKeys = new Set<string>();
    for (const step of item.question_decomposition) {
      const k = idxToKey.get(step.paragraph_support_idx);
      if (k) reqKeys.add(k);
    }
    if (reqKeys.size === 0) {
      for (const p of item.paragraphs) {
        if (p.is_supporting) {
          const k = idxToKey.get(p.idx);
          if (k) reqKeys.add(k);
        }
      }
    }
    if (reqKeys.size === 0) continue;

    queries.push({
      id: item.id,
      kind: hopKind(item.question_decomposition.length),
      question: item.question,
      required_keys: [...reqKeys],
    });

    // Record gold decomposition edges (used in oracle mode and for coverage stats)
    const decomp = item.question_decomposition;
    for (const step of decomp) {
      const toKey = idxToKey.get(step.paragraph_support_idx);
      if (!toKey) continue;
      for (const m of step.question.matchAll(/#(\d+)/g)) {
        const refIdx = Number(m[1]) - 1;
        const refStep = decomp[refIdx];
        if (!refStep) continue;
        const fromKey = idxToKey.get(refStep.paragraph_support_idx);
        if (!fromKey || fromKey === toKey) continue;
        const pair = `${fromKey}->${toKey}`;
        if (!oracleEdgePairs.has(pair)) {
          oracleEdgePairs.add(pair);
          oracleEdges.push({ from: fromKey, to: toKey, relation: "depends_on", weight: 0.9 });
        }
      }
    }
  }

  if (edgeMode === "entity" && docRecords.length > 5000) {
    // Title matching is docs x titles regex tests; fine at bench sizes, slow on the full dev set.
    console.error(
      `[musique-loader] ${docRecords.length} paragraphs: entity edge build is quadratic, expect a slow conversion (use --limit)`,
    );
  }

  let edges: EvalEdge[];
  if (edgeMode === "oracle") {
    edges = oracleEdges;
  } else {
    // Non-oracle entity-overlap + title-mention graph
    const edgeMap = new Map<string, EvalEdge>();
    const upsertEdge = (
      from: string,
      to: string,
      relation: EvalEdge["relation"],
      weight: number,
    ) => {
      if (from === to) return;
      const k = `${from}->${to}`;
      const prev = edgeMap.get(k);
      if (!prev || (prev.weight ?? 0) < weight) {
        edgeMap.set(k, { from, to, relation, weight: Number(weight.toFixed(3)) });
      }
    };

    // 1. Title mentions (paragraph A text mentions paragraph B's Wikipedia title)
    const titleMatchers: Array<{ key: string; re: RegExp }> = [];
    for (const d of docRecords) {
      const ct = cleanWikiTitle(d.title);
      if (ct.length >= 5 && !STOP_ENTITIES.has(ct)) {
        titleMatchers.push({ key: d.key, re: new RegExp(`\\b${escapeRegex(ct)}\\b`, "i") });
      }
    }
    for (const d of docRecords) {
      for (const tm of titleMatchers) {
        if (d.key === tm.key) continue;
        if (tm.re.test(d.text)) {
          upsertEdge(d.key, tm.key, "depends_on", 0.85);
          upsertEdge(tm.key, d.key, "extends", 0.78);
        }
      }
    }

    // 2. Shared rare multi-word entities across paragraphs
    const entToDocs = new Map<string, Set<string>>();
    for (const d of docRecords) {
      for (const e of extractEntities(d.title, d.text)) {
        let set = entToDocs.get(e);
        if (!set) {
          set = new Set();
          entToDocs.set(e, set);
        }
        set.add(d.key);
      }
    }
    for (const set of entToDocs.values()) {
      if (set.size < 2 || set.size > maxEntityDf) continue;
      const weight = Math.min(0.84, 0.7 + 0.16 / Math.log2(set.size + 1));
      const arr = [...set];
      for (let i = 0; i < arr.length; i++) {
        const a = arr[i];
        if (!a) continue;
        for (let j = i + 1; j < arr.length; j++) {
          const b = arr[j];
          if (!b) continue;
          upsertEdge(a, b, "extends", weight);
          upsertEdge(b, a, "extends", weight);
        }
      }
    }

    // Cap outgoing degree per node, keeping highest-weight edges first
    const byFrom = new Map<string, EvalEdge[]>();
    for (const e of edgeMap.values()) {
      let list = byFrom.get(e.from);
      if (!list) {
        list = [];
        byFrom.set(e.from, list);
      }
      list.push(e);
    }
    edges = [];
    for (const list of byFrom.values()) {
      list.sort((a, b) => (b.weight ?? 0) - (a.weight ?? 0) || (a.to < b.to ? -1 : 1));
      edges.push(...list.slice(0, maxOutDegree));
    }
  }

  // Compute gold bridge-edge coverage for transparent reporting
  const builtSet = new Set(edges.map((e) => `${e.from}->${e.to}`));
  let goldCovered = 0;
  for (const oe of oracleEdges) {
    if (builtSet.has(`${oe.from}->${oe.to}`)) goldCovered++;
  }

  const base = opts.sourceName ?? "musique";
  return {
    name: `${base}:${edgeMode}:n${queries.length}`,
    docs,
    edges,
    queries,
    meta: {
      source: base,
      edge_mode: edgeMode,
      hops_included: hops,
      unique_docs: docs.length,
      directed_edges: edges.length,
      avg_out_degree: docs.length > 0 ? Number((edges.length / docs.length).toFixed(2)) : 0,
      gold_bridge_edges_total: oracleEdges.length,
      gold_bridge_edges_covered: goldCovered,
      gold_bridge_coverage_pct:
        oracleEdges.length > 0 ? Number(((goldCovered / oracleEdges.length) * 100).toFixed(1)) : 0,
    },
  };
}

export function loadEvalDataset(filePath: string, opts: MusiqueLoadOptions = {}): EvalDataset {
  const raw = readFileSync(filePath, "utf8").trim();
  if (!raw) throw new Error(`Dataset file is empty: ${filePath}`);

  const firstLine = raw.slice(0, raw.indexOf("\n") >= 0 ? raw.indexOf("\n") : raw.length);
  const isJsonl =
    filePath.endsWith(".jsonl") ||
    (raw.startsWith("{") && firstLine.trim().endsWith("}") && firstLine.length < raw.length);

  let parsed: unknown;
  if (raw.startsWith("[")) {
    parsed = JSON.parse(raw);
  } else if (isJsonl) {
    parsed = raw
      .split("\n")
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l));
  } else {
    parsed = JSON.parse(raw);
  }

  // MuSiQue items (JSONL or a JSON array), e.g. musique_ans_v1.0_dev.jsonl
  if (Array.isArray(parsed)) {
    const first = parsed[0] as Record<string, unknown> | undefined;
    if (first && typeof first === "object" && "question_decomposition" in first) {
      return convertMusiqueItems(parsed as MusiqueItem[], {
        ...opts,
        sourceName: basename(filePath),
      });
    }
    throw new Error(`Unrecognized JSONL/array dataset format in ${filePath}`);
  }

  // A ready-made EvalDataset (e.g. one written by --export-dataset)
  const obj = parsed as Record<string, unknown>;
  if (Array.isArray(obj.docs) && Array.isArray(obj.edges) && Array.isArray(obj.queries)) {
    return obj as unknown as EvalDataset;
  }
  throw new Error(`Unrecognized JSON dataset format in ${filePath}`);
}
