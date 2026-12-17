/**
 * CC-4 follow-up: side-by-side conflict cards (ADR-0005 CC-4, migration 0029).
 *
 * An open conflict is a `contradicts` edge between two active notes. The
 * engine never picks a side; an owner or admin resolves the card with one of
 * four actions, and the losing version is superseded, never deleted.
 */
import { type Embedder, toVectorLiteral } from "@zgres/llm";
import { EMBED_INPUT_MAX_CHARS } from "./ingest.ts";
import type { Db, TxContext, TxRunner } from "./tx.ts";

export const CONFLICT_ACTIONS = ["keep_a", "keep_b", "reconcile", "scope_both"] as const;
export type ConflictAction = (typeof CONFLICT_ACTIONS)[number];

export interface ConflictNoteCard {
  id: string;
  title: string;
  summary: string;
  content: string;
  ring: "core" | "connective" | "exterior";
  tier: number;
  human_verified: boolean;
  locked_rule: boolean;
  tags: string[];
  created_at: string;
  source_kind: string;
  source_name: string | null;
  source_section: string | null;
  author: string | null;
}

export interface ConflictCard {
  conflict_id: string;
  flagged_at: string;
  flagged_by: string;
  /** The older version. */
  a: ConflictNoteCard;
  /** The newer version. */
  b: ConflictNoteCard;
}

export interface ResolveConflictInput {
  conflictId: string;
  action: ConflictAction;
  /** reconcile: the reconciled text. scope_both: the scoped version of A. */
  contentA?: string;
  /** scope_both: the scoped version of B. */
  contentB?: string;
  titleA?: string;
  titleB?: string;
  /** Required when the action supersedes a locked (Tier 1) rule. */
  confirmRule?: boolean;
  reason?: string;
}

export interface ResolveConflictResult {
  conflict_id: string;
  action: ConflictAction;
  kept_note_ids: string[];
  published_note_ids: string[];
  superseded_note_ids: string[];
  audit_id: number;
}

export async function listConflicts(db: Db, limit = 50): Promise<ConflictCard[]> {
  const { rows } = await db.query<{ cards: ConflictCard[] }>(
    "SELECT zg_conflict_list($1::int) AS cards",
    [limit],
  );
  return rows[0]?.cards ?? [];
}

export async function resolveConflict(
  deps: { tx: TxRunner; embedder: Embedder },
  ctx: TxContext,
  input: ResolveConflictInput,
): Promise<ResolveConflictResult> {
  const texts: string[] = [];
  if (input.action === "reconcile" || input.action === "scope_both") {
    if (!input.contentA?.trim()) throw invalid(`${input.action} needs content_a`);
    texts.push(input.contentA.trim());
  }
  if (input.action === "scope_both") {
    if (!input.contentB?.trim()) throw invalid("scope_both needs content_b");
    texts.push(input.contentB.trim());
  }

  // Embed outside the write transaction, as decideProposal does.
  const vecs = texts.length
    ? await deps.embedder.embed(texts.map((t) => t.slice(0, EMBED_INPUT_MAX_CHARS)))
    : [];
  if (vecs.length !== texts.length) throw new Error("embedder returned too few vectors");

  return deps.tx(ctx, async (db) => {
    const { rows } = await db.query<{ r: ResolveConflictResult }>(
      `SELECT zg_conflict_resolve(
         p_conflict_id => $1::uuid,
         p_action => $2,
         p_content_a => $3,
         p_embedding_a => $4::vector,
         p_content_b => $5,
         p_embedding_b => $6::vector,
         p_title_a => $7,
         p_title_b => $8,
         p_embedding_model => $9,
         p_confirm_rule => $10,
         p_reason => $11
       ) AS r`,
      [
        input.conflictId,
        input.action,
        texts[0] ?? null,
        vecs[0] ? toVectorLiteral(vecs[0]) : null,
        texts[1] ?? null,
        vecs[1] ? toVectorLiteral(vecs[1]) : null,
        input.titleA ?? null,
        input.titleB ?? null,
        texts.length ? deps.embedder.model : null,
        Boolean(input.confirmRule),
        input.reason ?? null,
      ],
    );
    if (!rows[0]) throw new Error("zg_conflict_resolve returned no row");
    return rows[0].r;
  });
}

function invalid(message: string): Error {
  const err = new Error(`ERR-INVALID-CONTENT: ${message}`) as Error & { code?: string };
  err.code = "22023";
  return err;
}
