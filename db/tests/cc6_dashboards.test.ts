// CC-6 Control Center dashboards (ADR-0005): Morning Diff, KPI breakdowns and
// audit history, all read through the REST API (and the Control Center proxy)
// with no schema changes.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { bearerAuth, buildServer, SupabaseJwtVerifier, signHs256Jwt } from "@zgres/api";
import { SmeApiClient, SmeApiError, startControlCenterServer } from "@zgres/control-center";
import { StubChat, StubEmbedder } from "@zgres/llm";
import { savepointTx } from "@zgres/store";
import { inTx, skip } from "./helpers.ts";

const JWT_SECRET = "cc6-dashboards-test-jwt-secret-0123456789abcd";

const jwt = (sub: string, email: string) =>
  signHs256Jwt(
    { sub, email, aud: "authenticated", exp: Math.floor(Date.now() / 1000) + 600 },
    JWT_SECRET,
  );

const isStatus = (status: number) => (err: unknown) =>
  err instanceof SmeApiError && err.status === status;

test(
  "CC-6 dashboards: Morning Diff, KPI breakdowns and audit history over REST, tenant-scoped",
  { skip },
  () =>
    inTx(async (s) => {
      const tx = savepointTx(s.client, { role: "zg_api" });
      const api = buildServer(
        {
          tx,
          embedder: new StubEmbedder(),
          chat: new StubChat(),
          authenticate: bearerAuth(new Map()),
          jwtVerifier: new SupabaseJwtVerifier({
            jwtSecret: JWT_SECRET,
            audience: "authenticated",
          }),
          secretsMasterKey: randomBytes(32),
          sme: { enabled: true, processPassiveInline: true },
        },
        { logger: false },
      );
      const apiUrl = await api.listen({ host: "127.0.0.1", port: 0 });
      const ui = await startControlCenterServer({ apiBaseUrl: apiUrl, host: "127.0.0.1", port: 0 });

      try {
        const founder = new SmeApiClient({ baseUrl: ui.url, token: jwt("cc6-f", "f@acme.io") });
        const member = new SmeApiClient({ baseUrl: ui.url, token: jwt("cc6-m", "m@acme.io") });
        const other = new SmeApiClient({ baseUrl: ui.url, token: jwt("cc6-o", "o@beta.io") });
        const acme = await founder.createTenant({ name: "Acme Dashboards" });
        const beta = await other.createTenant({ name: "Beta Dashboards" });
        founder.setTenantId(acme.tenant_id);
        member.setTenantId(acme.tenant_id);
        other.setTenantId(beta.tenant_id);
        await founder.addMember(acme.tenant_id, {
          user_id: "cc6-m",
          email: "m@acme.io",
          display_name: "Member",
          role: "member",
        });

        // Empty tenant: the view still renders (zeros, empty lists, floor status).
        const empty = await other.getMorningDiff();
        assert.equal(empty.since_hours, 24);
        assert.equal(empty.totals.runs, 0);
        assert.deepEqual(empty.ring_changes, []);
        assert.ok(typeof empty.floor?.floor === "number");

        // Seed what a night of sleep cycles leaves behind, as the worker would.
        const T = acme.tenant_id;
        await s.as("superuser", T, true);
        const note = async (title: string, ring: string, movedHoursAgo: number | null) => {
          const { id } = await s.one<{ id: string }>(
            `INSERT INTO atomic_notes (tenant_id, content, title, ring, created_at)
             VALUES ($1, $2, $3, $4, now() - interval '10 days') RETURNING id`,
            [T, `${title} body`, title, ring],
          );
          await s.q(
            `UPDATE atomic_notes SET ring_changed_at = CASE WHEN $2::int IS NULL THEN created_at
                    ELSE clock_timestamp() - make_interval(hours => $2) END WHERE id = $1`,
            [id, movedHoursAgo],
          );
          return id;
        };
        const promoted = await note("Refund window", "core", 2);
        const joined = await note("EU data region", "connective", 5);
        const oldMove = await note("Old move", "connective", 72);
        await note("Never moved", "exterior", null);

        const run = async (opts: {
          jobs: string[];
          status: string;
          dry: boolean;
          hoursAgo: number;
          stats: Record<string, unknown>;
        }) =>
          (
            await s.one<{ id: string }>(
              `INSERT INTO sleep_runs (tenant_id, trigger, jobs, dry_run, status, stats, created_at,
                                       started_at, finished_at, teacher_mode, stage)
               VALUES ($1, 'cron', $2, $3, $4, $5,
                       clock_timestamp() - make_interval(hours => $6),
                       clock_timestamp() - make_interval(hours => $6),
                       clock_timestamp() - make_interval(hours => $6), 'none', 'shadow')
               RETURNING id`,
              [T, opts.jobs, opts.dry, opts.status, opts.stats, opts.hoursAgo],
            )
          ).id;
        const nightly = await run({
          jobs: ["tag_hygiene", "decay", "prune", "contradictions", "rings"],
          status: "completed",
          dry: false,
          hoursAgo: 3,
          stats: {
            rings: {
              exterior_to_connective: 2,
              connective_to_core: 1,
              core_to_connective: 0,
              promotion_floor_held: 3,
              promotion_capacity_held: 0,
              alerts: [],
            },
            tag_hygiene: { tags_aliased: 1, hubs_flagged: 1, hubs_cleared: 0, aliases: [] },
            edges_decayed: 7,
            edges_pruned: 2,
            noise_quarantined: 4,
            quarantine_released: 1,
            pruned: 1,
            verdicts: { accepted: 1, rejected: 0 },
            ground_truth: { any_paused: true },
          },
        });
        // A dry run and a failed run are listed but change nothing, so they are not summed.
        await run({
          jobs: ["rings"],
          status: "completed",
          dry: true,
          hoursAgo: 1,
          stats: { rings: { connective_to_core: 50 } },
        });
        await run({ jobs: ["prune"], status: "failed", dry: false, hoursAgo: 1, stats: {} });
        // Outside the 24 h window, inside 7 days.
        await run({
          jobs: ["rings"],
          status: "completed",
          dry: false,
          hoursAgo: 60,
          stats: { rings: { connective_to_core: 5 } },
        });

        // Tag hygiene: "refund" aliased to "refunds"; "billing" flagged as a hub.
        const tag = async (name: string) =>
          (
            await s.one<{ id: string }>(
              "INSERT INTO tags (tenant_id, name) VALUES ($1, $2) RETURNING id",
              [T, name],
            )
          ).id;
        const refunds = await tag("refunds");
        const refund = await tag("refund");
        const billing = await tag("billing");
        await s.q(
          "UPDATE tags SET canonical_tag_id = $2, aliased_at = clock_timestamp() WHERE id = $1",
          [refund, refunds],
        );
        await s.q("UPDATE tags SET hub_flagged_at = clock_timestamp() WHERE id = $1", [billing]);

        // One contradiction verdict sent to review.
        const { id: cand } = await s.one<{ id: string }>(
          `INSERT INTO sleep_candidates (tenant_id, run_id, job, note_a, note_b, source, status, expires_at)
           VALUES ($1, $2, 'contradictions', $3, $4, 'knn', 'judged', clock_timestamp() + interval '1 day')
           RETURNING id::text`,
          [T, nightly, promoted, joined],
        );
        await s.q(
          `INSERT INTO sleep_verdicts (tenant_id, run_id, candidate_id, job, teacher_mode, teacher_model,
                                       verdict, status, decided_at)
           VALUES ($1, $2, $3, 'contradictions', 'api', 'claude-opus-5-5',
                   '{"relation":"contradicts","confidence":0.9,"reasoning":"<b>14 vs 30</b>"}', 'review',
                   clock_timestamp())`,
          [T, nightly, cand],
        );
        await s.q(
          `INSERT INTO system_event_log (tenant_id, event_type, severity, payload)
           VALUES ($1, 'ring_health_alert', 'warn', '{"alerts":[{"alert":"exterior_stagnant"}]}'),
                  ($1, 'debug_noise', 'info', '{}')`,
          [T],
        );
        // KPI events: slack 3 (2 answered), discord 1 (escalated), one from 3 days ago.
        await s.q(
          `INSERT INTO sme_query_events (tenant_id, event_id, platform, outcome, created_at) VALUES
             ($1, 'e1', 'slack', 'answered', clock_timestamp()),
             ($1, 'e2', 'slack', 'answered', clock_timestamp()),
             ($1, 'e3', 'slack', 'escalated', clock_timestamp()),
             ($1, 'e4', 'discord', 'escalated', clock_timestamp()),
             ($1, 'e5', 'email', 'answered', clock_timestamp() - interval '3 days')`,
          [T],
        );

        // Three audit rows, one waiting for review.
        await s.q(
          `INSERT INTO governance_audit_log (tenant_id, actor, action, target_table, target_id,
                                             new_state, reason, requires_review)
           VALUES ($1, 'zg-worker', 'sleep:dedupe', 'atomic_notes', $2, '{}', 'merged duplicate', false),
                  ($1, 'zg-worker', 'sleep:contradiction_escalated', 'atomic_notes', $3, '{}',
                   'teacher found a contradiction', true),
                  ($1, 'user:cc6-f', 'conflict:keep_a', 'atomic_notes', $2, '{}', 'kept A', false)`,
          [T, promoted, joined],
        );

        // ---- Morning Diff (24 h) ----
        const diff = await member.getMorningDiff(24);
        assert.equal(diff.since_hours, 24);
        assert.equal(diff.totals.runs, 3, "three runs in the window (nightly, dry, failed)");
        assert.equal(diff.totals.runs_dry, 1);
        assert.equal(diff.totals.runs_failed, 1);
        assert.equal(
          diff.totals.connective_to_core,
          1,
          "dry run's 50 and the 60 h run's 5 excluded",
        );
        assert.equal(diff.totals.exterior_to_connective, 2);
        assert.equal(diff.totals.promotion_floor_held, 3);
        assert.equal(diff.totals.tags_aliased, 1);
        assert.equal(diff.totals.hubs_flagged, 1);
        assert.equal(diff.totals.edges_decayed, 7);
        assert.equal(diff.totals.noise_quarantined, 4);
        assert.equal(diff.totals.verdicts_accepted, 1);
        assert.equal(
          diff.runs[0]?.dry_run || diff.runs[0]?.status === "failed",
          true,
          "newest first",
        );
        assert.deepEqual(diff.rings_now, { core: 1, connective: 2, exterior: 1 });
        assert.deepEqual(
          diff.ring_changes.map((r) => r.id),
          [promoted, joined],
          "moved notes in the window, newest first; born-in-place and older moves excluded",
        );
        assert.equal(diff.ring_changes_total, 2);
        assert.deepEqual(
          diff.tags_aliased.map((t) => [t.name, t.canonical_name]),
          [["refund", "refunds"]],
        );
        assert.deepEqual(
          diff.hubs_flagged.map((t) => t.name),
          ["billing"],
        );
        assert.equal(diff.verdicts.length, 1);
        assert.equal(diff.verdicts_by_status.review, 1);
        assert.equal(diff.verdicts[0]?.verdict.reasoning, "<b>14 vs 30</b>", "raw; the UI escapes");
        assert.deepEqual(
          diff.alerts.map((a) => a.event_type),
          ["ring_health_alert"],
          "info-level events are not alerts",
        );

        // ---- Wider window picks up the 60 h run and the 72 h ring move ----
        const week = await founder.getMorningDiff(168);
        assert.equal(week.totals.runs, 4);
        assert.equal(week.totals.connective_to_core, 6);
        assert.ok(week.ring_changes.some((r) => r.id === oldMove));

        // ---- Validation and tenant scope ----
        await assert.rejects(founder.getMorningDiff(0), isStatus(400));
        await assert.rejects(founder.getMorningDiff(24 * 31), isStatus(400));
        const crossTenant = await fetch(
          `${ui.url}/api/v1/dashboards/morning-diff?tenant_id=${beta.tenant_id}`,
          {
            headers: {
              authorization: `Bearer ${jwt("cc6-f", "f@acme.io")}`,
              "x-tenant-id": acme.tenant_id,
            },
          },
        );
        assert.equal(crossTenant.status, 403);
        const betaView = await other.getMorningDiff(168);
        assert.equal(betaView.totals.runs, 0, "another SME never sees this tenant's runs");
        assert.deepEqual(betaView.tags_aliased, []);

        // ---- KPI breakdowns ----
        const kpi = await member.getDeflectionMetrics("24h");
        assert.equal(kpi.total_queries, 4);
        assert.deepEqual(
          kpi.by_platform?.map((p) => [p.platform, p.total_queries, p.automated_resolutions]),
          [
            ["slack", 3, 2],
            ["discord", 1, 0],
          ],
        );
        assert.equal(kpi.by_platform?.[0]?.deflection_rate, 0.6667);
        assert.equal(
          kpi.daily?.reduce((n, d) => n + d.total_queries, 0),
          4,
        );
        const kpiAll = await member.getDeflectionMetrics("all");
        assert.equal(kpiAll.total_queries, 5);
        assert.equal(kpiAll.daily?.length, 2, "two UTC days with queries");
        assert.equal(
          kpiAll.by_platform?.reduce((n, p) => n + p.total_queries, 0),
          kpiAll.total_queries,
          "the split adds up to the headline",
        );

        // ---- Audit history (through the Control Center proxy) ----
        const audit = await founder.listAudit({ status: "all", limit: 200 });
        assert.equal(audit.status, "all");
        assert.ok(audit.pending_escalations.length >= 3);
        assert.equal(diff.review_opened, 1, "Morning Diff counts the escalation opened overnight");
        const open = await founder.listAudit({ status: "open", limit: 200 });
        assert.deepEqual(
          open.pending_escalations.map((a) => a.action),
          ["sleep:contradiction_escalated"],
        );
        assert.equal(open.pending_escalations[0]?.conflicted_note_id, joined);
        const ids = audit.pending_escalations.map((a) => BigInt(a.audit_id));
        assert.deepEqual(
          ids,
          [...ids].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0)),
          "newest first",
        );
        const page1 = await founder.listAudit({ status: "all", limit: 1 });
        assert.equal(page1.pending_escalations.length, 1);
        if (audit.pending_escalations.length > 1) {
          assert.ok(page1.next_before, "a full page has a cursor");
          const page2 = await founder.listAudit({
            status: "all",
            limit: 1,
            before: page1.next_before as string,
          });
          assert.ok(
            BigInt(page2.pending_escalations[0]?.audit_id as string) <
              BigInt(page1.pending_escalations[0]?.audit_id as string),
          );
        }
        const betaAudit = await other.listAudit({ status: "all", limit: 200 });
        const acmeIds = new Set(audit.pending_escalations.map((a) => a.audit_id));
        assert.ok(
          betaAudit.pending_escalations.every((a) => !acmeIds.has(a.audit_id)),
          "audit history is tenant-scoped",
        );
      } finally {
        await ui.close();
        await api.close();
      }
    }),
);
