/**
 * Governance health, ring distribution, ground-truth floor status, and
 * audit/checkpoint summary for M8 observability and the audit dashboard.
 */
import type { MemoryRing } from "@zgres/core";
import { type AuditCheckpointRow, listAuditCheckpoints } from "./merkle.ts";
import type { TxContext, TxRunner } from "./tx.ts";

export interface RingHealthSummary {
  total_active: number;
  counts: Record<MemoryRing, number>;
  ratios: Record<MemoryRing, number>;
  core_alert: boolean;
  exterior_alert: boolean;
}

export interface FloorClusterRow {
  cluster_key: string;
  cluster_label: string;
  active_notes: number;
  verified_notes: number;
  verified_ratio: number;
  paused: boolean;
  waived_until: string | null;
}

export interface GovernanceHealthReport {
  tenant_id: string;
  rings: RingHealthSummary;
  ground_truth: {
    overall_verified_notes: number;
    overall_verified_ratio: number;
    paused_clusters: number;
    clusters: FloorClusterRow[];
  };
  sleep: {
    sleep_lag_minutes: number;
    last_completed_at: string | null;
  };
  audit: {
    open_escalations: number;
    latest_checkpoint: AuditCheckpointRow | null;
  };
  recent_ring_events: Array<{
    id: string;
    event_type: string;
    severity: string;
    payload: Record<string, unknown>;
    created_at: string;
  }>;
}

/**
 * Computes a read-only governance, ring, floor, sleep-lag, and Merkle
 * checkpoint health snapshot for a single tenant under RLS.
 */
export async function getGovernanceHealth(
  tx: TxRunner,
  ctx: TxContext,
): Promise<GovernanceHealthReport> {
  if (!ctx.tenant) throw new Error("getGovernanceHealth requires a tenant context");
  const tenantId = ctx.tenant;

  const tenantSnapshot = await tx(ctx, async (db) => {
    const ringRes = await db.query<{
      ring: MemoryRing;
      cnt: string;
      verified: string;
    }>(
      `SELECT ring,
              count(*)::text AS cnt,
              count(*) FILTER (WHERE human_verified)::text AS verified
       FROM atomic_notes
       WHERE status = 'active' AND tenant_id = current_setting('app.current_tenant_id')::uuid
       GROUP BY ring`,
    );

    const counts: Record<MemoryRing, number> = { core: 0, connective: 0, exterior: 0 };
    let verifiedTotal = 0;
    for (const r of ringRes.rows) {
      counts[r.ring] = Number(r.cnt);
      verifiedTotal += Number(r.verified);
    }
    const totalActive = counts.core + counts.connective + counts.exterior;
    const ratio = (n: number) => (totalActive > 0 ? Number((n / totalActive).toFixed(4)) : 0);

    const ratios: Record<MemoryRing, number> = {
      core: ratio(counts.core),
      connective: ratio(counts.connective),
      exterior: ratio(counts.exterior),
    };

    const floorRes = await db.query<{
      cluster_key: string;
      cluster_label: string;
      active_notes: number;
      verified_notes: number;
      verified_ratio: string;
      paused: boolean;
      waived_until: Date | null;
    }>(
      `SELECT c.cluster_key::text AS cluster_key,
              c.label AS cluster_label,
              c.active_notes,
              c.verified_notes,
              coalesce(c.ratio, 0)::text AS verified_ratio,
              c.paused,
              c.waived_until
       FROM ground_truth_clusters c
       ORDER BY c.paused DESC, c.ratio ASC NULLS FIRST, c.active_notes DESC`,
    );

    const lagRes = await db.query<{ lag_minutes: string | null }>(
      `SELECT round(
                extract(epoch FROM (clock_timestamp() - min(created_at))) / 60.0, 2
              )::text AS lag_minutes
       FROM atomic_notes
       WHERE status = 'active'
         AND last_consolidated_at IS NULL
         AND tenant_id = current_setting('app.current_tenant_id')::uuid`,
    );

    const lastRunRes = await db.query<{ finished_at: Date | null }>(
      `SELECT finished_at FROM sleep_runs
       WHERE status = 'completed'
       ORDER BY finished_at DESC NULLS LAST
       LIMIT 1`,
    );

    const openAuditRes = await db.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt
       FROM governance_audit_log a
       WHERE a.requires_review
         AND a.tenant_id = current_setting('app.current_tenant_id')::uuid
         AND NOT EXISTS (
           SELECT 1 FROM governance_audit_log r WHERE r.resolves_audit_id = a.id
         )`,
    );

    const eventsRes = await db.query<{
      id: string;
      event_type: string;
      severity: string;
      payload: Record<string, unknown>;
      created_at: Date;
    }>(
      `SELECT id::text, event_type, severity, payload, created_at
       FROM system_event_log
       WHERE event_type IN ('ring_migration', 'ring_health_alert', 'tag_hub_flagged')
       ORDER BY created_at DESC
       LIMIT 10`,
    );

    return {
      rings: {
        total_active: totalActive,
        counts,
        ratios,
        core_alert: ratios.core > 0.2,
        exterior_alert: ratios.exterior > 0.6,
      },
      ground_truth: {
        overall_verified_notes: verifiedTotal,
        overall_verified_ratio: ratio(verifiedTotal),
        paused_clusters: floorRes.rows.filter((r) => r.paused).length,
        clusters: floorRes.rows.map((r) => ({
          cluster_key: r.cluster_key,
          cluster_label: r.cluster_label,
          active_notes: Number(r.active_notes),
          verified_notes: Number(r.verified_notes),
          verified_ratio: Number(r.verified_ratio),
          paused: r.paused,
          waived_until: r.waived_until ? r.waived_until.toISOString() : null,
        })),
      },
      sleep: {
        sleep_lag_minutes: lagRes.rows[0]?.lag_minutes ? Number(lagRes.rows[0].lag_minutes) : 0,
        last_completed_at: lastRunRes.rows[0]?.finished_at
          ? lastRunRes.rows[0].finished_at.toISOString()
          : null,
      },
      open_escalations: Number(openAuditRes.rows[0]?.cnt ?? 0),
      recent_ring_events: eventsRes.rows.map((e) => ({
        id: String(e.id),
        event_type: e.event_type,
        severity: e.severity,
        payload: e.payload,
        created_at: e.created_at.toISOString(),
      })),
    };
  });

  const checkpoints = await listAuditCheckpoints(tx, ctx, 1).catch(() => []);
  return {
    tenant_id: tenantId,
    rings: tenantSnapshot.rings,
    ground_truth: tenantSnapshot.ground_truth,
    sleep: tenantSnapshot.sleep,
    audit: {
      open_escalations: tenantSnapshot.open_escalations,
      latest_checkpoint: checkpoints[0] ?? null,
    },
    recent_ring_events: tenantSnapshot.recent_ring_events,
  };
}
