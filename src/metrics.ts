import type { ApplyOutcome } from "./indexer/apply.js";

// Registry design notes:
//
// Metrics are registered by constructing one of the exported Counter, Gauge,
// or Histogram classes; each constructor registers a collector in the shared
// registry. `renderMetrics()` renders every collector in registration order,
// producing Prometheus text exposition format. A metric with no observed
// samples still emits a zero line so it appears in the output.
//
// Label sets are keyed by their rendered `{k="v",...}` suffix string rather
// than by object identity, and key order is preserved; callers should pass
// labels in a consistent order for each metric.
//
// New metric names should be snake_case, start with `tricklepay_`, include a
// subsystem segment (indexer/rpc/http), and describe the unit or event.
// Counter sample names carry a `_total` suffix; the serializer adds it when
// the registered counter name does not already end in `_total`.
//
// Minimal Prometheus exposition-format implementation. The project uses no
// metrics library to keep the dependency surface small; the Prometheus text
// format is simple enough that a single file covers everything needed.
//
// Supported metric types: Counter, Gauge, Histogram.
// All instances are registered in a shared registry and rendered by
// `renderMetrics()`, which produces the text/plain; version=0.0.4 body.

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

interface Metric {
  name: string;
  help: string;
  type: "counter" | "gauge" | "histogram";
  collect(): string;
}

const registry: Metric[] = [];

/**
 * Constructs and registers a metric collector in the shared registry.
 *
 * Consolidates construction of the registry record and enrollment so each
 * metric class shares a single registration path, avoiding missed registrations.
 */
export function registerMetric(
  name: string,
  help: string,
  type: "counter" | "gauge" | "histogram",
  collect: () => string,
): void {
  registry.push({ name, help, type, collect });
}

// Renders all registered metrics in Prometheus exposition format.
export function renderMetrics(): string {
  return registry.map((m) => m.collect()).join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// Counter
// ---------------------------------------------------------------------------

export class Counter {
  private values = new Map<string, number>();

  constructor(
    readonly name: string,
    readonly help: string,
    readonly labelNames: string[] = [],
  ) {
    registerMetric(name, help, "counter", () => this.serialize());
  }

  inc(labels: Record<string, string> = {}, amount = 1): void {
    const key = labelsKey(labels);
    this.values.set(key, (this.values.get(key) ?? 0) + amount);
  }

  private serialize(): string {
    const lines: string[] = [
      `# HELP ${this.name} ${this.help}`,
      `# TYPE ${this.name} counter`,
    ];
    // Prometheus counters carry a `_total` sample suffix. Most metrics here are
    // declared without it and have it added; one already ends in `_total`, and
    // appending again would publish `..._total_total`.
    const sampleName = this.name.endsWith("_total") ? this.name : `${this.name}_total`;
    if (this.values.size === 0) {
      lines.push(`${sampleName} 0`);
    } else {
      for (const [key, v] of this.values) {
        lines.push(`${sampleName}${key} ${v}`);
      }
    }
    return lines.join("\n");
  }
}

// ---------------------------------------------------------------------------
// Gauge
// ---------------------------------------------------------------------------

export class Gauge {
  private values = new Map<string, number>();

  constructor(
    readonly name: string,
    readonly help: string,
    readonly labelNames: string[] = [],
  ) {
    registerMetric(name, help, "gauge", () => this.serialize());
  }

  set(labels: Record<string, string>, value: number): void;
  set(value: number): void;
  set(labelsOrValue: Record<string, string> | number, value?: number): void {
    if (typeof labelsOrValue === "number") {
      this.values.set("", labelsOrValue);
    } else {
      this.values.set(labelsKey(labelsOrValue), value!);
    }
  }

  inc(labels: Record<string, string>, amount?: number): void;
  inc(amount?: number): void;
  inc(labelsOrAmount: Record<string, string> | number = 1, amount = 1): void {
    if (typeof labelsOrAmount === "number") {
      this.values.set("", (this.values.get("") ?? 0) + labelsOrAmount);
    } else {
      const key = labelsKey(labelsOrAmount);
      this.values.set(key, (this.values.get(key) ?? 0) + amount);
    }
  }

  dec(labels: Record<string, string>, amount?: number): void;
  dec(amount?: number): void;
  dec(labelsOrAmount: Record<string, string> | number = 1, amount = 1): void {
    if (typeof labelsOrAmount === "number") {
      this.values.set("", (this.values.get("") ?? 0) - labelsOrAmount);
    } else {
      const key = labelsKey(labelsOrAmount);
      this.values.set(key, (this.values.get(key) ?? 0) - amount);
    }
  }

  private serialize(): string {
    const lines: string[] = [
      `# HELP ${this.name} ${this.help}`,
      `# TYPE ${this.name} gauge`,
    ];
    if (this.values.size === 0) {
      lines.push(`${this.name} 0`);
    } else {
      for (const [key, v] of this.values) {
        lines.push(`${this.name}${key} ${v}`);
      }
    }
    return lines.join("\n");
  }
}

// ---------------------------------------------------------------------------
// Histogram
// ---------------------------------------------------------------------------

// Fixed upper bounds used for HTTP response time in milliseconds.
const DEFAULT_BUCKETS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000];

