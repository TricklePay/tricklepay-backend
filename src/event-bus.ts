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

/**
 * Global event bus for stream updates.
 * The poller emits events here after successfully applying them,
 * and SSE endpoints subscribe to receive updates for specific streams.
 */
export class StreamEventBus extends EventEmitter {
  constructor(maxListeners = MAX_SSE_CONNECTIONS) {
    super();
    this.setMaxListeners(maxListeners);
  }

  /** Emit a stream update after an event has been successfully applied. */
  emitStreamUpdate(update: StreamUpdateEvent): boolean {
    const channel = streamChannel(update.streamId);
    const hadStreamListeners = this.emit(channel, update);
    const hadGlobalListeners = this.emit(ALL_STREAMS_CHANNEL, update);
    return hadStreamListeners || hadGlobalListeners;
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
