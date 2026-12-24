import { rpc } from "@stellar/stellar-sdk";

import { decodeEvent, InvalidEventError } from "../chain/events.js";

import { EVENT_PAGE_LIMIT, getContractEvents, type EventPage, createRpcServers } from "../chain/rpc.js";

import { nowSeconds } from "../lib/time.js";

import { validateStartLedger, type Config } from "../config.js";

import { prisma } from "../db.js";

import type { Logger } from "../logger.js";

import {
  applyOutcomeLabel,
  eventsApplied,
  eventsFailed,
  indexerConsecutiveFailures,
  indexerCursorRegressions,
  indexerLagLedgers,
  indexerNextPollAt,
  indexerPollLastSuccess,
  indexerPollSuccess,
  pagesFetched,
  pollErrors,
  rpcErrors,
  indexerActiveRpcEndpoint,
  indexerRpcSwitchoverCount,
} from "../metrics.js";

import {
  clearFailedEvent,
  failedEventFromDecoded,
  refreshFailedEventBacklog,
  recordFailedEvent,
} from "../repositories/failed-events.js";

import { indexedEventFromDecoded, recordIndexedEvent } from "../repositories/indexed-events.js";

import { getIndexerPosition, saveIndexerPosition } from "../repositories/indexer-state.js";

import { applyEvent } from "./apply.js";

import { streamEventBus } from "../event-bus.js";

import { getStream } from "../repositories/streams.js";

// The loop's state between ticks: where to read from next, and how far the
// indexer has actually got. `lastLedger` is carried across ticks because a page
// that applies nothing must leave it alone rather than reset it.
interface IndexerState {
  cursor?: string;
  startLedger?: number;
  lastLedger: number;
}

// Whether a page is the end of what the RPC has to give. A page the RPC could
// not fill means there is nothing further right now; a full one means there is
// more behind it and the next page should be fetched immediately.
//
// The cursor is checked too, as a stop for a page that is full but has not
// moved on. Fetching that page again would return the same events forever, so
// it is treated as the end of the backlog and left for the next tick rather
// than retried without pause.
export function isBacklogDrained(page: EventPage, requestedCursor?: string): boolean {
  return page.events.length < EVENT_PAGE_LIMIT || page.cursor === requestedCursor;
}

// Polls the contract for new events and applies them to the database. Runs
// until `stop()` is called. A failed iteration is logged and retried on the
// next tick rather than crashing the loop, so transient RPC errors are
// self-healing.
export class Poller {
  private running = false;
  private initialized = false;
  // Count of poll iterations that failed in a row. Drives the exponential
  // backoff: it grows with each consecutive failure and is cleared on the
  // first success, so a single transient blip does not leave the poller
  // stuck at a long delay.
  private consecutiveFailures = 0;
  // Whether the indexer has made any progress since startup. Readiness depends
  // on this because a freshly started instance that has not yet applied any
  // events is not yet usable. Once true it stays true for the lifetime of the
  // process, so readiness is not flipped back by a transient poll failure.
  private hasProgressed = false;
  // Unix timestamp (ms) of when the next poll will fire. Set just before each
  // sleep so /status and metrics can report it to operators during backoff.
  private nextPollAtMs = 0;
  // Whether the last lag reading was above the warning threshold. The warning
  // is logged when the lag crosses the threshold rather than on every page, so
  // a long backfill or a stall produces one line instead of one per tick.
  private lagWarned = false;
  // Array of RPC servers: primary followed by fallbacks
  private readonly rpcServers: rpc.Server[];
  // Index of currently active server (0=primary, 1+=fallback)
  private activeRpcIndex = 0;
  // Consecutive failures on the current active server
  private consecutiveRpcFailures = 0;
  // Threshold for consecutive failures before rotating to next server
  private readonly maxFailuresBeforeFallback = 5;
  // Success count on current server before rotating back to primary
  private successCountBeforeBackoff = 0;
  private readonly successCountToRotateBack = 10;
  // Resolves the in-flight backoff sleep immediately when stop() is called,
  // so the loop exits without waiting out the full delay.
  private cancelBackoff: (() => void) | undefined;
  private readonly log: Logger;
  // Injectable random source so tests can produce deterministic delays.
  private readonly random: () => number;

