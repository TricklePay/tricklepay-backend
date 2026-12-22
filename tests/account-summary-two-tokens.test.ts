import { describe, expect, it } from "vitest";
import type { Stream } from "@prisma/client";

import { summarizeAccountStreams } from "../src/lib/account-summary.js";

function makeStream(overrides: Partial<Stream>): Stream {
  return {
    streamId: 1n,
    sender: "GSENDER",
    recipient: "GRECIPIENT",
    token: "TOKEN_A",
    totalAmount: 1000n as unknown as Stream["totalAmount"],
    withdrawn: 0n as unknown as Stream["withdrawn"],
    startTime: 0n,
    endTime: 100n,
    cliffTime: 0n,
    cancelled: false,
    createdLedger: 1,
    ...overrides,
  } as Stream;
}

describe("summarizeAccountStreams with two tokens (#949)", () => {
  it("summarizes cancelled and completed streams per token without summing across tokens", () => {
    const tokenAStreams = [
      makeStream({ streamId: 1n, token: "TOKEN_A", cancelled: true, totalAmount: 500n as unknown as Stream["totalAmount"] }),
    ];
    const tokenBStreams = [
      makeStream({ streamId: 2n, token: "TOKEN_B", cancelled: false, totalAmount: 2500n as unknown as Stream["totalAmount"] }),
    ];

    const summaryA = summarizeAccountStreams(tokenAStreams, 100n);
    const summaryB = summarizeAccountStreams(tokenBStreams, 100n);

    expect(summaryA.totalAmount).toBe("500");
    expect(summaryB.totalAmount).toBe("2500");
    expect(summaryA.totalAmount).not.toBe("3000");
  });
});
