/**
 * Zero-dependency OpenTelemetry-compatible tracing (W3C Trace Context + OTLP/HTTP JSON)
 * and Prometheus exposition metrics (M8 observability).
 */
import { randomBytes } from "node:crypto";

export type Labels = Record<string, string>;

function labelKey(labels?: Labels): string {
  if (!labels) return "";
  const entries = Object.entries(labels).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (entries.length === 0) return "";
  return entries.map(([k, v]) => `${k}=${v}`).join("\u001f");
}

function formatLabels(labels?: Labels): string {
  if (!labels) return "";
  const entries = Object.entries(labels).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (entries.length === 0) return "";
  const inner = entries
    .map(
      ([k, v]) =>
        `${k}="${v.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n")}"`,
    )
    .join(",");
  return `{${inner}}`;
}

export class CounterMetric {
  readonly name: string;
  readonly help: string;
  private readonly values = new Map<string, { labels: Labels; value: number }>();

  constructor(name: string, help: string) {
    this.name = name;
    this.help = help;
  }

  inc(labels: Labels = {}, delta = 1): void {
    const key = labelKey(labels);
    const cur = this.values.get(key);
    if (cur) cur.value += delta;
    else this.values.set(key, { labels: { ...labels }, value: delta });
  }

  get(labels: Labels = {}): number {
    return this.values.get(labelKey(labels))?.value ?? 0;
  }

  render(): string[] {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} counter`];
    for (const { labels, value } of this.values.values()) {
      lines.push(`${this.name}${formatLabels(labels)} ${value}`);
    }
    return lines;
  }
}

export class GaugeMetric {
  readonly name: string;
  readonly help: string;
  private readonly values = new Map<string, { labels: Labels; value: number }>();

  constructor(name: string, help: string) {
    this.name = name;
    this.help = help;
  }

  set(value: number, labels: Labels = {}): void {
    this.values.set(labelKey(labels), { labels: { ...labels }, value });
  }

  get(labels: Labels = {}): number | undefined {
    return this.values.get(labelKey(labels))?.value;
  }

  render(): string[] {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} gauge`];
    for (const { labels, value } of this.values.values()) {
      lines.push(`${this.name}${formatLabels(labels)} ${value}`);
    }
    return lines;
  }
}

interface HistogramSeries {
  labels: Labels;
  bucketCounts: number[];
  sum: number;
  count: number;
}

export class HistogramMetric {
  readonly name: string;
  readonly help: string;
  readonly buckets: readonly number[];
  private readonly series = new Map<string, HistogramSeries>();

  constructor(name: string, help: string, buckets: readonly number[]) {
    this.name = name;
    this.help = help;
    this.buckets = [...buckets].sort((a, b) => a - b);
  }

  observe(value: number, labels: Labels = {}): void {
    const key = labelKey(labels);
    let s = this.series.get(key);
    if (!s) {
      s = {
        labels: { ...labels },
        bucketCounts: new Array<number>(this.buckets.length).fill(0),
        sum: 0,
        count: 0,
      };
      this.series.set(key, s);
    }
    s.sum += value;
    s.count += 1;
    for (let i = 0; i < this.buckets.length; i++) {
      if (value <= this.buckets[i]!) s.bucketCounts[i]! += 1;
    }
  }

  summary(labels: Labels = {}): { count: number; sum: number; avg_ms: number | null } {
    const s = this.series.get(labelKey(labels));
    if (!s || s.count === 0) return { count: 0, sum: 0, avg_ms: null };
    return { count: s.count, sum: s.sum, avg_ms: Number((s.sum / s.count).toFixed(2)) };
  }