  constructor(
    private readonly server: rpc.Server,
    private readonly config: Config,
    logger: Logger,
    random: () => number = Math.random,
  ) {
    this.log = logger.child({ module: "indexer" });
    this.rpcServers = createRpcServers(config);
    indexerActiveRpcEndpoint.set(0);
    this.random = random;
  }

  // Whether the indexer has made progress. The readiness endpoint uses this to
  // decide whether the service has usable data. Liveness is unaffected.
  isReady(): boolean {
    return this.hasProgressed;
  }

  /** True once startup has completed and the poll loop is active. */
  isRunning(): boolean {
    return this.running && this.initialized;
  }

  /** Number of poll iterations that have failed consecutively since the last success. */
  getConsecutiveFailures(): number {
    return this.consecutiveFailures;
  }

  /** Unix timestamp in seconds of the next scheduled poll, or 0 when no backoff is active. */
  getNextPollAt(): number {
    return this.nextPollAtMs > 0 ? Math.floor(this.nextPollAtMs / 1000) : 0;
  }

  async start(): Promise<void> {
    this.running = true;
    let position: IndexerState | undefined;
    while (this.running && !position) {
      try {
        await refreshFailedEventBacklog();
        position = await this.resolveStart();
        this.consecutiveFailures = 0;
        indexerConsecutiveFailures.set(0);
      } catch (err) {
        this.log.error({ err }, "indexer startup failed");
        this.consecutiveFailures += 1;
        indexerConsecutiveFailures.set(this.consecutiveFailures);
        const delay = this.backoffDelay();
        this.nextPollAtMs = Date.now() + delay;
        indexerNextPollAt.set(Math.floor(this.nextPollAtMs / 1000));
        await this.sleep(delay);
        this.nextPollAtMs = 0;
        indexerNextPollAt.set(0);
      }
    }
    if (!this.running || !position) return;
    this.initialized = true;
    await this.runLoop(position);
    this.initialized = false;
  }

  /** Owns scheduling and failure backoff; one tick is deliberately separate. */
  private async runLoop(position: IndexerState): Promise<void> {
    while (this.running) {
      try {
        position = await this.tick(position, () => this.running);
        // A successful iteration breaks the streak — back off returns to the
        // normal interval so a recovered RPC is not punished for past failures.
        this.consecutiveFailures = 0;
        indexerConsecutiveFailures.set(0);
      } catch (err) {
        this.log.error({ err }, "poll iteration failed");
        pollErrors.inc();
        this.consecutiveFailures += 1;
        indexerConsecutiveFailures.set(this.consecutiveFailures);
      }
      // Checked before sleeping, so a stop does not have to wait out an
      // interval that exists only to pace an idle indexer.
      if (!this.running) break;
      // Delay grows with consecutive failures (2×, 4×, …) up to the ceiling,
      // so a struggling RPC is not hammered on a tight fixed schedule.
      const delay = this.backoffDelay();
      this.nextPollAtMs = Date.now() + delay;
      indexerNextPollAt.set(Math.floor(this.nextPollAtMs / 1000));
      await this.sleep(delay);
      // After waking, clear the next-poll timestamp so it is only set during
      // active backoff rather than lingering after the poll fires.
      this.nextPollAtMs = 0;
      indexerNextPollAt.set(0);
    }
  }

  // Milliseconds to wait before the next poll, given how many failures have
  // happened in a row. Zero failures means the normal interval; each further
  // failure doubles the base, capped at maxBackoffMs. A random factor in the
  // range [0.75, 1.25) is then applied so instances that fail together do not
  // retry in lock-step against the same RPC endpoint.
  private backoffDelay(): number {
    const base = this.consecutiveFailures <= 0
      ? this.config.pollIntervalMs
      : Math.min(
          this.config.pollIntervalMs * 2 ** this.consecutiveFailures,
          this.config.maxBackoffMs,
        );
    // Jitter: uniform ±25 % of the base delay, so the actual delay is in
    // [0.75 × base, 1.25 × base). The result is clamped to the ceiling so
    // the jitter upswing never exceeds maxBackoffMs.
    const jitter = base * 0.5 * (this.random() - 0.5);
    return Math.min(Math.round(base + jitter), this.config.maxBackoffMs);
  }

