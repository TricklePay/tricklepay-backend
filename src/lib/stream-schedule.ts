// Samples a stream's vesting curve into points for GET /streams/:id/schedule.

import type { Stream } from "@prisma/client";

import { vestedAmount } from "./vesting.js";

export const DEFAULT_SCHEDULE_POINTS = 50;
export const MIN_SCHEDULE_POINTS = 2;
export const MAX_SCHEDULE_POINTS = 100;

export interface SchedulePoint {
  time: string;
  amount: string;
  vested: string;
}

function toBigInt(value: unknown, fieldName: string): bigint {
  if (typeof value === "bigint") {
    return value;
  }
  if (
    typeof value === "number" ||
    typeof value === "string" ||
    (typeof value === "object" && value !== null && "toString" in value)
  ) {
    const raw = typeof value === "string" ? value.trim() : value.toString();
    return BigInt(raw);
  }
  throw new TypeError(`${fieldName} cannot be converted to bigint`);
}

function normalizePointCount(targetPoints: unknown): number {
  if (typeof targetPoints === "boolean" || typeof targetPoints !== "number" || !Number.isInteger(targetPoints)) {
    throw new TypeError("targetPoints must be an integer");
  }
  return Math.max(MIN_SCHEDULE_POINTS, Math.min(targetPoints, MAX_SCHEDULE_POINTS));
}

function formatSchedulePoint(time: bigint, vested: bigint): SchedulePoint {
  const vestedStr = vested.toString();
  return {
    time: time.toString(),
    amount: vestedStr,
    vested: vestedStr,
  };
}

export function computeSchedulePoints(
  stream: Stream,
  targetPoints: number = DEFAULT_SCHEDULE_POINTS,
): SchedulePoint[] {
  const count = normalizePointCount(targetPoints);
  const startTime = stream.startTime;
  const endTime = stream.endTime;
  const cliffTime = stream.cliffTime;
  const total = toBigInt(stream.totalAmount, "stream.totalAmount");

  if (total < 0n) {
    throw new RangeError("stream.totalAmount must be non-negative");
  }

  if (endTime <= startTime) {
    const v = vestedAmount(total, startTime, endTime, cliffTime, startTime);
    return [formatSchedulePoint(startTime, v)];
  }

  const duration = endTime - startTime;
  const denominator = BigInt(count - 1);
  const hasCliff = cliffTime > startTime && cliffTime < endTime;

  const candidateTimes = new Set<bigint>();
  for (let i = 0; i < count; i++) {
    const t = startTime + (duration * BigInt(i)) / denominator;
    candidateTimes.add(t);
  }

  if (hasCliff && !candidateTimes.has(cliffTime)) {
    let closest: bigint | null = null;
    let minDiff: bigint | null = null;

    for (const t of candidateTimes) {
      if (t === startTime || t === endTime) continue;
      const diff = t > cliffTime ? t - cliffTime : cliffTime - t;
      if (minDiff === null || diff < minDiff) {
        minDiff = diff;
        closest = t;
      }
    }

    if (closest !== null) {
      candidateTimes.delete(closest);
    }
    candidateTimes.add(cliffTime);
  }

  const sortedTimes = Array.from(candidateTimes).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  return sortedTimes.map((t) => {
    const v = vestedAmount(total, startTime, endTime, cliffTime, t);
    return formatSchedulePoint(t, v);
  });
}