export class Histogram {
  private buckets: number[];
  // Per-label-set state: counts per bucket, sum, total observations.
  private data = new Map<string, { counts: number[]; sum: number; total: number }>();

  constructor(
    readonly name: string,
    readonly help: string,
    readonly labelNames: string[] = [],
    buckets: number[] = DEFAULT_BUCKETS,
  ) {
    this.buckets = [...buckets].sort((a, b) => a - b);
    registerMetric(name, help, "histogram", () => this.serialize());
  }

  observe(labels: Record<string, string>, value: number): void {
    const key = labelsKey(labels);
    let entry = this.data.get(key);
    if (!entry) {
      entry = { counts: new Array<number>(this.buckets.length).fill(0), sum: 0, total: 0 };
      this.data.set(key, entry);
    }
    // Only the narrowest bucket the value falls into is incremented here.
    // `serialize` turns these into the cumulative counts Prometheus expects;
    // incrementing every matching bucket as well would count each observation
    // once per bucket it fits in.
    for (let i = 0; i < this.buckets.length; i++) {
      if (value <= this.buckets[i]) {
        entry.counts[i]++;
        break;
      }
    }
    entry.sum += value;
    entry.total++;
  }

  private serialize(): string {
    const lines: string[] = [
      `# HELP ${this.name} ${this.help}`,
      `# TYPE ${this.name} histogram`,
    ];

    // Emit a zero-observation set when nothing has been recorded yet so the
    // metric name at least appears in the output.
    const entries: [string, { counts: number[]; sum: number; total: number }][] =
      this.data.size > 0 ? [...this.data] : [["", { counts: new Array<number>(this.buckets.length).fill(0), sum: 0, total: 0 }]];

    for (const [key, entry] of entries) {
      // Cumulative counts: each bucket is the count of observations ≤ its le.
      let cumulative = 0;
      for (let i = 0; i < this.buckets.length; i++) {
        cumulative += entry.counts[i];
        const le = labelsWith(key, `le="${this.buckets[i]}"`);
        lines.push(`${this.name}_bucket${le} ${cumulative}`);
      }
      // +Inf bucket always equals the total.
      lines.push(`${this.name}_bucket${labelsWith(key, `le="+Inf"`)} ${entry.total}`);
      lines.push(`${this.name}_sum${key} ${entry.sum}`);
      lines.push(`${this.name}_count${key} ${entry.total}`);
    }
    return lines.join("\n");
  }
}

// ---------------------------------------------------------------------------
// Label helpers
// ---------------------------------------------------------------------------

// Produces the `{k="v",...}` suffix from a plain object. An empty object
// returns an empty string so label-less metric lines render correctly.
function labelsKey(labels: Record<string, string>): string {
  const entries = Object.entries(labels);
  if (entries.length === 0) return "";
  const parts = entries.map(([k, v]) => `${k}="${escapeLabel(v)}"`);
  return `{${parts.join(",")}}`;
}

// Appends an extra `k="v"` pair into an existing label set string. Used by
// the histogram serializer to inject the `le` label alongside user labels.
function labelsWith(existing: string, extra: string): string {
  if (existing === "") return `{${extra}}`;
  // existing is already `{k="v",...}` — insert before the closing brace.
  return existing.slice(0, -1) + "," + extra + "}";
}