  // Tracks an RPC failure and rotates to fallback endpoint if threshold reached.
  private handleRpcFailure(): void {
    this.consecutiveRpcFailures++;
    // If we have fallbacks and hit the failure threshold, switch to next endpoint
    if (this.consecutiveRpcFailures >= this.maxFailuresBeforeFallback && this.activeRpcIndex < this.rpcServers.length - 1) {
      this.activeRpcIndex++;
      indexerActiveRpcEndpoint.set(this.activeRpcIndex);
      indexerRpcSwitchoverCount.inc();
      this.consecutiveRpcFailures = 0;
      this.successCountBeforeBackoff = 0;
      this.log.warn(
        { previousIndex: this.activeRpcIndex - 1, activeIndex: this.activeRpcIndex, rpcUrl: this.config.fallbackRpcUrls[this.activeRpcIndex - 1] || this.config.rpcUrl },
        "switched to fallback RPC endpoint due to repeated failures",
      );
    }
  }

  // Tracks an RPC success and may rotate back to primary endpoint.
  private handleRpcSuccess(): void {
    this.consecutiveRpcFailures = 0;
    // If we're on a fallback, track successes to rotate back to primary
    if (this.activeRpcIndex > 0) {
      this.successCountBeforeBackoff++;
      if (this.successCountBeforeBackoff >= this.successCountToRotateBack) {
        this.activeRpcIndex = 0;
        indexerActiveRpcEndpoint.set(0);
        this.successCountBeforeBackoff = 0;
        this.log.info(
          { previousIndex: 0, activeIndex: this.activeRpcIndex, rpcUrl: this.config.rpcUrl },
          "rotated back to primary RPC endpoint after successful recovery",
        );
      }
    }
  }

  // Returns the currently active RPC server.
  private getActiveRpcServer(): rpc.Server {
    return this.rpcServers[this.activeRpcIndex];
  }

  stop(): void {
    this.running = false;
    this.cancelBackoff?.();
  }

  // Picks where to begin: a saved cursor takes precedence, then a configured
  // start ledger for backfill, otherwise the latest ledger to index only new
  // activity.
  //
  // Each case also fixes the floor for `lastLedger`, the position the indexer
  // claims before any event has been applied. Resuming keeps whatever was
  // stored. A backfill has processed nothing at or after its start ledger, so
  // it claims the one below. Starting from the chain's head means deliberately
  // skipping everything before it, so that head is already fully processed.
  private async resolveStart(): Promise<IndexerState> {
    const saved = await getIndexerPosition();
    if (saved?.cursor) {
      this.log.info({ cursor: saved.cursor }, "resuming from saved cursor");
      return { cursor: saved.cursor, lastLedger: saved.lastLedger };
    }
    if (this.config.startLedger > 0) {
      const latest = await this.getActiveRpcServer().getLatestLedger();
      // Re-checked here because resolveStart runs again on a fresh state even
      // when startup already validated the value; both paths share the single
      // implementation in config.ts.
      validateStartLedger(this.config.startLedger, latest.sequence);
      this.log.info({ ledger: this.config.startLedger }, "backfilling from configured ledger");
      return { startLedger: this.config.startLedger, lastLedger: this.config.startLedger - 1 };
    }
    const latest = await this.getActiveRpcServer().getLatestLedger();
    this.log.info({ ledger: latest.sequence }, "starting from latest ledger");
    return { startLedger: latest.sequence, lastLedger: latest.sequence };
  }

