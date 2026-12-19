// Totals a set of streams for GET /accounts/:address/summary.

import type { Stream } from "@prisma/client";

import { vestedAmount, withdrawableAmount } from "./vesting.js";

export interface AccountStreamSummary {
  count: number;
  totalAmount: string;
  total: string;
  withdrawn: string;
  vested: string;
  withdrawable: string;
}

function toNonNegativeBigInt(value: unknown, fieldName: string): bigint {
  if (typeof value === "bigint") {
    if (value < 0n) {
      throw new RangeError(`${fieldName} must be non-negative, received ${value.toString()}`);
    }
    return value;
  }

  if (typeof value === "number" || typeof value === "string" || (typeof value === "object" && value !== null && "toString" in value)) {
    const raw = typeof value === "string" ? value.trim() : value.toString();
    const parsed = BigInt(raw);
    if (parsed < 0n) {
      throw new RangeError(`${fieldName} must be non-negative, received ${parsed.toString()}`);
    }
    return parsed;
  }

  throw new TypeError(`${fieldName} cannot be converted to bigint`);
}

export function summarizeAccountStreams(
  streams: readonly Stream[],
  now: bigint,
): AccountStreamSummary {
  if (!Array.isArray(streams)) {
    throw new TypeError("streams must be an array");
  }
  if (typeof now !== "bigint" || now < 0n) {
    throw new RangeError("now must be a non-negative bigint");
  }

  let totalAmount = 0n;
  let withdrawn = 0n;
  let vested = 0n;
  let withdrawable = 0n;

  for (const stream of streams) {
    const streamTotal = toNonNegativeBigInt(stream.totalAmount, "stream.totalAmount");
    const streamWithdrawn = toNonNegativeBigInt(stream.withdrawn, "stream.withdrawn");
    const streamVested = stream.cancelled
      ? streamTotal
      : vestedAmount(
          streamTotal,
          stream.startTime,
          stream.endTime,
          stream.cliffTime,
          now,
        );
    const streamWithdrawable = withdrawableAmount(streamVested, streamWithdrawn);

    totalAmount += streamTotal;
    withdrawn += streamWithdrawn;
    vested += streamVested;
    withdrawable += streamWithdrawable;
  }

  const totalAmountStr = totalAmount.toString();

  return {
    count: streams.length,
    totalAmount: totalAmountStr,
    total: totalAmountStr,
    withdrawn: withdrawn.toString(),
    vested: vested.toString(),
    withdrawable: withdrawable.toString(),
  };
}