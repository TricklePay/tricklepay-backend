import { EventEmitter } from "node:events";
import type { Stream } from "@prisma/client";

import type { StreamEvent } from "./chain/events.js";

import { MAX_SSE_CONNECTIONS } from "./lib/sse-limits.js";

export type StreamUpdateKind = Extract<StreamEvent["kind"], "created" | "withdrawn" | "cancelled">;

/** Event payload emitted when a stream state transition is persisted. */
export interface StreamUpdateEvent {
  streamId: bigint;
  kind: StreamEvent["kind"];
  stream: Stream;
  eventId: string;
  ledger: number;
}

export type StreamUpdateHandler = (update: StreamUpdateEvent) => void;

const ALL_STREAMS_CHANNEL = "stream:*" as const;

function streamChannel(streamId: bigint): string {
  return `stream:${streamId.toString()}`;
}

export interface BusLogger {
  warn(obj: { err: unknown; streamId?: string }, msg: string): void;
}

/**
 * Global event bus for stream updates.
 * The poller emits events here after successfully applying them,
 * and SSE endpoints subscribe to receive updates for specific streams.
 */
export class StreamEventBus extends EventEmitter {
  private readonly log: BusLogger | undefined;

  constructor(maxListeners = MAX_SSE_CONNECTIONS, log?: BusLogger) {
    super();
    this.setMaxListeners(maxListeners);
    this.log = log;
  }

  /**
   * Emit a stream update after an event has been successfully applied.
   * Each listener is called in its own try/catch so a throwing listener
   * is isolated: it is caught and logged, and the remaining listeners
   * (on both the stream channel and the wildcard channel) still run.
   * This method never throws.
   */
  emitStreamUpdate(update: StreamUpdateEvent): boolean {
    const channel = streamChannel(update.streamId);
    const streamListeners = this.rawListeners(channel) as StreamUpdateHandler[];
    const globalListeners = this.rawListeners(ALL_STREAMS_CHANNEL) as StreamUpdateHandler[];

    for (const listener of streamListeners) {
      try {
        listener(update);
      } catch (err) {
        this.log?.warn(
          { err, streamId: update.streamId.toString() },
          "stream update listener threw — skipping",
        );
      }
    }

    for (const listener of globalListeners) {
      try {
        listener(update);
      } catch (err) {
        this.log?.warn(
          { err, streamId: update.streamId.toString() },
          "stream update wildcard listener threw — skipping",
        );
      }
    }

    return streamListeners.length > 0 || globalListeners.length > 0;
  }

  /** Subscribe to updates for a specific stream; returns an idempotent unsubscribe function. */
  onStreamUpdate(streamId: bigint, handler: StreamUpdateHandler): () => void {
    const channel = streamChannel(streamId);
    this.on(channel, handler);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.off(channel, handler);
    };
  }

  /** Subscribe to all stream updates; returns an idempotent unsubscribe function. */
  onAnyStreamUpdate(handler: StreamUpdateHandler): () => void {
    this.on(ALL_STREAMS_CHANNEL, handler);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.off(ALL_STREAMS_CHANNEL, handler);
    };
  }

  /** Number of active listeners subscribed to a single stream channel. */
  streamListenerCount(streamId: bigint): number {
    return this.listenerCount(streamChannel(streamId));
  }

  /** Number of active listeners subscribed to the global `stream:*` channel. */
  anyStreamListenerCount(): number {
    return this.listenerCount(ALL_STREAMS_CHANNEL);
  }
}

export const streamEventBus = new StreamEventBus();
