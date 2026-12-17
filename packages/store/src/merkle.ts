/**
 * RFC 9162 Merkle checkpoint persistence and verification (ADR-0001 D12, M8).
 */
import { merkleConsistencyProof, merkleRoot, verifyConsistencyProof } from "@zgres/core";
import type { TxContext, TxRunner } from "./tx.ts";

export interface AuditCheckpointRow {
  id: string;
  tree_size: number;
  first_audit_id: string;
  last_audit_id: string;
  root_hash: string;
  prev_checkpoint_hash: string | null;
  checkpoint_hash: string;
  created_by: string;
  created_at: string;
}

interface RawCheckpointRow {
  id: string;
  tree_size: string;
  first_audit_id: string;
  last_audit_id: string;
  root_hash: Buffer;
  prev_checkpoint_hash: Buffer | null;
  checkpoint_hash: Buffer;
  created_by: string;
  created_at: Date | string;
}

function mapCheckpoint(r: RawCheckpointRow): AuditCheckpointRow {
  return {
    id: String(r.id),
    tree_size: Number(r.tree_size),
    first_audit_id: String(r.first_audit_id),
    last_audit_id: String(r.last_audit_id),
    root_hash: r.root_hash.toString("hex"),
    prev_checkpoint_hash: r.prev_checkpoint_hash ? r.prev_checkpoint_hash.toString("hex") : null,
    checkpoint_hash: r.checkpoint_hash.toString("hex"),
    created_by: r.created_by,
    created_at: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
  };
}

/**
 * Creates a Merkle checkpoint covering every row in governance_audit_log.
 * Idempotent when no new audit rows have been appended since the latest checkpoint.
 */
export async function createAuditCheckpoint(
  tx: TxRunner,
  ctx: Pick<TxContext, "actor" | "role" | "adminOverride">,
): Promise<AuditCheckpointRow> {
  return tx(
    { tenant: null, actor: ctx.actor, role: ctx.role, adminOverride: ctx.adminOverride },
    async (db) => {
      const { rows } = await db.query<RawCheckpointRow>(
        "SELECT * FROM zg_create_audit_checkpoint($1)",
        [ctx.actor],
      );
      const row = rows[0];
      if (!row) throw new Error("zg_create_audit_checkpoint returned no row");
      return mapCheckpoint(row);
    },
  );
}

/** Lists recent Merkle checkpoints, newest first. */
export async function listAuditCheckpoints(
  tx: TxRunner,
  ctx: Pick<TxContext, "actor" | "role">,
  limit = 20,
): Promise<AuditCheckpointRow[]> {
  const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
  return tx({ tenant: null, actor: ctx.actor, role: ctx.role }, async (db) => {
    const { rows } = await db.query<RawCheckpointRow>(
      `SELECT id, tree_size, first_audit_id, last_audit_id, root_hash,
              prev_checkpoint_hash, checkpoint_hash, created_by, created_at
       FROM governance_audit_checkpoints
       ORDER BY id DESC
       LIMIT $1`,
      [safeLimit],
    );
    return rows.map(mapCheckpoint);
  });
}

export interface AuditChainVerification {
  ok: boolean;
  chain_ok: boolean;
  broken_audit_id: string | null;
  chain_length: number;
  checkpoints_checked: number;
  broken_checkpoint_id: string | null;
  consistency_ok: boolean;
  latest_checkpoint: AuditCheckpointRow | null;
}

/**
 * Verifies the full governance_audit_log hash chain AND every stored RFC 9162
 * Merkle checkpoint (root recomputation + append-only consistency proofs
 * between consecutive checkpoints).
 */
export async function verifyAuditWithCheckpoints(
  tx: TxRunner,
  ctx: Pick<TxContext, "actor" | "role">,
): Promise<AuditChainVerification> {
  return tx({ tenant: null, actor: ctx.actor, role: ctx.role }, async (db) => {
    const chainRes = await db.query<{ broken: string | null }>(
      "SELECT zg_verify_audit_chain() AS broken",
    );
    const brokenAuditId = chainRes.rows[0]?.broken ? String(chainRes.rows[0].broken) : null;
    const chainOk = brokenAuditId === null;

    const leavesRes = await db.query<{ audit_id: string; row_hash: Buffer }>(
      "SELECT audit_id, row_hash FROM zg_audit_leaf_hashes(NULL)",
    );
    const leaves = leavesRes.rows;
    const leafBuffers = leaves.map((l) => l.row_hash);

    const cpRes = await db.query<RawCheckpointRow>(
      `SELECT id, tree_size, first_audit_id, last_audit_id, root_hash,
              prev_checkpoint_hash, checkpoint_hash, created_by, created_at
       FROM governance_audit_checkpoints
       ORDER BY id ASC`,
    );
    const checkpoints = cpRes.rows;

    let brokenCheckpointId: string | null = null;
    let consistencyOk = true;

    for (let i = 0; i < checkpoints.length; i++) {
      const cp = checkpoints[i]!;
      const size = Number(cp.tree_size);
      if (size > leafBuffers.length) {
        brokenCheckpointId = String(cp.id);
        consistencyOk = false;
        break;
      }
      const slice = leafBuffers.slice(0, size);
      const lastLeaf = leaves[size - 1];
      const computedRoot = merkleRoot(slice);
      if (
        !lastLeaf ||
        String(lastLeaf.audit_id) !== String(cp.last_audit_id) ||
        Buffer.compare(computedRoot, cp.root_hash) !== 0
      ) {
        brokenCheckpointId = String(cp.id);
        consistencyOk = false;
        break;
      }
      if (i > 0) {
        const prev = checkpoints[i - 1]!;
        const prevSize = Number(prev.tree_size);
        if (prevSize > size) {
          brokenCheckpointId = String(cp.id);
          consistencyOk = false;
          break;
        }
        const proof = merkleConsistencyProof(slice, prevSize);
        if (!verifyConsistencyProof(prevSize, size, prev.root_hash, cp.root_hash, proof)) {
          brokenCheckpointId = String(cp.id);
          consistencyOk = false;
          break;
        }
      }
    }

    const latest =
      checkpoints.length > 0 ? mapCheckpoint(checkpoints[checkpoints.length - 1]!) : null;
    return {
      ok: chainOk && brokenCheckpointId === null && consistencyOk,
      chain_ok: chainOk,
      broken_audit_id: brokenAuditId,
      chain_length: leaves.length,
      checkpoints_checked: checkpoints.length,
      broken_checkpoint_id: brokenCheckpointId,
      consistency_ok: consistencyOk,
      latest_checkpoint: latest,
    };
  });
}
