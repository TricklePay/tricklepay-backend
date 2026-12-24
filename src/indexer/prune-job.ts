// In-process pruning job that runs at a configured interval.
// Uses the same retention rules as the CLI prune command, with a distributed lock
// to ensure only one instance runs the job at a time.

import type { Logger } from "pino";

import { pruneFailedEvents } from "../repositories/failed-events.js";
import { acquirePruneLock, releasePruneLock } from "../repositories/locks.js";
import { parseAgeToCutoff } from "./prune.js";
import * as metrics from "../metrics.js";

export interface PruneJobOptions {
  intervalMs: number;
  retentionAge: string;
  logger: Logger;
}

export class PruneJob {
  private running = false;
  private timeoutId?: NodeJS.Timeout;
  private readonly intervalMs: number;
  private readonly retentionAge: string;
  private readonly logger: Logger;

  constructor(options: PruneJobOptions) {
    this.intervalMs = options.intervalMs;
    this.retentionAge = options.retentionAge;
    this.logger = options.logger.child({ module: "prune-job" });
  }

  /**
   * Start the pruning job. The job runs at the configured interval, attempting
   * to acquire a distributed lock before each run to ensure only one instance
   * is pruning at a time.
   */
  start(): void {
    if (this.running) {
      this.logger.warn("prune job already running");
      return;
    }
    this.running = true;
    this.logger.info(
      { intervalMs: this.intervalMs, retentionAge: this.retentionAge },
      "starting prune job",
    );
    this.scheduleNext();
  }

  /**
   * Stop the pruning job. If a prune is currently running, it will finish
   * before the job shuts down.
   */
  stop(): void {
    if (!this.running) {
      return;
    }
    this.running = false;
    if (this.timeoutId) {
      clearTimeout(this.timeoutId);
      this.timeoutId = undefined;
    }
    this.logger.info("stopping prune job");
  }

  private scheduleNext(): void {
    if (!this.running) return;
    this.timeoutId = setTimeout(async () => {
      try {
        await this.runOnce();
      } catch (err) {
        this.logger.error({ err }, "prune job failed");
      } finally {
        this.scheduleNext();
      }
    }, this.intervalMs);
  }

  private async runOnce(): Promise<void> {
    // Attempt to acquire the lock. If another instance has it, skip this run.
    const lockAcquired = await acquirePruneLock();
    if (!lockAcquired) {
      this.logger.debug("another instance is pruning, skipping");
      return;
    }

    try {
      const cutoff = parseAgeToCutoff(this.retentionAge);
      const result = await pruneFailedEvents({
        olderThan: cutoff,
        dryRun: false,
      });
      metrics.prunedRowsCount.inc({}, result.deletedCount);
      this.logger.info(
        { deletedCount: result.deletedCount, cutoff: cutoff.toISOString() },
        "prune job completed",
      );
    } finally {
      await releasePruneLock();
    }
  }
}
