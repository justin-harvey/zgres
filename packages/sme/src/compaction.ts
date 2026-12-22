/**
 * Layer 6: Offline "Beauty Sleep" Compaction Extensions, Living SOP Wiki,
 * and Deflection Metrics (doc 06 §5 Flow D, §6; ADR-0003 D1, D6, D7).
 */
import type { MemoryRing } from "@zgres/core";
import type { SleepCandidate, Teacher } from "@zgres/llm";
import type { Db, TxContext, TxRunner } from "@zgres/store";
import type { ClickUpAdapter } from "./adapters/clickup.ts";
import { ringToSmeTier, type SmePlatform, type SmeRingTier } from "./contracts.ts";

/**
 * Perimeter-vs-perimeter clustering gate (cosine distance), the default for
 * system_config.sme_cleanup_dedupe_distance. Doc 06 said 0.33; on Qwen3-
 * Embedding-0.6B that merged 12 of the 44 demo notes into notes of another
 * fact (BACKLOG P2 7). Calibrated on the labelled set in
 * bench/data/likeness-pairs.ts (M8.md 6): same-fact pairs sit at 0.009 to
 * 0.199, the nearest same-topic new fact at 0.147 to 0.149; 0.14 merges 27
 * of 36 same-fact pairs and loses no new fact.
 */
export const DEFAULT_DEDUPE_DISTANCE = 0.14;
export const DEFAULT_DRIFT_DISTANCE = 0.45;
/**
 * Gate for comparing a perimeter note with an established (core/connective)
 * note: folding it in, or flagging a conflict. Tighter than the perimeter
 * clustering gate because it acts on settled memory. Calibrated on Qwen3-
 * Embedding-0.6B (UX-27): restatements sit at <= 0.14, the nearest different
 * note of the same company at >= 0.25.
 */
export const DEFAULT_ESTABLISHED_DISTANCE = 0.2;
export const DEFAULT_LOOKBACK_HOURS = 24;
export const DEFAULT_PREVALENCE_THRESHOLD = 3;
export const DEFAULT_DECAY_DAYS = 30;

// ---------------------------------------------------------------------------
// Pure Flow D algorithms (clustering, tag normalization, contradiction, wiki)
// ---------------------------------------------------------------------------