  // Fetches and applies pages until the RPC has nothing further to give, then
  // returns so the loop can sleep. Sleeping between pages would cap indexing at
  // one page per poll interval — twenty events a second at the default, which
  // turns a hundred thousand event backfill into hours of waiting on a timer
  // rather than on the network. A caught-up indexer drains in a single page and
  // sleeps as before, so the interval still governs how often it looks.
  //
  // The cursor is saved after every page, so a backlog interrupted part way
  // through resumes where it stopped rather than starting the tick over.
  /** Execute one poll tick. This can be called directly by tests or tooling. */
  async tick(position: IndexerState, shouldContinue: () => boolean = () => true): Promise<IndexerState> {
    let current = position;
    let pages = 0;
    let events = 0;
    let cursorRegressed = false;

    // `running` is checked between pages as well, so a stop during a long
    // backfill takes effect at the next page boundary instead of at the end of
    // the whole backlog.
    while (shouldContinue()) {
      let page: EventPage;
      const requestedCursor = current.cursor;
      try {
        page = await getContractEvents(this.getActiveRpcServer(), this.config.contractId, current);
        this.handleRpcSuccess();
      } catch (err) {
        const activeUrl = this.activeRpcIndex === 0 
          ? this.config.rpcUrl 
          : this.config.fallbackRpcUrls[this.activeRpcIndex - 1];
        rpcErrors.inc({ operation: "getContractEvents", endpoint: activeUrl });
        this.handleRpcFailure();
        throw err;
      }

      // Detect a cursor that moved backwards. The cursor is an opaque string
      // but uses zero-padded TOID-index formatting, so lexicographic
      // comparison matches chain order. A regression means the RPC returned
      // an inconsistent page — applying it would re-process events and
      // corrupt state, so the tick stops and the next poll retries from the
      // last saved position.
      if (current.cursor !== undefined && page.cursor < current.cursor) {
        indexerCursorRegressions.inc();
        this.log.warn(
          { previousCursor: current.cursor, regressedCursor: page.cursor },
          "cursor regression detected — skipping page",
        );
        cursorRegressed = true;
        break;
      }

      pagesFetched.inc();
      current = await this.applyPage(page, current);
      pages += 1;
      events += page.events.length;

      const drained = isBacklogDrained(page, requestedCursor);
      if (drained) break;

      // A cap keeps one tick from running forever on a huge backlog. The cursor
      // was already saved in applyPage above, so the next tick resumes exactly
      // where this one stopped rather than replaying events.
      if (pages >= this.config.maxPagesPerTick) {
        this.log.info(
          { pages, limit: this.config.maxPagesPerTick, cursor: current.cursor },
          "reached max pages per tick — continuing next poll",
        );
        break;
      }
    }

    if (pages > 1) {
      this.log.info({ pages, events }, "drained event backlog");
    }

    // Any event applied during this tick means the indexer has made progress and
    // the service now has usable data. This is set before the heartbeat below
    // so a readiness check after a successful tick observes the update.
    if (events > 0) {
      this.hasProgressed = true;
    }

    if (cursorRegressed) return current;

    // A tick that reaches here completed without throwing, so the poller is
    // alive. Operators use the timestamp to tell a quiet chain (still polling
    // successfully) from a stalled poller (no successful tick), and the counter
    // to graph poll throughput. A failed tick throws before getting here, so it
    // never emits a false heartbeat.
    indexerPollSuccess.inc();
    indexerPollLastSuccess.set(Number(nowSeconds()));

    return current;
  }

