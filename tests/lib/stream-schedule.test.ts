import type { Stream } from "@prisma/client";

import { describe, expect, it } from "vitest";

import {
  computeSchedulePoints,
  DEFAULT_SCHEDULE_POINTS,
  MAX_SCHEDULE_POINTS,
  MIN_SCHEDULE_POINTS,
} from "../../src/lib/stream-schedule.js";

function makeStream(overrides: Partial<Record<keyof Stream, unknown>> = {}): Stream {
  return {
    streamId: 42n,
    sender: "GSENDER",
    recipient: "GRECIPIENT",
    token: "CTOKEN",
    totalAmount: 1_000n,
    withdrawn: 0n,
    startTime: 1_000n,
    endTime: 2_000n,
    cliffTime: 1_000n,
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
    ...overrides,
  } as unknown as Stream;
}

const MAX_INT128 = 170141183460469231731687303715884105727n;

describe("computeSchedulePoints", () => {
  it("samples a linear curve for a pending stream", () => {
    const points = computeSchedulePoints(
      makeStream({
        totalAmount: 1_000n,
        startTime: 2_000_000_000n,
        endTime: 2_000_003_600n,
        cliffTime: 2_000_000_000n,
      }),
      5,
    );

    expect(points).toEqual([
      { time: "2000000000", amount: "0", vested: "0" },
      { time: "2000000900", amount: "250", vested: "250" },
      { time: "2000001800", amount: "500", vested: "500" },
      { time: "2000002700", amount: "750", vested: "750" },
      { time: "2000003600", amount: "1000", vested: "1000" },
    ]);
  });

  it("samples the full future curve for a streaming stream", () => {
    const points = computeSchedulePoints(
      makeStream({
        totalAmount: 900n,
        startTime: 1_000n,
        endTime: 4_000n,
        cliffTime: 1_000n,
      }),
      4,
    );

    expect(points).toEqual([
      { time: "1000", amount: "0", vested: "0" },
      { time: "2000", amount: "300", vested: "300" },
      { time: "3000", amount: "600", vested: "600" },
      { time: "4000", amount: "900", vested: "900" },
    ]);
  });

  it("samples the complete curve for a completed stream", () => {
    const points = computeSchedulePoints(
      makeStream({
        totalAmount: 1_200n,
        startTime: 100n,
        endTime: 400n,
        cliffTime: 100n,
      }),
      4,
    );

    expect(points).toEqual([
      { time: "100", amount: "0", vested: "0" },
      { time: "200", amount: "400", vested: "400" },
      { time: "300", amount: "800", vested: "800" },
      { time: "400", amount: "1200", vested: "1200" },
    ]);
  });

  it("stops at the frozen end time and total of a cancelled stream", () => {
    // Cancelling rewrites totalAmount to the vested amount and endTime to the
    // cancellation moment; the schedule must not emit points beyond that.
    const points = computeSchedulePoints(
      makeStream({
        totalAmount: 400n,
        startTime: 1_000n,
        endTime: 1_400n,
        cliffTime: 1_000n,
        cancelled: true,
      }),
      3,
    );

    expect(points).toEqual([
      { time: "1000", amount: "0", vested: "0" },
      { time: "1200", amount: "200", vested: "200" },
      { time: "1400", amount: "400", vested: "400" },
    ]);
    expect(points.some((point) => BigInt(point.time) > 1_400n)).toBe(false);
  });

  it("handles a stream with no cliff", () => {
    const points = computeSchedulePoints(
      makeStream({
        totalAmount: 1_000n,
        startTime: 1_000n,
        endTime: 2_000n,
        cliffTime: 1_000n,
      }),
      3,
    );

    expect(points).toEqual([
      { time: "1000", amount: "0", vested: "0" },
      { time: "1500", amount: "500", vested: "500" },
      { time: "2000", amount: "1000", vested: "1000" },
    ]);
  });

  it("releases everything at the end when the cliff is at the end", () => {
    const points = computeSchedulePoints(
      makeStream({
        totalAmount: 1_000n,
        startTime: 1_000n,
        endTime: 2_000n,
        cliffTime: 2_000n,
      }),
      5,
    );

    expect(points).toEqual([
      { time: "1000", amount: "0", vested: "0" },
      { time: "1250", amount: "0", vested: "0" },
      { time: "1500", amount: "0", vested: "0" },
      { time: "1750", amount: "0", vested: "0" },
      { time: "2000", amount: "1000", vested: "1000" },
    ]);
  });

  it("includes the cliff timestamp and shows the vesting step", () => {
    const points = computeSchedulePoints(
      makeStream({
        totalAmount: 1_000n,
        startTime: 0n,
        endTime: 1_000n,
        cliffTime: 600n,
      }),
      5,
    );

    expect(points).toEqual([
      { time: "0", amount: "0", vested: "0" },
      { time: "250", amount: "0", vested: "0" },
      { time: "600", amount: "600", vested: "600" },
      { time: "750", amount: "750", vested: "750" },
      { time: "1000", amount: "1000", vested: "1000" },
    ]);
  });

  it("keeps large uint128 amounts exact", () => {
    const points = computeSchedulePoints(
      makeStream({
        totalAmount: MAX_INT128,
        startTime: 0n,
        endTime: 3n,
        cliffTime: 0n,
      }),
      3,
    );

    expect(points).toEqual([
      { time: "0", amount: "0", vested: "0" },
      {
        time: "1",
        amount: "56713727820156410577229101238628035242",
        vested: "56713727820156410577229101238628035242",
      },
      {
        time: "3",
        amount: "170141183460469231731687303715884105727",
        vested: "170141183460469231731687303715884105727",
      },
    ]);
    expect(points.every((point) => typeof point.vested === "string")).toBe(true);
    expect(points.every((point) => point.amount === point.vested)).toBe(true);
  });

  it("defaults to and clamps the requested point count", () => {
    expect(computeSchedulePoints(makeStream())).toHaveLength(DEFAULT_SCHEDULE_POINTS);
    expect(computeSchedulePoints(makeStream(), MIN_SCHEDULE_POINTS)).toHaveLength(
      MIN_SCHEDULE_POINTS,
    );
    expect(computeSchedulePoints(makeStream(), 1)).toHaveLength(MIN_SCHEDULE_POINTS);
    expect(computeSchedulePoints(makeStream(), 500)).toHaveLength(MAX_SCHEDULE_POINTS);
  });

  it("rejects invalid point counts and negative totals", () => {
    expect(() => computeSchedulePoints(makeStream(), 1.5)).toThrow(TypeError);
    expect(() => computeSchedulePoints(makeStream(), Number.NaN)).toThrow(TypeError);
    expect(() => computeSchedulePoints(makeStream({ totalAmount: -1n }))).toThrow(RangeError);
  });
});