  render(): string[] {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} histogram`];
    for (const s of this.series.values()) {
      for (let i = 0; i < this.buckets.length; i++) {
        lines.push(
          `${this.name}_bucket${formatLabels({ ...s.labels, le: String(this.buckets[i]) })} ${s.bucketCounts[i]}`,
        );
      }
      lines.push(`${this.name}_bucket${formatLabels({ ...s.labels, le: "+Inf" })} ${s.count}`);
      lines.push(`${this.name}_sum${formatLabels(s.labels)} ${s.sum}`);
      lines.push(`${this.name}_count${formatLabels(s.labels)} ${s.count}`);
    }
    return lines;
  }
}

export class MetricsRegistry {
  readonly httpRequests = new CounterMetric(
    "zgres_http_requests_total",
    "Total HTTP requests served by zettel-api.",
  );
  readonly ingestDurationMs = new HistogramMetric(
    "zgres_ingest_duration_ms",
    "Duration of POST /v1/memories/ingest requests in milliseconds.",
    [5, 15, 50, 150, 500, 1500, 5000],
  );
  readonly recallDurationMs = new HistogramMetric(
    "zgres_recall_duration_ms",
    "Duration of POST /v1/memories/recall requests in milliseconds.",
    [10, 45, 100, 250, 1000, 5000, 30000],
  );
  readonly gateVerdicts = new CounterMetric(
    "zgres_gate_verdicts_total",
    "Governance post-check gate outcomes.",
  );
  readonly sleepLagMinutes = new GaugeMetric(
    "zgres_sleep_lag_minutes",
    "Minutes since the oldest unconsolidated note per tenant.",
  );
  readonly ringNotes = new GaugeMetric(
    "zgres_ring_notes",
    "Active notes per memory ring and tenant.",
  );
  readonly ringRatio = new GaugeMetric(
    "zgres_ring_ratio",
    "Share of active notes in each memory ring (0..1).",
  );
  readonly groundTruthRatio = new GaugeMetric(
    "zgres_ground_truth_ratio",
    "Human-verified share of active notes per tenant (0..1).",
  );
  readonly auditChainLength = new GaugeMetric(
    "zgres_audit_chain_length",
    "Total rows in the global hash-chained governance_audit_log.",
  );
  readonly merkleCheckpoints = new GaugeMetric(
    "zgres_merkle_checkpoints_total",
    "Total RFC 9162 Merkle checkpoints recorded.",
  );

  renderPrometheus(): string {
    const all = [
      ...this.httpRequests.render(),
      ...this.ingestDurationMs.render(),
      ...this.recallDurationMs.render(),
      ...this.gateVerdicts.render(),
      ...this.sleepLagMinutes.render(),
      ...this.ringNotes.render(),
      ...this.ringRatio.render(),
      ...this.groundTruthRatio.render(),
      ...this.auditChainLength.render(),
      ...this.merkleCheckpoints.render(),
    ];
    return `${all.join("\n")}\n`;
  }
}

export const defaultMetrics = new MetricsRegistry();

// --- W3C Trace Context + lightweight OTLP/HTTP JSON span exporter ---

export interface TraceContext {
  traceId: string;
  spanId: string;
  traceFlags: string;
}

const TRACEPARENT_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

export function parseTraceparent(header: string | undefined): TraceContext | null {
  if (!header) return null;
  const m = TRACEPARENT_RE.exec(header.trim().toLowerCase());
  if (!m) return null;
  const [, traceId, spanId, traceFlags] = m;
  if (!traceId || !spanId || !traceFlags) return null;
  if (/^0+$/.test(traceId) || /^0+$/.test(spanId)) return null;
  return { traceId, spanId, traceFlags };
}

export function formatTraceparent(ctx: TraceContext): string {
  return `00-${ctx.traceId}-${ctx.spanId}-${ctx.traceFlags}`;
}

export interface FinishedSpan {
  name: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  durationMs: number;
  attributes: Record<string, string | number | boolean>;
  status: { code: "UNSET" | "OK" | "ERROR"; message?: string };
}

export class Span {
  readonly name: string;
  readonly context: TraceContext;
  readonly parentSpanId?: string;
  private readonly startMs: number;
  private readonly startNano: bigint;
  private readonly attributes: Record<string, string | number | boolean> = {};
  private status: { code: "UNSET" | "OK" | "ERROR"; message?: string } = { code: "UNSET" };
  private ended = false;
  private readonly onEnd: (span: FinishedSpan) => void;

  constructor(
    name: string,
    context: TraceContext,
    parentSpanId: string | undefined,
    attributes: Record<string, string | number | boolean> | undefined,
    onEnd: (span: FinishedSpan) => void,
  ) {
    this.name = name;
    this.context = context;
    this.parentSpanId = parentSpanId;
    this.startMs = performance.now();
    this.startNano = BigInt(Date.now()) * 1_000_000n;
    if (attributes) Object.assign(this.attributes, attributes);
    this.onEnd = onEnd;
  }

  setAttribute(key: string, value: string | number | boolean): void {
    this.attributes[key] = value;
  }

  setStatus(code: "OK" | "ERROR", message?: string): void {
    this.status = message ? { code, message } : { code };
  }

  end(): FinishedSpan | null {
    if (this.ended) return null;
    this.ended = true;
    const durationMs = Number((performance.now() - this.startMs).toFixed(3));
    const endNano = this.startNano + BigInt(Math.max(0, Math.round(durationMs * 1_000_000)));
    const finished: FinishedSpan = {
      name: this.name,
      traceId: this.context.traceId,
      spanId: this.context.spanId,
      ...(this.parentSpanId ? { parentSpanId: this.parentSpanId } : {}),
      startTimeUnixNano: this.startNano.toString(),
      endTimeUnixNano: endNano.toString(),
      durationMs,
      attributes: { ...this.attributes },
      status: { ...this.status },
    };
    this.onEnd(finished);
    return finished;
  }
}

export class Tracer {
  readonly serviceName: string;
  readonly otlpEndpoint: string | null;
  private readonly buffer: FinishedSpan[] = [];
  private readonly maxBuffer: number;

  constructor(
    opts: { serviceName?: string; otlpEndpoint?: string | null; maxBuffer?: number } = {},
  ) {
    this.serviceName = opts.serviceName ?? "zgres";
    this.otlpEndpoint = opts.otlpEndpoint ?? process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? null;
    this.maxBuffer = opts.maxBuffer ?? 200;
  }

  startSpan(
    name: string,
    opts: {
      parent?: TraceContext | null;
      attributes?: Record<string, string | number | boolean>;
    } = {},
  ): Span {
    const traceId = opts.parent?.traceId ?? randomBytes(16).toString("hex");
    const spanId = randomBytes(8).toString("hex");
    const traceFlags = opts.parent?.traceFlags ?? "01";
    return new Span(
      name,
      { traceId, spanId, traceFlags },
      opts.parent?.spanId,
      opts.attributes,
      (finished) => {
        this.buffer.push(finished);
        if (this.buffer.length > this.maxBuffer) this.buffer.shift();
        if (this.otlpEndpoint) void this.exportSpan(finished);
      },
    );
  }

  recentSpans(limit = 50): FinishedSpan[] {
    return this.buffer.slice(-limit);
  }

  toOtlpPayload(spans: readonly FinishedSpan[]): Record<string, unknown> {
    return {
      resourceSpans: [
        {
          resource: {
            attributes: [{ key: "service.name", value: { stringValue: this.serviceName } }],
          },
          scopeSpans: [
            {
              scope: { name: "@zgres/core", version: "0.1.0" },
              spans: spans.map((s) => ({
                traceId: s.traceId,
                spanId: s.spanId,
                ...(s.parentSpanId ? { parentSpanId: s.parentSpanId } : {}),
                name: s.name,
                kind: 2,
                startTimeUnixNano: s.startTimeUnixNano,
                endTimeUnixNano: s.endTimeUnixNano,
                attributes: Object.entries(s.attributes).map(([key, v]) => ({
                  key,
                  value:
                    typeof v === "boolean"
                      ? { boolValue: v }
                      : typeof v === "number"
                        ? Number.isInteger(v)
                          ? { intValue: String(v) }
                          : { doubleValue: v }
                        : { stringValue: v },
                })),
                status: {
                  code: s.status.code === "OK" ? 1 : s.status.code === "ERROR" ? 2 : 0,
                  ...(s.status.message ? { message: s.status.message } : {}),
                },
              })),
            },
          ],
        },
      ],
    };
  }

  private async exportSpan(span: FinishedSpan): Promise<void> {
    if (!this.otlpEndpoint) return;
    const url = this.otlpEndpoint.endsWith("/v1/traces")
      ? this.otlpEndpoint
      : `${this.otlpEndpoint.replace(/\/+$/, "")}/v1/traces`;
    try {
      await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(this.toOtlpPayload([span])),
        signal: AbortSignal.timeout(2000),
      });
    } catch {
      // Telemetry export is best-effort and must never fail online requests.
    }
  }
}

export const defaultTracer = new Tracer({ serviceName: "zettel-api" });