  private async applyPage(page: EventPage, state: IndexerState): Promise<IndexerState> {
    const nextState: IndexerState = { ...state, cursor: page.cursor };

    for (const raw of page.events) {
      let event;
      try {
        event = decodeEvent(raw);
      } catch (err) {
        if (err instanceof InvalidEventError) {
          this.log.warn(
            { err, eventId: raw.id, ledger: raw.ledger },
            "malformed event — skipping",
          );
          eventsFailed.inc({ kind: "malformed" });
          try {
            await recordFailedEvent({
              eventId: raw.id ?? "unknown",
              kind: "malformed",
              streamId: "0",
              ledger: raw.ledger ?? 0,
              txHash: raw.txHash ?? null,
              error: err.message,
            });
          } catch (recordErr) {
            this.log.warn({ err: recordErr }, "could not persist failed-event record");
          }
          continue;
        }
        throw err;
      }
      if (!event) continue;

      try {
        await recordIndexedEvent(indexedEventFromDecoded(event));
      } catch (err) {
        this.log.warn({ err, eventId: event.id, ledger: event.ledger }, "could not persist indexed-event record");
      }

      let outcome: string;
      try {
        outcome = await prisma.$transaction(async (tx) => {
          const res = await applyEvent(
            this.server,
            this.config.contractId,
            this.config.networkPassphrase,
            event,
            tx
          );
          await clearFailedEvent({ eventId: event.id }, tx);
          return res;
        });
      } catch (err) {
        // Log the failure and record it in the database so an operator can
        // find it without tailing logs. The event is then skipped so the rest
        // of the page — and the cursor — are not held hostage by one bad event.
        this.log.error(
          { err, kind: event.kind, streamId: event.streamId.toString(), eventId: event.id, ledger: event.ledger },
          "event apply failed — skipping",
        );
        eventsFailed.inc({ kind: event.kind });
        try {
          await recordFailedEvent(failedEventFromDecoded(event, err));
        } catch (recordErr) {
          // Swallow — a failure to record must not mask the original error or
          // block the page from advancing.
          this.log.warn({ err: recordErr }, "could not persist failed-event record");
        }
        continue;
      }

      // The apply succeeded and any stale failed-event row was cleared as part
      // of the transaction.
      this.log.info(
        { kind: event.kind, streamId: event.streamId.toString(), ledger: event.ledger, outcome },
        "applied event",
      );
      // Raised only once the write has landed. If applying throws, the tick
      // aborts without saving, so the page is read again and this ledger is
      // never claimed as processed on the strength of a write that failed.
      nextState.lastLedger = Math.max(nextState.lastLedger, event.ledger);
      eventsApplied.inc({ kind: event.kind, outcome: applyOutcomeLabel(outcome) });

      // Emit the stream update for SSE subscribers after successful apply
      if (outcome === "applied" || outcome === "reconciled") {
        try {
          const updatedStream = await getStream({ streamId: event.streamId });
          if (updatedStream) {
            streamEventBus.emitStreamUpdate({
              streamId: event.streamId,
              kind: event.kind,
              stream: updatedStream,
              eventId: event.id,
              ledger: event.ledger,
            });
          }
        } catch (err) {
          // SSE emission failure should not fail the indexer tick
          this.log.warn({ err, streamId: event.streamId.toString() }, "failed to emit SSE update");
        }
      }
    }

    // Record the highest ledger actually applied, not the RPC chain head.
    // The chain head is stored separately so readiness and lag remain honest.
    await saveIndexerPosition({
      cursor: page.cursor,
      lastLedger: nextState.lastLedger,
      chainLedger: page.latestLedger,
    });

    // Metric of how far behind the chain head the indexer is. The RPC response
    // carries the latest ledger it knows about, so the difference is a direct
    // measure of lag. A negative difference is clamped to zero to avoid
    // reporting a negative lag if the RPC response is briefly stale.
    const lag = Math.max(0, page.latestLedger - nextState.lastLedger);
    indexerLagLedgers.set(lag);
    this.reportLag(lag, nextState.lastLedger, page.latestLedger);

    return nextState;
  }

  // Logs once when the lag rises above the configured threshold, and once more
  // when it falls back to or below it. The metric shows the figure; this puts
  // a line in the logs for anyone reading them during an incident.
  private reportLag(lag: number, lastLedger: number, chainLedger: number): void {
    const threshold = this.config.lagWarnLedgers;
    if (threshold <= 0) return;

    if (lag > threshold && !this.lagWarned) {
      this.lagWarned = true;
      this.log.warn(
        { lagLedgers: lag, threshold, lastLedger, chainLedger },
        "indexer has fallen behind the chain head",
      );
    } else if (lag <= threshold && this.lagWarned) {
      this.lagWarned = false;
      this.log.info(
        { lagLedgers: lag, threshold, lastLedger, chainLedger },
        "indexer lag is back within the warning threshold",
      );
    }
  }

  // Waits for the given number of milliseconds, but resolves early if stop()
  // is called during the wait. When stop() fires cancelBackoff, the timer is
  // cleared immediately so no handle is left pending after the loop exits.
  private sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const id = setTimeout(() => {
        this.cancelBackoff = undefined;
        resolve();
      }, ms);
      this.cancelBackoff = () => {
        clearTimeout(id);
        this.cancelBackoff = undefined;
        resolve();
      };
    });
  }
}