/** Normalizes tag variations (e.g. `#Refund_Policy` -> `refund-policy`). */
export function normalizeTagName(raw: string): string {
  return raw
    .trim()
    .replace(/^#+/, "")
    .toLowerCase()
    .replace(/[\s_]+/g, "-")
    .replace(/[^a-z0-9:-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

/** Parses a pgvector text literal (`[0.1,0.2,...]`) into a numeric array. */
export function parseVectorLiteral(literal: string): number[] {
  const trimmed = literal.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return [];
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return [];
  return inner.split(",").map((s) => Number(s));
}

/** Computes cosine distance `1 - cos(a, b)` in `[0, 2]`. */
export function cosineDistance(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || a.length !== b.length) return 1;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) return 1;
  const sim = dot / (Math.sqrt(na) * Math.sqrt(nb));
  return Math.max(0, Math.min(2, 1 - sim));
}

export interface ClusterableNote {
  id: string;
  title: string;
  content: string;
  ring: MemoryRing;
  effective_tier: number;
  human_verified: boolean;
  mention_count: number;
  touch_count: number;
  explicit_priority: number | null;
  created_at: Date;
  embedding: number[];
  tags: string[];
}

/**
 * Connected-components likeness clustering (`distance <= maxDistance`) over
 * perimeter notes (doc 06 §5 Flow D).
 */
export function clusterByCosineDistance<T extends { id: string; embedding: number[] }>(
  items: readonly T[],
  maxDistance = DEFAULT_DEDUPE_DISTANCE,
): T[][] {
  const n = items.length;
  const visited = new Uint8Array(n);
  const clusters: T[][] = [];

  for (let i = 0; i < n; i++) {
    if (visited[i]) continue;
    visited[i] = 1;
    const queue = [i];
    const group: T[] = [];
    while (queue.length > 0) {
      const cur = queue.shift() as number;
      const curItem = items[cur];
      if (!curItem) continue;
      group.push(curItem);
      for (let j = 0; j < n; j++) {
        if (visited[j]) continue;
        const other = items[j];
        if (!other) continue;
        if (cosineDistance(curItem.embedding, other.embedding) <= maxDistance) {
          visited[j] = 1;
          queue.push(j);
        }
      }
    }
    clusters.push(group);
  }
  return clusters;
}

const NEGATION_RE =
  /\b(not|never|no longer|cannot|can't|don't|do not|prohibited|forbidden|exempt)\b/i;

/**
 * Deterministic negation-asymmetry check used when no cross-family teacher is
 * configured for a tenant/run.
 */
export function detectDeterministicContradiction(a: string, b: string): boolean {
  return NEGATION_RE.test(a) !== NEGATION_RE.test(b);
}

const NUMBER_RE = /\d+(?:[.,]\d+)?/g;

/**
 * True when both notes state numbers and the new note states one the
 * established note does not ("30 day trial" against "14 day trial"). Used only
 * for near-identical pairs, where a different number means a changed fact, not
 * a different topic.
 */
export function detectNumericConflict(note: string, established: string): boolean {
  const a = note.match(NUMBER_RE) ?? [];
  const b = new Set(established.match(NUMBER_RE) ?? []);
  return a.length > 0 && b.size > 0 && a.some((n) => !b.has(n));
}

/**
 * Contradiction check for two perimeter notes in one clean-up cluster, used
 * when no teacher verdict exists: negation asymmetry, or a number swap, where
 * each note states a number the other does not ("30 day trial" against "14
 * day trial"). Neither note is established, so both directions must hold: a
 * restatement that only adds a number (a ticket id, "(chat note 3)") still
 * merges. On the labelled set (M8.md 6) the negation check alone let 16
 * contradictions merge at 0.14, this check 4.
 */
export function detectClusterContradiction(a: string, b: string): boolean {
  return (
    detectDeterministicContradiction(a, b) ||
    (detectNumericConflict(a, b) && detectNumericConflict(b, a))
  );
}

/**
 * Pairs each perimeter note with the nearest established (core/connective)
 * note within `maxDistance`, the candidates for folding a redundant new note
 * into the note it repeats. Clustering alone never sees these pairs: it runs
 * over perimeter notes only, so a new note restating an established one was
 * never merged.
 */
export function pairWithNearestEstablished<T extends { id: string; embedding: number[] }>(
  perimeter: readonly T[],
  established: readonly T[],
  maxDistance = DEFAULT_DEDUPE_DISTANCE,
): { note: T; target: T; distance: number }[] {
  const out: { note: T; target: T; distance: number }[] = [];
  for (const note of perimeter) {
    let best: { target: T; distance: number } | null = null;
    for (const target of established) {
      if (target.id === note.id) continue;
      const distance = cosineDistance(note.embedding, target.embedding);
      if (distance <= maxDistance && (!best || distance < best.distance))
        best = { target, distance };
    }
    if (best) out.push({ note, ...best });
  }
  return out;
}

export interface SopSourceNote {
  id: string;
  title: string;
  content: string;
  ring_tier: SmeRingTier;
  mention_count: number;
  touch_count: number;
  explicit_priority: number | null;
  human_verified: boolean;
}

/** Tags that describe where a note came from, never what it is about. */
const MACHINE_TAG = /^(sme|axiom|anchor|artifact|platform):/;

/**
 * Picks the wiki page a note belongs to. Subject tags win; `folder:` tags are
 * a fallback with the prefix dropped; machine tags (`artifact:doc`,
 * `platform:clickup`, ...) never name a page.
 */
export function pickDomainSlug(tags: readonly string[]): string {
  const subject = tags.find((t) => !MACHINE_TAG.test(t) && !t.startsWith("folder:"));
  const folder = tags.find((t) => t.startsWith("folder:"))?.slice("folder:".length);
  const slug = normalizeTagName(subject ?? folder ?? "").replace(/:/g, "-");
  return slug.replace(/^-+|-+$/g, "") || "general-operations";
}

function titleCaseSlug(slug: string): string {
  return slug
    .split("-")
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

/** Compiles a versionable Living SOP Markdown document with verified citations. */
export function compileSopMarkdown(
  domainSlug: string,
  notes: readonly SopSourceNote[],
): { title: string; markdownBody: string; sourceNoteIds: string[] } {
  const domainName = titleCaseSlug(domainSlug) || "General Operations";
  const title = `${domainName} SOP`;

  const coreNotes = notes.filter((n) => n.ring_tier === "core");
  const activeNotes = notes.filter((n) => n.ring_tier !== "core");

  const lines: string[] = [`# ${title}`, ""];

  if (coreNotes.length > 0) {
    lines.push("## Canonical Rules (Core Memory)", "");
    for (const n of coreNotes) {
      const badge = n.human_verified ? "Locked Founder Rule" : "Core Rule";
      lines.push(`- **${n.title}** (${badge}) [node:\`${n.id}\`]`);
      lines.push(`  ${n.content.trim()}`);
    }
    lines.push("");
  }

  if (activeNotes.length > 0) {
    lines.push("## Operational Guidance (Active Memory)", "");
    for (const n of activeNotes) {
      const prevalence = n.mention_count + n.touch_count;
      const prioritySuffix = n.explicit_priority ? `, P${n.explicit_priority}` : "";
      lines.push(
        `- **${n.title}** (prevalence: ${prevalence}${prioritySuffix}) [node:\`${n.id}\`]`,
      );
      lines.push(`  ${n.content.trim()}`);
    }
    lines.push("");
  }

  lines.push("## Verified Sources", "");
  for (const n of notes) {
    lines.push(`- \`${n.id}\` — ${n.title} (\`${n.ring_tier}\`)`);
  }

  return {
    title,
    markdownBody: lines.join("\n").trim(),
    sourceNoteIds: notes.map((n) => n.id),
  };
}

// ---------------------------------------------------------------------------
// Flow D Compaction Orchestrator
// ---------------------------------------------------------------------------

export interface SmeCompactionDeps {
  tx: TxRunner;
  /** Optional cross-family teacher (ADR-0002 / ADR-0003 D6). */
  teacher?: Teacher;
  /** Optional ClickUp adapter for posting inline SOP drift comments (doc 06 §9.4). */
  clickupAdapter?: ClickUpAdapter;
}

export interface SmeCompactionOptions {
  sleepRunId?: string | null;
  forceFull?: boolean;
  lookbackHours?: number;
  dedupeDistance?: number;
  driftDistance?: number;
  /** Perimeter-vs-established gate; see DEFAULT_ESTABLISHED_DISTANCE. */
  establishedDistance?: number;
  prevalenceThreshold?: number;
  decayDays?: number;
  /** When true and `clickupAdapter` is provided, posts inline proposed-change comments on drifted ClickUp Docs. */
  postDriftComments?: boolean;
}

export interface StaleDocSectionReport {
  doc_note_id: string;
  doc_external_ref_id: string | null;
  doc_title: string;
  ticket_note_id: string;
  ticket_title: string;
  inline_comment_posted: boolean;
}

export interface WorkflowFrictionBottleneck {
  platform: SmePlatform;
  external_ref_id: string;
  friction_type: string;
  occurrences: number;
}

export interface CompactionDiffSummary {
  clusters_processed: number;
  merged_note_ids: string[];
  promoted_note_ids: string[];
  decayed_note_ids: string[];
  contradiction_edges: { source_note_id: string; target_note_id: string }[];
  tags_normalized: number;
  wiki_slugs_updated: string[];
  tier1_promotion_candidates: { note_id: string; title: string; prevalence: number }[];
  stale_doc_sections: StaleDocSectionReport[];
  workflow_friction_bottlenecks: WorkflowFrictionBottleneck[];
}

export interface CompactionRunRecord {
  run_id: string;
  sleep_run_id: string | null;
  started_at: string;
  completed_at: string | null;
  nodes_merged: number;
  conflicts_flagged: number;
  nodes_promoted: number;
  nodes_decayed: number;
  diff_summary: CompactionDiffSummary;
}

function selectClusterSurvivor(cluster: readonly ClusterableNote[]): ClusterableNote {
  const sorted = [...cluster].sort((a, b) => {
    const prioDiff = (b.explicit_priority ?? 0) - (a.explicit_priority ?? 0);
    if (prioDiff !== 0) return prioDiff;
    const prevDiff = b.mention_count + b.touch_count - (a.mention_count + a.touch_count);
    if (prevDiff !== 0) return prevDiff;
    return a.created_at.getTime() - b.created_at.getTime();
  });
  return sorted[0] as ClusterableNote;
}

function deriveTitle(content: string): string {
  const firstLine = content.trim().split(/\r?\n/, 1)[0]?.trim() ?? "Untitled note";
  return firstLine.length > 120 ? `${firstLine.slice(0, 117)}...` : firstLine;
}

/**
 * Runs SME Flow D ("Beauty Sleep" compaction):
 * 1. 24h perimeter likeness clustering (sme_cleanup_dedupe_distance) + deduplication + contradiction edges + tag normalization
 * 2. Densification (perimeter -> active promotion) + 30-day malleable decay (skipping Tier 0/1 & verified)
 * 3. Living SOP Wiki compilation (`wiki_documents`) with version bump & source provenance
 * 4. Audit record in `compaction_runs`
 */
export async function runSmeCompaction(
  deps: SmeCompactionDeps,
  ctx: TxContext,
  opts: SmeCompactionOptions = {},
): Promise<CompactionRunRecord> {
  const lookbackHours = opts.lookbackHours ?? DEFAULT_LOOKBACK_HOURS;
  let dedupeDistance = opts.dedupeDistance ?? DEFAULT_DEDUPE_DISTANCE;
  const establishedDistance = opts.establishedDistance ?? DEFAULT_ESTABLISHED_DISTANCE;
  const driftDistance = opts.driftDistance ?? DEFAULT_DRIFT_DISTANCE;
  const prevalenceThreshold = opts.prevalenceThreshold ?? DEFAULT_PREVALENCE_THRESHOLD;
  const decayDays = opts.decayDays ?? DEFAULT_DECAY_DAYS;
  const startedAt = new Date();

  interface ArtifactDriftNote {
    id: string;
    title: string;
    content: string;
    ring: MemoryRing;
    human_verified: boolean;
    external_ref_id: string | null;
    metadata: Record<string, unknown>;
    created_at: Date;
    embedding: number[];
  }

  // 1. Load 24h perimeter (exterior) candidates, authoritative notes, and ticket/doc artifacts for SOP drift.
  const { perimeterNotes, authoritativeNotes, ticketNotes, docNotes } = await deps.tx(
    ctx,
    async (db) => {
      if (opts.dedupeDistance === undefined) {
        // Tenant override first (D27), then the install value.
        const { rows } = await db.query<{ d: string | number | null }>(
          "SELECT zg_config_num('sme_cleanup_dedupe_distance', $1) AS d",
          [DEFAULT_DEDUPE_DISTANCE],
        );
        const d = Number(rows[0]?.d ?? DEFAULT_DEDUPE_DISTANCE);
        if (Number.isFinite(d) && d >= 0) dedupeDistance = d;
      }
      const { rows: perimRows } = await db.query<{
        id: string;
        title: string | null;
        summary: string | null;
        content: string;
        ring: MemoryRing;
        effective_tier: number;
        human_verified: boolean;
        mention_count: number;
        touch_count: number;
        explicit_priority: number | null;
        created_at: Date;
        embedding_text: string;
        tags: string[];
      }>(
        `SELECT n.id, n.title, n.summary, n.content, n.ring, n.effective_tier,
              n.human_verified, n.mention_count, n.touch_count, n.explicit_priority,
              n.created_at, n.embedding::text AS embedding_text,
              coalesce(array_agg(t.name) FILTER (WHERE t.name IS NOT NULL), '{}') AS tags
         FROM atomic_notes n
         LEFT JOIN note_tags nt ON nt.note_id = n.id
         LEFT JOIN tags t ON t.id = nt.tag_id
        WHERE n.tenant_id = zg_current_tenant()
          AND n.status = 'active'
          AND n.ring = 'exterior'
          AND n.effective_tier = 2
          AND n.human_verified = false
          AND n.embedding IS NOT NULL
          AND ($1::boolean OR n.created_at >= clock_timestamp() - make_interval(hours => $2))
        GROUP BY n.id
        ORDER BY n.created_at ASC, n.id ASC`,
        [opts.forceFull ?? false, lookbackHours],
      );

      const { rows: authRows } = await db.query<{
        id: string;
        title: string | null;
        summary: string | null;
        content: string;
        ring: MemoryRing;
        effective_tier: number;
        human_verified: boolean;
        mention_count: number;
        touch_count: number;
        explicit_priority: number | null;
        created_at: Date;
        embedding_text: string;
      }>(
        `SELECT id, title, summary, content, ring, effective_tier, human_verified,
              mention_count, touch_count, explicit_priority, created_at,
              embedding::text AS embedding_text
         FROM atomic_notes
        WHERE tenant_id = zg_current_tenant()
          AND status = 'active'
          AND ring IN ('core', 'connective')
          AND embedding IS NOT NULL
        ORDER BY created_at ASC`,
      );

      const toClusterable = (
        r: (typeof perimRows)[number] | ((typeof authRows)[number] & { tags?: string[] }),
      ): ClusterableNote => ({
        id: r.id,
        title: r.title ?? r.summary ?? deriveTitle(r.content),
        content: r.content,
        ring: r.ring,
        effective_tier: r.effective_tier,
        human_verified: r.human_verified,
        mention_count: r.mention_count,
        touch_count: r.touch_count,
        explicit_priority: r.explicit_priority,
        created_at: r.created_at,
        embedding: parseVectorLiteral(r.embedding_text),
        tags: "tags" in r && Array.isArray(r.tags) ? r.tags : [],
      });

      const { rows: ticketRows } = await db.query<{
        id: string;
        title: string | null;
        summary: string | null;
        content: string;
        ring: MemoryRing;
        human_verified: boolean;
        external_ref_id: string | null;
        metadata: Record<string, unknown> | null;
        created_at: Date;
        embedding_text: string;
      }>(
        `SELECT id, title, summary, content, ring, human_verified, external_ref_id,
              metadata, created_at, embedding::text AS embedding_text
         FROM atomic_notes
        WHERE tenant_id = zg_current_tenant()
          AND status = 'active'
          AND artifact_type = 'ticket'
          AND embedding IS NOT NULL
          AND ($1::boolean OR created_at >= clock_timestamp() - make_interval(hours => $2))
        ORDER BY created_at ASC`,
        [opts.forceFull ?? false, lookbackHours],
      );

      const { rows: docRows } = await db.query<{
        id: string;
        title: string | null;
        summary: string | null;
        content: string;
        ring: MemoryRing;
        human_verified: boolean;
        external_ref_id: string | null;
        metadata: Record<string, unknown> | null;
        created_at: Date;
        embedding_text: string;
      }>(
        `SELECT id, title, summary, content, ring, human_verified, external_ref_id,
              metadata, created_at, embedding::text AS embedding_text
         FROM atomic_notes
        WHERE tenant_id = zg_current_tenant()
          AND status = 'active'
          AND artifact_type = 'doc'
          AND embedding IS NOT NULL
        ORDER BY created_at ASC`,
      );

      const toArtifactDrift = (r: (typeof ticketRows)[number]): ArtifactDriftNote => ({
        id: r.id,
        title: r.title ?? r.summary ?? deriveTitle(r.content),
        content: r.content,
        ring: r.ring,
        human_verified: r.human_verified,
        external_ref_id: r.external_ref_id,
        metadata: r.metadata ?? {},
        created_at: r.created_at,
        embedding: parseVectorLiteral(r.embedding_text),
      });

      return {
        perimeterNotes: perimRows.map(toClusterable),
        authoritativeNotes: authRows.map((r) => toClusterable({ ...r, tags: [] })),
        ticketNotes: ticketRows.map(toArtifactDrift),
        docNotes: docRows.map(toArtifactDrift),
      };
    },
  );

  // 2. Cluster perimeter notes by cosine distance <= dedupeDistance.
  const clusters = clusterByCosineDistance(perimeterNotes, dedupeDistance);
  const multiClusters = clusters.filter((c) => c.length >= 2);

  // Plan merges & contradictions (optionally consulting cross-family Teacher outside tx).
  const mergePlans: { survivor: ClusterableNote; losers: ClusterableNote[] }[] = [];
  const contradictionPairs: { sourceId: string; targetId: string }[] = [];
  const seenContradictionKeys = new Set<string>();

  const addContradiction = (aId: string, bId: string) => {
    const key = aId < bId ? `${aId}:${bId}` : `${bId}:${aId}`;
    if (seenContradictionKeys.has(key)) return;
    seenContradictionKeys.add(key);
    contradictionPairs.push({ sourceId: aId, targetId: bId });
  };

  for (const cluster of multiClusters) {
    const survivor = selectClusterSurvivor(cluster);
    const others = cluster.filter((n) => n.id !== survivor.id);
    const losers: ClusterableNote[] = [];

    if (deps.teacher) {
      const toTeacherNote = (n: ClusterableNote) => ({
        id: n.id,
        text: n.content,
        created_at: n.created_at.toISOString(),
        confidence: 0.7,
        human_verified: n.human_verified,
        ring: n.ring,
        tags: n.tags,
      });
      const dedupeCandidates: SleepCandidate[] = others.map((other, idx) => ({
        candidate_id: idx + 1,
        job: "dedupe",
        source: "knn",
        similarity: Math.max(0, 1 - cosineDistance(survivor.embedding, other.embedding)),
        note_a: toTeacherNote(survivor),
        note_b: toTeacherNote(other),
      }));
      const contradictionCandidates: SleepCandidate[] = dedupeCandidates.map((c) => ({
        ...c,
        job: "contradictions",
      }));

      const [dedupeVerdicts, contradictionVerdicts] = await Promise.all([
        deps.teacher.judge("dedupe", dedupeCandidates),
        deps.teacher.judge("contradictions", contradictionCandidates),
      ]);
      const dedupeByCand = new Map(dedupeVerdicts.map((v) => [v.candidate_id, v]));
      const contraByCand = new Map(contradictionVerdicts.map((v) => [v.candidate_id, v]));

      for (let i = 0; i < others.length; i++) {
        const other = others[i] as ClusterableNote;
        const dv = dedupeByCand.get(i + 1);
        const cv = contraByCand.get(i + 1);
        const isContradiction =
          (cv && "relation" in cv && cv.relation === "contradiction") ||
          (!cv && detectClusterContradiction(survivor.content, other.content));
        if (isContradiction) {
          addContradiction(survivor.id, other.id);
        } else if (
          (dv && "is_duplicate" in dv && dv.is_duplicate) ||
          (!dv && !detectClusterContradiction(survivor.content, other.content))
        ) {
          losers.push(other);
        }
      }
    } else {
      for (const other of others) {
        if (detectClusterContradiction(survivor.content, other.content)) {
          addContradiction(survivor.id, other.id);
        } else {
          losers.push(other);
        }
      }
    }

    if (losers.length > 0) {
      mergePlans.push({ survivor, losers });
    }
  }

  // Check perimeter survivors against existing active/core notes for contradictions.
  const mergedLoserIds = new Set(mergePlans.flatMap((p) => p.losers.map((l) => l.id)));
  const activePerimeter = perimeterNotes.filter((n) => !mergedLoserIds.has(n.id));
  for (const perim of activePerimeter) {
    for (const auth of authoritativeNotes) {
      const dist = cosineDistance(perim.embedding, auth.embedding);
      if (
        dist <= establishedDistance &&
        (detectDeterministicContradiction(perim.content, auth.content) ||
          detectNumericConflict(perim.content, auth.content))
      ) {
        addContradiction(perim.id, auth.id);
      }
    }
  }

  // Fold perimeter notes that repeat an established note into it. The
  // established note is never edited (its ring, content and tier stay as they
  // are); the perimeter note is superseded with a duplicate_of edge. A note in
  // any contradiction is left alone so the conflict stays visible for review.
  const absorbPlans = new Map<string, { survivor: ClusterableNote; losers: ClusterableNote[] }>();
  {
    const inConflict = new Set(contradictionPairs.flatMap((p) => [p.sourceId, p.targetId]));
    const pairs = pairWithNearestEstablished(
      activePerimeter.filter((n) => !inConflict.has(n.id)),
      authoritativeNotes,
      establishedDistance,
    );
    let verdicts: boolean[] = pairs.map(
      (p) => !detectDeterministicContradiction(p.note.content, p.target.content),
    );
    if (deps.teacher && pairs.length > 0) {
      const toTeacherNote = (n: ClusterableNote) => ({
        id: n.id,
        text: n.content,
        created_at: n.created_at.toISOString(),
        confidence: 0.7,
        human_verified: n.human_verified,
        ring: n.ring,
        tags: n.tags,
      });
      const candidates: SleepCandidate[] = pairs.map((p, idx) => ({
        candidate_id: idx + 1,
        job: "dedupe",
        source: "knn",
        similarity: Math.max(0, 1 - p.distance),
        note_a: toTeacherNote(p.target),
        note_b: toTeacherNote(p.note),
      }));
      const [dedupeVerdicts, contradictionVerdicts] = await Promise.all([
        deps.teacher.judge("dedupe", candidates),
        deps.teacher.judge(
          "contradictions",
          candidates.map((c) => ({ ...c, job: "contradictions" })),
        ),
      ]);
      const dedupeByCand = new Map(dedupeVerdicts.map((v) => [v.candidate_id, v]));
      const contraByCand = new Map(contradictionVerdicts.map((v) => [v.candidate_id, v]));
      verdicts = pairs.map((p, i) => {
        const dv = dedupeByCand.get(i + 1);
        const cv = contraByCand.get(i + 1);
        if (cv && "relation" in cv && cv.relation === "contradiction") {
          addContradiction(p.note.id, p.target.id);
          return false;
        }
        return dv && "is_duplicate" in dv ? dv.is_duplicate : (verdicts[i] ?? false);
      });
    }
    pairs.forEach((p, i) => {
      if (!verdicts[i]) return;
      const plan = absorbPlans.get(p.target.id) ?? { survivor: p.target, losers: [] };
      plan.losers.push(p.note);
      // A cluster survivor folded away takes its own losers along.
      const own = mergePlans.findIndex((m) => m.survivor.id === p.note.id);
      if (own >= 0) {
        plan.losers.push(...(mergePlans[own]?.losers ?? []));
        mergePlans.splice(own, 1);
      }
      absorbPlans.set(p.target.id, plan);
    });
    for (const plan of absorbPlans.values()) for (const l of plan.losers) mergedLoserIds.add(l.id);
  }

  // 2b. Overnight SOP Drift Detection (doc 06 §9.4): cross-compare ticket rulings
  // against synced doc sections and flag contradictions.
  const staleDocReports: StaleDocSectionReport[] = [];
  const driftCandidatePairs: { ticket: ArtifactDriftNote; doc: ArtifactDriftNote; dist: number }[] =
    [];
  for (const ticket of ticketNotes) {
    if (mergedLoserIds.has(ticket.id)) continue;
    for (const doc of docNotes) {
      if (ticket.id === doc.id) continue;
      const dist = cosineDistance(ticket.embedding, doc.embedding);
      if (dist <= driftDistance) {
        driftCandidatePairs.push({ ticket, doc, dist });
      }
    }
  }

  if (driftCandidatePairs.length > 0) {
    let teacherVerdictsByIdx: Map<number, { relation?: string }> | null = null;
    if (deps.teacher) {
      const driftCandidates: SleepCandidate[] = driftCandidatePairs.map((pair, idx) => ({
        candidate_id: idx + 1,
        job: "contradictions",
        source: "knn",
        similarity: Math.max(0, 1 - pair.dist),
        note_a: {
          id: pair.ticket.id,
          text: pair.ticket.content,
          created_at: pair.ticket.created_at.toISOString(),
          confidence: 0.8,
          human_verified: pair.ticket.human_verified,
          ring: pair.ticket.ring,
          tags: ["artifact:ticket"],
        },
        note_b: {
          id: pair.doc.id,
          text: pair.doc.content,
          created_at: pair.doc.created_at.toISOString(),
          confidence: 0.8,
          human_verified: pair.doc.human_verified,
          ring: pair.doc.ring,
          tags: ["artifact:doc"],
        },
      }));
      const verdicts = await deps.teacher.judge("contradictions", driftCandidates);
      teacherVerdictsByIdx = new Map(
        verdicts.map((v) => [v.candidate_id, "relation" in v ? { relation: v.relation } : {}]),
      );
    }

    for (let i = 0; i < driftCandidatePairs.length; i++) {
      const pair = driftCandidatePairs[i];
      if (!pair) continue;
      const tv = teacherVerdictsByIdx?.get(i + 1);
      const isDrift =
        tv?.relation === "contradiction" ||
        (!tv?.relation && detectDeterministicContradiction(pair.ticket.content, pair.doc.content));
      if (!isDrift) continue;

      addContradiction(pair.ticket.id, pair.doc.id);

      let inlineCommentPosted = false;
      if (deps.clickupAdapter && opts.postDriftComments) {
        const docId =
          typeof pair.doc.metadata.clickup_doc_id === "string"
            ? pair.doc.metadata.clickup_doc_id
            : null;
        const pageId =
          typeof pair.doc.metadata.clickup_page_id === "string"
            ? pair.doc.metadata.clickup_page_id
            : null;
        if (docId && pageId) {
          try {
            await deps.clickupAdapter.postDocInlineComment(
              docId,
              pageId,
              `Proposed SOP update (detected by Zettel-Gres Beauty Sleep): Section "${pair.doc.title}" may be superseded by ticket ruling "${pair.ticket.title}":\n> ${pair.ticket.content}`,
            );
            inlineCommentPosted = true;
          } catch {
            // Best-effort inline comment; drift edge & diff_summary still persist.
          }
        }
      }

      staleDocReports.push({
        doc_note_id: pair.doc.id,
        doc_external_ref_id: pair.doc.external_ref_id,
        doc_title: pair.doc.title,
        ticket_note_id: pair.ticket.id,
        ticket_title: pair.ticket.title,
        inline_comment_posted: inlineCommentPosted,
      });
    }
  }

  // 3. Apply merges, contradictions, tag normalization, densification, decay, wiki & audit in one tx.
  return deps.tx(ctx, async (db) => {
    const mergedNoteIds: string[] = [];
    const promotedNoteIds = new Set<string>();
    const decayedNoteIds: string[] = [];
    const contradictionEdges: { source_note_id: string; target_note_id: string }[] = [];
    let tagsNormalized = 0;

    // 3a. Apply cluster deduplication merges
    for (const plan of mergePlans) {
      const extraMentions = plan.losers.reduce((sum, l) => sum + Math.max(1, l.mention_count), 0);
      await db.query(
        `UPDATE atomic_notes
            SET mention_count = mention_count + $2,
                ring = 'connective',
                last_consolidated_at = clock_timestamp()
          WHERE id = $1 AND status = 'active' AND effective_tier = 2`,
        [plan.survivor.id, extraMentions],
      );
      promotedNoteIds.add(plan.survivor.id);

      for (const loser of plan.losers) {
        // Carry over any tags from loser to survivor before superseding.
        await db.query(
          `INSERT INTO note_tags (note_id, tag_id)
           SELECT $1::uuid, nt.tag_id
             FROM note_tags nt
            WHERE nt.note_id = $2::uuid
           ON CONFLICT DO NOTHING`,
          [plan.survivor.id, loser.id],
        );

        await db.query(
          `UPDATE atomic_notes
              SET status = 'superseded',
                  last_consolidated_at = clock_timestamp()
            WHERE id = $1 AND status = 'active' AND effective_tier = 2 AND human_verified = false`,
          [loser.id],
        );
        await db.query(
          `INSERT INTO memory_edges (source_note_id, target_note_id, relation_type, hebbian_weight)
           VALUES ($1::uuid, $2::uuid, 'duplicate_of', 0.85)
           ON CONFLICT DO NOTHING`,
          [loser.id, plan.survivor.id],
        );
        mergedNoteIds.push(loser.id);
      }
    }

    // 3a'. Fold redundant perimeter notes into the established note they repeat.
    // The established note is not updated; tags carry over only onto a plain
    // Tier 2 connective note (never onto core, locked or Tier 0/1 notes).
    for (const plan of absorbPlans.values()) {
      const s = plan.survivor;
      const carryTags = s.ring !== "core" && !s.human_verified && s.effective_tier === 2;
      let folded = 0;
      for (const loser of plan.losers) {
        if (carryTags)
          await db.query(
            `INSERT INTO note_tags (note_id, tag_id)
             SELECT $1::uuid, nt.tag_id FROM note_tags nt WHERE nt.note_id = $2::uuid
             ON CONFLICT DO NOTHING`,
            [s.id, loser.id],
          );
        const { rowCount } = await db.query(
          `UPDATE atomic_notes
              SET status = 'superseded',
                  last_consolidated_at = clock_timestamp()
            WHERE id = $1 AND status = 'active' AND effective_tier = 2 AND human_verified = false`,
          [loser.id],
        );
        if (!rowCount) continue;
        await db.query(
          `INSERT INTO memory_edges (source_note_id, target_note_id, relation_type, hebbian_weight)
           VALUES ($1::uuid, $2::uuid, 'duplicate_of', 0.85)
           ON CONFLICT DO NOTHING`,
          [loser.id, s.id],
        );
        mergedNoteIds.push(loser.id);
        folded += Math.max(1, loser.mention_count);
      }
      // ADR-0003 D7: a restated subject is prevalence. Counted only on plain
      // Tier 2 notes; ring and content never change here.
      if (folded > 0)
        await db.query(
          `UPDATE atomic_notes
              SET mention_count = mention_count + $2
            WHERE id = $1 AND status = 'active' AND effective_tier = 2 AND human_verified = false`,
          [s.id, folded],
        );
    }

    // 3b. Create automatic `contradicts` edges
    for (const pair of contradictionPairs) {
      const { rowCount } = await db.query(
        `INSERT INTO memory_edges (source_note_id, target_note_id, relation_type, hebbian_weight)
         VALUES ($1::uuid, $2::uuid, 'contradicts', 0.90)
         ON CONFLICT DO NOTHING`,
        [pair.sourceId, pair.targetId],
      );
      if ((rowCount ?? 0) > 0) {
        contradictionEdges.push({ source_note_id: pair.sourceId, target_note_id: pair.targetId });
      }
    }

    // 3c. Tag normalization (Tier 2 tenant tags only; never touch Tier 0/1)
    const { rows: rawTags } = await db.query<{ id: string; name: string }>(
      `SELECT id, name
         FROM tags
        WHERE tenant_id = zg_current_tenant()
          AND criticality_tier = 2`,
    );
    for (const tag of rawTags) {
      const canonical = normalizeTagName(tag.name);
      if (!canonical || canonical === tag.name) continue;
      const { rows: targetRows } = await db.query<{ id: string }>(
        `INSERT INTO tags (name, criticality_tier)
         VALUES ($1, 2)
         ON CONFLICT (tenant_id, name) DO UPDATE SET name = EXCLUDED.name
         RETURNING id`,
        [canonical],
      );
      const targetId = targetRows[0]?.id;
      if (!targetId || targetId === tag.id) continue;
      await db.query(
        `INSERT INTO note_tags (note_id, tag_id)
         SELECT note_id, $1::uuid FROM note_tags WHERE tag_id = $2::uuid
         ON CONFLICT DO NOTHING`,
        [targetId, tag.id],
      );
      await db.query("DELETE FROM note_tags WHERE tag_id = $1::uuid", [tag.id]);
      tagsNormalized++;
    }

    // 3d. Densification: promote recurring perimeter notes or high explicit_priority -> connective (active)
    const { rows: promotedRows } = await db.query<{ id: string }>(
      `UPDATE atomic_notes
          SET ring = 'connective',
              last_consolidated_at = clock_timestamp()
        WHERE tenant_id = zg_current_tenant()
          AND status = 'active'
          AND ring = 'exterior'
          AND effective_tier = 2
          AND ((mention_count + touch_count) >= $1 OR coalesce(explicit_priority, 0) >= 3)
        RETURNING id`,
      [prevalenceThreshold],
    );
    for (const r of promotedRows) promotedNoteIds.add(r.id);

    // 3e. Lifecycle decay: quarantine 30-day unaccessed malleable Tier 2 notes; strictly skip Tier 0/1 & verified
    const { rows: decayedRows } = await db.query<{ id: string }>(
      `UPDATE atomic_notes
          SET status = 'quarantined',
              decayed_at = clock_timestamp(),
              last_consolidated_at = clock_timestamp()
        WHERE tenant_id = zg_current_tenant()
          AND status = 'active'
          AND effective_tier = 2
          AND human_verified = false
          AND coalesce(last_touched_at, created_at) <= clock_timestamp() - make_interval(days => $1)
        RETURNING id`,
      [decayDays],
    );
    for (const r of decayedRows) decayedNoteIds.push(r.id);

    // 3f. Surface high-prevalence Tier 2 nodes as Tier 1 promotion candidates (never auto-escalate)
    const { rows: candidateRows } = await db.query<{
      id: string;
      title: string | null;
      summary: string | null;
      content: string;
      prevalence: number;
    }>(
      `SELECT id, title, summary, content, (mention_count + touch_count)::int AS prevalence
         FROM atomic_notes
        WHERE tenant_id = zg_current_tenant()
          AND status = 'active'
          AND effective_tier = 2
          AND human_verified = false
          AND ((mention_count + touch_count) >= 5 OR explicit_priority = 4)
        ORDER BY prevalence DESC, created_at ASC
        LIMIT 25`,
    );
    const tier1Candidates = candidateRows.map((c) => ({
      note_id: c.id,
      title: c.title ?? c.summary ?? deriveTitle(c.content),
      prevalence: c.prevalence,
    }));

    // 3g. Living SOP Wiki compilation (group active & core notes by primary domain tag)
    const { rows: sopRows } = await db.query<{
      id: string;
      title: string | null;
      summary: string | null;
      content: string;
      ring: MemoryRing;
      mention_count: number;
      touch_count: number;
      explicit_priority: number | null;
      human_verified: boolean;
      tags: string[];
    }>(
      `SELECT n.id, n.title, n.summary, n.content, n.ring, n.mention_count,
              n.touch_count, n.explicit_priority, n.human_verified,
              coalesce(array_agg(t.name ORDER BY t.name) FILTER (WHERE t.name IS NOT NULL), '{}') AS tags
         FROM atomic_notes n
         LEFT JOIN note_tags nt ON nt.note_id = n.id
         LEFT JOIN tags t ON t.id = nt.tag_id
        WHERE n.tenant_id = zg_current_tenant()
          AND n.status = 'active'
          AND n.ring IN ('core', 'connective')
        GROUP BY n.id
        ORDER BY
          CASE n.ring WHEN 'core' THEN 0 ELSE 1 END,
          coalesce(n.explicit_priority, 0) DESC,
          (n.mention_count + n.touch_count) DESC,
          n.created_at ASC`,
    );

    const byDomain = new Map<string, SopSourceNote[]>();
    for (const r of sopRows) {
      const slug = pickDomainSlug(r.tags);
      const list = byDomain.get(slug) ?? [];
      list.push({
        id: r.id,
        title: r.title ?? r.summary ?? deriveTitle(r.content),
        content: r.content,
        ring_tier: ringToSmeTier(r.ring),
        mention_count: r.mention_count,
        touch_count: r.touch_count,
        explicit_priority: r.explicit_priority,
        human_verified: r.human_verified,
      });
      byDomain.set(slug, list);
    }

    const wikiSlugsUpdated: string[] = [];
    for (const [slug, domainNotes] of byDomain.entries()) {
      const compiled = compileSopMarkdown(slug, domainNotes);
      const { rows: existing } = await db.query<{
        markdown_body: string;
        source_note_ids: string[];
      }>(
        "SELECT markdown_body, source_note_ids FROM wiki_documents WHERE tenant_id = zg_current_tenant() AND slug = $1",
        [slug],
      );
      const prev = existing[0];
      const unchanged =
        prev &&
        prev.markdown_body === compiled.markdownBody &&
        JSON.stringify(prev.source_note_ids) === JSON.stringify(compiled.sourceNoteIds);
      if (unchanged) continue;

      await db.query(
        `INSERT INTO wiki_documents (slug, title, markdown_body, source_note_ids, version, updated_at)
         VALUES ($1, $2, $3, $4::uuid[], 1, clock_timestamp())
         ON CONFLICT (tenant_id, slug) DO UPDATE
           SET title = EXCLUDED.title,
               markdown_body = EXCLUDED.markdown_body,
               source_note_ids = EXCLUDED.source_note_ids,
               version = wiki_documents.version + 1,
               updated_at = clock_timestamp()`,
        [slug, compiled.title, compiled.markdownBody, compiled.sourceNoteIds],
      );
      wikiSlugsUpdated.push(slug);
    }

    // 3g2. Surface workflow friction bottlenecks (e.g. Review -> Rework loops, doc 06 §9.1)
    const { rows: frictionRows } = await db.query<{
      platform: SmePlatform;
      external_ref_id: string;
      friction_type: string;
      occurrences: string;
    }>(
      `SELECT platform, external_ref_id, friction_type, count(*)::text AS occurrences
         FROM workflow_friction_events
        WHERE tenant_id = zg_current_tenant()
          AND ($1::boolean OR created_at >= clock_timestamp() - make_interval(hours => $2))
        GROUP BY platform, external_ref_id, friction_type
        ORDER BY count(*) DESC, external_ref_id ASC
        LIMIT 25`,
      [opts.forceFull ?? false, lookbackHours],
    );
    const frictionBottlenecks: WorkflowFrictionBottleneck[] = frictionRows.map((r) => ({
      platform: r.platform,
      external_ref_id: r.external_ref_id,
      friction_type: r.friction_type,
      occurrences: Number(r.occurrences),
    }));

    // 3h. Write audit record to compaction_runs
    const diffSummary: CompactionDiffSummary = {
      clusters_processed: multiClusters.length,
      merged_note_ids: mergedNoteIds,
      promoted_note_ids: [...promotedNoteIds],
      decayed_note_ids: decayedNoteIds,
      contradiction_edges: contradictionEdges,
      tags_normalized: tagsNormalized,
      wiki_slugs_updated: wikiSlugsUpdated,
      tier1_promotion_candidates: tier1Candidates,
      stale_doc_sections: staleDocReports,
      workflow_friction_bottlenecks: frictionBottlenecks,
    };

    const { rows: runRows } = await db.query<{
      id: string;
      sleep_run_id: string | null;
      started_at: Date;
      completed_at: Date;
      nodes_merged: number;
      conflicts_flagged: number;
      nodes_promoted: number;
      nodes_decayed: number;
      diff_summary: CompactionDiffSummary;
    }>(
      `INSERT INTO compaction_runs (
         sleep_run_id, started_at, completed_at,
         nodes_merged, conflicts_flagged, nodes_promoted, nodes_decayed, diff_summary
       ) VALUES ($1::uuid, $2, clock_timestamp(), $3, $4, $5, $6, $7::jsonb)
       RETURNING id, sleep_run_id, started_at, completed_at,
                 nodes_merged, conflicts_flagged, nodes_promoted, nodes_decayed, diff_summary`,
      [
        opts.sleepRunId ?? null,
        startedAt,
        mergedNoteIds.length,
        contradictionEdges.length,
        promotedNoteIds.size,
        decayedNoteIds.length,
        JSON.stringify(diffSummary),
      ],
    );
    const run = runRows[0];
    if (!run) throw new Error("Failed to record compaction_runs row");

    return {
      run_id: run.id,
      sleep_run_id: run.sleep_run_id,
      started_at: run.started_at.toISOString(),
      completed_at: run.completed_at.toISOString(),
      nodes_merged: run.nodes_merged,
      conflicts_flagged: run.conflicts_flagged,
      nodes_promoted: run.nodes_promoted,
      nodes_decayed: run.nodes_decayed,
      diff_summary: run.diff_summary,
    };
  });
}

// ---------------------------------------------------------------------------
// Wiki, Compaction & Deflection Read / Telemetry Helpers (doc 06 §6)
// ---------------------------------------------------------------------------

export interface WikiDocumentSummary {
  id: string;
  slug: string;
  title: string;
  version: number;
  source_node_ids: string[];
  updated_at: string;
}

export interface WikiDocumentDetail {
  id: string;
  slug: string;
  title: string;
  markdown_body: string;
  version: number;
  updated_at: string;
  sources: {
    node_id: string;
    title: string;
    ring_tier: SmeRingTier;
    status: string;
  }[];
}

export async function listWikiDocuments(db: Db): Promise<WikiDocumentSummary[]> {
  const { rows } = await db.query<{
    id: string;
    slug: string;
    title: string;
    version: number;
    source_note_ids: string[];
    updated_at: Date;
  }>(
    `SELECT id, slug, title, version, source_note_ids, updated_at
       FROM wiki_documents
      WHERE tenant_id = zg_current_tenant()
      ORDER BY updated_at DESC, slug ASC`,
  );
  return rows.map((r) => ({
    id: r.id,
    slug: r.slug,
    title: r.title,
    version: r.version,
    source_node_ids: r.source_note_ids,
    updated_at: r.updated_at.toISOString(),
  }));
}

export async function getWikiDocument(db: Db, slug: string): Promise<WikiDocumentDetail | null> {
  const { rows } = await db.query<{
    id: string;
    slug: string;
    title: string;
    markdown_body: string;
    version: number;
    source_note_ids: string[];
    updated_at: Date;
  }>(
    `SELECT id, slug, title, markdown_body, version, source_note_ids, updated_at
       FROM wiki_documents
      WHERE tenant_id = zg_current_tenant() AND slug = $1`,
    [slug],
  );
  const doc = rows[0];
  if (!doc) return null;

  let sources: WikiDocumentDetail["sources"] = [];
  if (doc.source_note_ids.length > 0) {
    const { rows: noteRows } = await db.query<{
      id: string;
      title: string | null;
      summary: string | null;
      content: string;
      ring: MemoryRing;
      status: string;
    }>(
      `SELECT id, title, summary, content, ring, status
         FROM atomic_notes
        WHERE tenant_id = zg_current_tenant()
          AND id = ANY($1::uuid[])`,
      [doc.source_note_ids],
    );
    const byId = new Map(noteRows.map((n) => [n.id, n]));
    sources = doc.source_note_ids
      .map((id) => byId.get(id))
      .filter((n): n is NonNullable<typeof n> => Boolean(n))
      .map((n) => ({
        node_id: n.id,
        title: n.title ?? n.summary ?? deriveTitle(n.content),
        ring_tier: ringToSmeTier(n.ring),
        status: n.status,
      }));
  }

  return {
    id: doc.id,
    slug: doc.slug,
    title: doc.title,
    markdown_body: doc.markdown_body,
    version: doc.version,
    updated_at: doc.updated_at.toISOString(),
    sources,
  };
}

export async function getLatestCompactionRun(db: Db): Promise<CompactionRunRecord | null> {
  const { rows } = await db.query<{
    id: string;
    sleep_run_id: string | null;
    started_at: Date;
    completed_at: Date | null;
    nodes_merged: number;
    conflicts_flagged: number;
    nodes_promoted: number;
    nodes_decayed: number;
    diff_summary: CompactionDiffSummary;
  }>(
    `SELECT id, sleep_run_id, started_at, completed_at,
            nodes_merged, conflicts_flagged, nodes_promoted, nodes_decayed, diff_summary
       FROM compaction_runs
      WHERE tenant_id = zg_current_tenant()
      ORDER BY completed_at DESC NULLS LAST, started_at DESC
      LIMIT 1`,
  );
  const r = rows[0];
  if (!r) return null;
  return {
    run_id: r.id,
    sleep_run_id: r.sleep_run_id,
    started_at: r.started_at.toISOString(),
    completed_at: r.completed_at ? r.completed_at.toISOString() : null,
    nodes_merged: r.nodes_merged,
    conflicts_flagged: r.conflicts_flagged,
    nodes_promoted: r.nodes_promoted,
    nodes_decayed: r.nodes_decayed,
    diff_summary: r.diff_summary,
  };
}

export interface RecordQueryOutcomeInput {
  eventId: string;
  platform: SmePlatform;
  outcome: "answered" | "escalated";
  topSimilarity?: number | null;
  escalationId?: string | null;
}

/** Records a direct_query outcome for deflection KPI metrics. */
export async function recordQueryOutcome(db: Db, input: RecordQueryOutcomeInput): Promise<void> {
  await db.query(
    `INSERT INTO sme_query_events (event_id, platform, outcome, top_similarity, escalation_id)
     VALUES ($1, $2, $3, $4, $5::uuid)`,
    [
      input.eventId,
      input.platform,
      input.outcome,
      input.topSimilarity ?? null,
      input.escalationId ?? null,
    ],
  );
}

export const DEFLECTION_TIMEFRAMES = ["24h", "7d", "30d", "90d", "all"] as const;
export type DeflectionTimeframe = (typeof DEFLECTION_TIMEFRAMES)[number];

export interface DeflectionMetrics {
  timeframe: DeflectionTimeframe;
  deflection_rate: number;
  total_queries: number;
  automated_resolutions: number;
  escalations: number;
  /** CC-6: per-platform split of the same window, busiest first. */
  by_platform?: DeflectionBreakdownRow[];
  /** CC-6: one row per UTC day in the window that had queries, oldest first. */
  daily?: (DeflectionBreakdownRow & { day: string })[];
}

export interface DeflectionBreakdownRow {
  platform?: string;
  total_queries: number;
  automated_resolutions: number;
  escalations: number;
  deflection_rate: number;
}

function breakdownRow(r: { total: string; answered: string; escalated: string }) {
  const total = Number(r.total);
  const answered = Number(r.answered);
  return {
    total_queries: total,
    automated_resolutions: answered,
    escalations: Number(r.escalated),
    deflection_rate: total > 0 ? Math.round((answered / total) * 10_000) / 10_000 : 0,
  };
}

function timeframeToHours(tf: DeflectionTimeframe): number | null {
  if (tf === "24h") return 24;
  if (tf === "7d") return 24 * 7;
  if (tf === "30d") return 24 * 30;
  if (tf === "90d") return 24 * 90;
  return null;
}

/** Computes executive deflection KPI metrics for GET /api/v1/metrics/deflection. */
export async function getDeflectionMetrics(
  db: Db,
  timeframe: DeflectionTimeframe = "7d",
): Promise<DeflectionMetrics> {
  const hours = timeframeToHours(timeframe);
  const { rows } = await db.query<{
    total_queries: string;
    automated_resolutions: string;
    escalations: string;
  }>(
    `SELECT
       count(*)::text AS total_queries,
       count(*) FILTER (WHERE outcome = 'answered')::text AS automated_resolutions,
       count(*) FILTER (WHERE outcome = 'escalated')::text AS escalations
     FROM sme_query_events
    WHERE tenant_id = zg_current_tenant()
      AND ($1::int IS NULL OR created_at >= clock_timestamp() - make_interval(hours => $1))`,
    [hours],
  );

  const row = rows[0];
  const total = Number(row?.total_queries ?? 0);
  const automated = Number(row?.automated_resolutions ?? 0);
  const escalated = Number(row?.escalations ?? 0);
  const rate = total > 0 ? Math.round((automated / total) * 10_000) / 10_000 : 0;

  // CC-6 breakdowns over the same window and filter as the headline counts.
  const grouped = await db.query<{
    platform: string | null;
    day: string | null;
    total: string;
    answered: string;
    escalated: string;
  }>(
    `SELECT platform, to_char(date_trunc('day', created_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS day,
            count(*)::text AS total,
            count(*) FILTER (WHERE outcome = 'answered')::text AS answered,
            count(*) FILTER (WHERE outcome = 'escalated')::text AS escalated
       FROM sme_query_events
      WHERE tenant_id = zg_current_tenant()
        AND ($1::int IS NULL OR created_at >= clock_timestamp() - make_interval(hours => $1))
      GROUP BY GROUPING SETS ((platform), (date_trunc('day', created_at AT TIME ZONE 'UTC')))`,
    [hours],
  );
  const byPlatform = grouped.rows
    .filter((r) => r.platform !== null)
    .map((r) => ({ platform: r.platform as string, ...breakdownRow(r) }))
    .sort((a, b) => b.total_queries - a.total_queries || a.platform.localeCompare(b.platform));
  const daily = grouped.rows
    .filter((r) => r.day !== null && r.platform === null)
    .map((r) => ({ day: r.day as string, ...breakdownRow(r) }))
    .sort((a, b) => a.day.localeCompare(b.day));

  return {
    timeframe,
    deflection_rate: rate,
    total_queries: total,
    automated_resolutions: automated,
    escalations: escalated,
    by_platform: byPlatform,
    daily,
  };
}