function escapeLabel(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

// ---------------------------------------------------------------------------
// Exported metric instances
// ---------------------------------------------------------------------------

// Indexer -------------------------------------------------------------------

/**
 * Every value the `outcome` label of `eventsApplied` can take: what applying
 * an event did to the stored mirror. `duplicate` and `reconciled` rising is the
 * signal that the indexer or the chain data is misbehaving. The type check
 * below keeps this list in step with the apply step's `ApplyOutcome`.
 */
export const EVENT_APPLY_OUTCOMES = ["applied", "duplicate", "reconciled", "missing", "stale"] as const;

export type EventApplyOutcomeLabel = (typeof EVENT_APPLY_OUTCOMES)[number] | "unknown";

// Fails to compile if ApplyOutcome gains a value this list does not have.
type UnlistedApplyOutcome = Exclude<ApplyOutcome, (typeof EVENT_APPLY_OUTCOMES)[number]>;
const applyOutcomesAreListed: [UnlistedApplyOutcome] extends [never] ? true : never = true;
void applyOutcomesAreListed;

/**
 * Maps an apply result to its `outcome` label value. Anything outside the known
 * set is counted as `unknown`, so the label's cardinality stays bounded.
 */
export function applyOutcomeLabel(outcome: unknown): EventApplyOutcomeLabel {
  return (EVENT_APPLY_OUTCOMES as readonly unknown[]).includes(outcome)
    ? (outcome as EventApplyOutcomeLabel)
    : "unknown";
}

/** Total contract events decoded and applied to the database, by kind and apply outcome. */
export const eventsApplied = new Counter(
  "tricklepay_indexer_events_applied",
  "Total contract events applied to the database, by kind and outcome (applied, duplicate, reconciled, missing, stale).",
  ["kind", "outcome"],
);

/** Number of ledgers the indexer is behind the chain's latest. */
export const indexerLagLedgers = new Gauge(
  "tricklepay_indexer_lag_ledgers",
  "Gap between the chain's latest ledger and the highest ledger the indexer has applied. -1 before the first poll.",
);

/** Total event pages fetched from the RPC. */
export const pagesFetched = new Counter(
  "tricklepay_indexer_pages_fetched",
  "Total event pages fetched from the Soroban RPC.",
);

/** Total RPC calls that returned an error. */
export const rpcErrors = new Counter(
  "tricklepay_rpc_errors",
  "Total Soroban RPC calls that resulted in an error.",
  ["operation", "endpoint"],
);

/** Index of the currently active RPC endpoint (0=primary, 1+=fallback). */
export const indexerActiveRpcEndpoint = new Gauge(
  "tricklepay_indexer_active_rpc_endpoint",
  "Index of the currently active RPC endpoint (0=primary, 1+=fallback).",
);

/** Total switchovers to a fallback RPC endpoint due to repeated failures. */
export const indexerRpcSwitchoverCount = new Counter(
  "tricklepay_indexer_rpc_switchover_total",
  "Total switchovers to a fallback RPC endpoint due to repeated failures.",
);

/** Total poll loop iterations that raised an unhandled error. */
export const pollErrors = new Counter(
  "tricklepay_indexer_poll_errors",
  "Total poll iterations that failed with an unhandled error.",
);

/** Total successful indexer poll iterations (ticks that completed without error). */
export const indexerPollSuccess = new Counter(
  "tricklepay_indexer_poll_success_total",
  "Total successful indexer poll iterations.",
);

/** RPC pages whose cursor moved behind the saved position. */
export const indexerCursorRegressions = new Counter(
  "tricklepay_indexer_cursor_regressions_total",
  "Total RPC pages rejected for a regressed cursor.",
);

/** Unix timestamp (seconds) of the last successful poll. 0 before the first. */
export const indexerPollLastSuccess = new Gauge(
  "tricklepay_indexer_poll_last_success_timestamp_seconds",
  "Unix timestamp in seconds of the last successful indexer poll iteration. 0 before the first success; use with time() to detect a stalled poller.",
);

/** Number of streams the indexer has indexed. */
export const indexedStreams = new Gauge(
  "tricklepay_indexer_indexed_streams",
  "Number of streams the indexer has indexed.",
);

/** Total individual events that failed to apply and were skipped. */
export const eventsFailed = new Counter(
  "tricklepay_indexer_events_failed",
  "Total individual events that failed to apply and were skipped.",
  ["kind"],
);

/** Number of unresolved failed indexer events awaiting recovery. */
export const failedEventBacklog = new Gauge(
  "tricklepay_indexer_failed_event_backlog",
  "Number of failed indexer events awaiting recovery.",
);

/** Number of consecutive poll iterations that have failed since the last success. */
export const indexerConsecutiveFailures = new Gauge(
  "tricklepay_indexer_consecutive_failures",
  "Number of consecutive poll iterations that have failed since the last success. Resets to 0 after a successful tick.",
);

/** Unix timestamp (seconds) of the next scheduled poll attempt. 0 before the first failure. */
export const indexerNextPollAt = new Gauge(
  "tricklepay_indexer_next_poll_timestamp_seconds",
  "Unix timestamp in seconds of the next scheduled poll attempt. 0 when no backoff is active.",
);

// Database -----------------------------------------------------------------

/** Database query execution durations in milliseconds. */
export const databaseQueryDuration = new Histogram(
  "tricklepay_database_query_duration_ms",
  "Time spent executing a database query in milliseconds.",
);

/** Repository function execution durations in milliseconds, by function name. */
export const repositoryQueryDuration = new Histogram(
  "tricklepay_repository_query_duration_ms",
  "Time spent in repository functions in milliseconds.",
  ["function"],
  [1, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000], // milliseconds
);

// HTTP ----------------------------------------------------------------------

/** HTTP request durations in milliseconds, by method and route. */
export const httpRequestDuration = new Histogram(
  "tricklepay_http_request_duration_ms",
  "HTTP request duration in milliseconds.",
  ["method", "route", "status"],
);

/** Total HTTP requests handled, by method, route, and status code. */
export const httpRequestsTotal = new Counter(
  "tricklepay_http_requests_total",
  "Total HTTP requests handled.",
  ["method", "route", "status"],
);

/** Total requests rejected by the rate limiter, by bounded route group. */
export const rateLimitedTotal = new Counter(
  "tricklepay_rate_limited_total",
  "Total requests rejected by the rate limiter, by route group.",
  ["group"],
);
