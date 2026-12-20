import type { Stream } from "@prisma/client";

import { describe, expect, it, vi } from "vitest";

import { StreamEventBus, type StreamUpdateEvent } from "../src/event-bus.js";
import { MAX_SSE_CONNECTIONS } from "../src/lib/sse-limits.js";

function makeStream(streamId: bigint): Stream {
  return {
    streamId,
    sender: "GSENDER",
    recipient: "GRECIPIENT",
    token: "CTOKEN",
    totalAmount: 1000n,
    withdrawn: 0n,
    startTime: 1n,
    endTime: 2n,
    cliffTime: 1n,
    cancelled: false,
    createdLedger: 1,
    updatedLedger: 1,
    cancelledAt: null,
    recipientAmount: 0n,
    chainCreatedAt: null,
    reference: null,
    lastEventId: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  } as unknown as Stream;
}

function makeUpdate(streamId: bigint, kind: StreamUpdateEvent["kind"] = "withdrawn"): StreamUpdateEvent {
  return {
    streamId,
    kind,
    stream: makeStream(streamId),
    eventId: `event-${streamId}`,
    ledger: 123,
  };
}

describe("StreamEventBus", () => {
  it("delivers updates only to the matching stream channel", () => {
    const bus = new StreamEventBus();
    const on42 = vi.fn();
    const on43 = vi.fn();

    bus.onStreamUpdate(42n, on42);
    bus.onStreamUpdate(43n, on43);

    const update = makeUpdate(42n);
    expect(bus.emitStreamUpdate(update)).toBe(true);

    expect(on42).toHaveBeenCalledTimes(1);
    expect(on42).toHaveBeenCalledWith(update);
    expect(on43).not.toHaveBeenCalled();
  });

  it("delivers updates to wildcard listeners and still routes to the stream channel", () => {
    const bus = new StreamEventBus();
    const on42 = vi.fn();
    const onAny = vi.fn();

    bus.onStreamUpdate(42n, on42);
    bus.onAnyStreamUpdate(onAny);

    const first = makeUpdate(42n, "withdrawn");
    const second = makeUpdate(99n, "cancelled");

    expect(bus.emitStreamUpdate(first)).toBe(true);
    expect(bus.emitStreamUpdate(second)).toBe(true);

    expect(on42).toHaveBeenCalledTimes(1);
    expect(on42).toHaveBeenCalledWith(first);
    expect(onAny).toHaveBeenNthCalledWith(1, first);
    expect(onAny).toHaveBeenNthCalledWith(2, second);
  });

  it("returns false when no listener is subscribed", () => {
    const bus = new StreamEventBus();
    expect(bus.emitStreamUpdate(makeUpdate(42n))).toBe(false);
  });

  it("stops delivery after unsubscribe without affecting other listeners", () => {
    const bus = new StreamEventBus();
    const first = vi.fn();
    const second = vi.fn();

    const unsubscribeFirst = bus.onStreamUpdate(42n, first);
    bus.onStreamUpdate(42n, second);
    expect(bus.streamListenerCount(42n)).toBe(2);

    unsubscribeFirst();
    unsubscribeFirst();
    expect(bus.streamListenerCount(42n)).toBe(1);

    const update = makeUpdate(42n);
    bus.emitStreamUpdate(update);

    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledWith(update);
  });

  it("stops wildcard delivery after unsubscribe", () => {
    const bus = new StreamEventBus();
    const handler = vi.fn();

    const unsubscribe = bus.onAnyStreamUpdate(handler);
    expect(bus.anyStreamListenerCount()).toBe(1);

    unsubscribe();
    unsubscribe();
    expect(bus.anyStreamListenerCount()).toBe(0);

    bus.emitStreamUpdate(makeUpdate(42n));
    expect(handler).not.toHaveBeenCalled();
  });

  it("routes stream ids above 2^53 without losing precision", () => {
    const bus = new StreamEventBus();
    const high = 9007199254740993n;
    const adjacent = 9007199254740992n;
    const onHigh = vi.fn();
    const onAdjacent = vi.fn();

    bus.onStreamUpdate(high, onHigh);
    bus.onStreamUpdate(adjacent, onAdjacent);

    const update = makeUpdate(high);
    bus.emitStreamUpdate(update);

    expect(onHigh).toHaveBeenCalledTimes(1);
    expect(onHigh).toHaveBeenCalledWith(update);
    expect(onAdjacent).not.toHaveBeenCalled();
    expect(bus.streamListenerCount(high)).toBe(1);
  });

  it("rejects the uint64 max id accurately", () => {
    const bus = new StreamEventBus();
    const max = 18446744073709551615n;
    const other = 18446744073709551614n;
    const onMax = vi.fn();
    const onOther = vi.fn();

    bus.onStreamUpdate(max, onMax);
    bus.onStreamUpdate(other, onOther);

    bus.emitStreamUpdate(makeUpdate(max));

    expect(onMax).toHaveBeenCalledTimes(1);
    expect(onOther).not.toHaveBeenCalled();
  });

  it("defaults its listener limit to the SSE connection cap", () => {
    const bus = new StreamEventBus();
    expect(bus.getMaxListeners()).toBe(MAX_SSE_CONNECTIONS);
  });

  it("isolates a throwing stream listener — others still run and emitStreamUpdate does not throw", () => {
    const bus = new StreamEventBus();
    const thrower = vi.fn().mockImplementation(() => { throw new Error("listener boom"); });
    const after = vi.fn();

    bus.onStreamUpdate(42n, thrower);
    bus.onStreamUpdate(42n, after);

    const update = makeUpdate(42n);
    expect(() => bus.emitStreamUpdate(update)).not.toThrow();

    expect(thrower).toHaveBeenCalledTimes(1);
    expect(after).toHaveBeenCalledTimes(1);
    expect(after).toHaveBeenCalledWith(update);
  });

  it("isolates a throwing wildcard listener — others still run and emitStreamUpdate does not throw", () => {
    const bus = new StreamEventBus();
    const thrower = vi.fn().mockImplementation(() => { throw new Error("wildcard boom"); });
    const afterStream = vi.fn();
    const afterWildcard = vi.fn();

    bus.onStreamUpdate(42n, afterStream);
    bus.onAnyStreamUpdate(thrower);
    bus.onAnyStreamUpdate(afterWildcard);

    const update = makeUpdate(42n);
    expect(() => bus.emitStreamUpdate(update)).not.toThrow();

    expect(afterStream).toHaveBeenCalledTimes(1);
    expect(thrower).toHaveBeenCalledTimes(1);
    expect(afterWildcard).toHaveBeenCalledTimes(1);
    expect(afterWildcard).toHaveBeenCalledWith(update);
  });

  it("logs the error when a listener throws and a logger is provided", () => {
    const warn = vi.fn();
    const bus = new StreamEventBus(undefined, { warn });
    const thrower = vi.fn().mockImplementation(() => { throw new Error("logged boom"); });

    bus.onStreamUpdate(42n, thrower);
    bus.emitStreamUpdate(makeUpdate(42n));

    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0][0]).toMatchObject({ err: expect.any(Error), streamId: "42" });
  });

  it("does not warn for many viewers of one stream or the wildcard channel", async () => {
    const bus = new StreamEventBus();
    const warnings: Error[] = [];
    const onWarning = (warning: Error) => warnings.push(warning);
    process.on("warning", onWarning);

    try {
      const handlers = Array.from({ length: 25 }, () => vi.fn());
      const wildcardHandlers = Array.from({ length: 25 }, () => vi.fn());
      const streamUnsubscribes = handlers.map((handler) => bus.onStreamUpdate(42n, handler));
      const wildcardUnsubscribes = wildcardHandlers.map((handler) =>
        bus.onAnyStreamUpdate(handler),
      );

      bus.emitStreamUpdate(makeUpdate(42n));
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(warnings.filter((warning) => warning.name === "MaxListenersExceededWarning")).toEqual(
        [],
      );
      expect(bus.streamListenerCount(42n)).toBe(handlers.length);
      expect(bus.anyStreamListenerCount()).toBe(wildcardHandlers.length);
      for (const handler of handlers) expect(handler).toHaveBeenCalledTimes(1);
      for (const handler of wildcardHandlers) expect(handler).toHaveBeenCalledTimes(1);

      for (const unsubscribe of streamUnsubscribes) unsubscribe();
      for (const unsubscribe of wildcardUnsubscribes) unsubscribe();
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(bus.streamListenerCount(42n)).toBe(0);
      expect(bus.anyStreamListenerCount()).toBe(0);
      expect(warnings.filter((warning) => warning.name === "MaxListenersExceededWarning")).toEqual(
        [],
      );
    } finally {
      process.off("warning", onWarning);
    }
  });
});
