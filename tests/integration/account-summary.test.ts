import { Prisma, PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { getAccountSummary } from "../../src/repositories/streams.js";

// Opt-in integration suite: exercises the raw SQL aggregation in
// getAccountSummary against PostgreSQL's numeric columns. Skipped when
// DATABASE_URL is absent so `npm test` stays network-free.
const url = process.env.DATABASE_URL;
const enabled = !!url;

const TOKEN_A = "CBFS2HT4TIHTMWA5ZND6FEC27BRRA4V6JWOD7JIIDZVSPVAM7EJ2LZS7";
const TOKEN_B = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const ACCOUNT = "GACCOUNTTESTACCOUNTSUMMARY000000000000000000000000000000";
const OTHER = "GACCOUNTTESTCOUNTERPARTY0000000000000000000000000000000";

const NOW = 5000n;
const STREAM_IDS = Array.from({ length: 8 }, (_, index) => 857_000_000n + BigInt(index));

let prisma: PrismaClient;

beforeAll(async () => {
  if (!enabled) return;
  prisma = new PrismaClient({ datasourceUrl: url });
  await prisma.stream.deleteMany({ where: { streamId: { in: STREAM_IDS } } });
  await prisma.stream.createMany({
    data: [
      // Incoming on token A: pending.
      {
        streamId: STREAM_IDS[0]!,
        sender: OTHER,
        recipient: ACCOUNT,
        token: TOKEN_A,
        totalAmount: new Prisma.Decimal("340282366920938463463374607431768211000"),
        withdrawn: new Prisma.Decimal(0),
        startTime: 6000n,
        endTime: 7000n,
        cliffTime: 6000n,
        cancelled: false,
        createdLedger: 1,
        updatedLedger: 1,
      },
      // Incoming on token A: streaming (50% elapsed).
      {
        streamId: STREAM_IDS[1]!,
        sender: OTHER,
        recipient: ACCOUNT,
        token: TOKEN_A,
        totalAmount: new Prisma.Decimal("340282366920938463463374607431768211452"),
        withdrawn: new Prisma.Decimal("85070591730234615865843651857942052863"),
        startTime: 4000n,
        endTime: 6000n,
        cliffTime: 4000n,
        cancelled: false,
        createdLedger: 1,
        updatedLedger: 1,
      },
      // Incoming on token B: completed.
      {
        streamId: STREAM_IDS[2]!,
        sender: OTHER,
        recipient: ACCOUNT,
        token: TOKEN_B,
        totalAmount: new Prisma.Decimal("340282366920938463463374607431768211400"),
        withdrawn: new Prisma.Decimal("170141183460469231731687303715884105700"),
        startTime: 1000n,
        endTime: 4000n,
        cliffTime: 1000n,
        cancelled: false,
        createdLedger: 1,
        updatedLedger: 1,
      },
      // Incoming on token B: cancelled with a frozen total.
      {
        streamId: STREAM_IDS[3]!,
        sender: OTHER,
        recipient: ACCOUNT,
        token: TOKEN_B,
        totalAmount: new Prisma.Decimal("340282366920938463463374607431768210452"),
        withdrawn: new Prisma.Decimal("170141183460469231731687303715884105226"),
        startTime: 3000n,
        endTime: 4500n,
        cliffTime: 3000n,
        cancelled: true,
        createdLedger: 1,
        updatedLedger: 1,
      },
      // Outgoing on token A: streaming.
      {
        streamId: STREAM_IDS[4]!,
        sender: ACCOUNT,
        recipient: OTHER,
        token: TOKEN_A,
        totalAmount: new Prisma.Decimal("340282366920938463463374607431768000000"),
        withdrawn: new Prisma.Decimal("85070591730234615865843651857942000000"),
        startTime: 4000n,
        endTime: 6000n,
        cliffTime: 4000n,
        cancelled: false,
        createdLedger: 1,
        updatedLedger: 1,
      },
      // Outgoing on token A: cancelled.
      {
        streamId: STREAM_IDS[5]!,
        sender: ACCOUNT,
        recipient: OTHER,
        token: TOKEN_A,
        totalAmount: new Prisma.Decimal("340282366920938463463374607431768210000"),
        withdrawn: new Prisma.Decimal("170141183460469231731687303715884105000"),
        startTime: 3000n,
        endTime: 4500n,
        cliffTime: 3000n,
        cancelled: true,
        createdLedger: 1,
        updatedLedger: 1,
      },
      // Outgoing on token B: pending.
      {
        streamId: STREAM_IDS[6]!,
        sender: ACCOUNT,
        recipient: OTHER,
        token: TOKEN_B,
        totalAmount: new Prisma.Decimal("340282366920938463463374607431768211448"),
        withdrawn: new Prisma.Decimal(0),
        startTime: 6000n,
        endTime: 7000n,
        cliffTime: 6000n,
        cancelled: false,
        createdLedger: 1,
        updatedLedger: 1,
      },
      // Outgoing on token B: completed.
      {
        streamId: STREAM_IDS[7]!,
        sender: ACCOUNT,
        recipient: OTHER,
        token: TOKEN_B,
        totalAmount: new Prisma.Decimal("340282366920938463463374607431768200000"),
        withdrawn: new Prisma.Decimal("170141183460469231731687303715884100000"),
        startTime: 1000n,
        endTime: 4000n,
        cliffTime: 1000n,
        cancelled: false,
        createdLedger: 1,
        updatedLedger: 1,
      },
    ],
  });
});

afterAll(async () => {
  if (!enabled) return;
  await prisma.stream.deleteMany({ where: { streamId: { in: STREAM_IDS } } });
  await prisma.$disconnect();
});

describe("account summary aggregation", () => {
  it("sums near-maximum amounts per token across all statuses in SQL", async () => {
    if (!enabled) return;

    const summary = await getAccountSummary(ACCOUNT, NOW);

    expect(summary).toEqual({
      incoming: {
        count: 4,
        byToken: {
          [TOKEN_A]: {
            totalAmount: "680564733841876926926749214863536422452",
            total: "680564733841876926926749214863536422452",
            withdrawn: "85070591730234615865843651857942052863",
            vested: "170141183460469231731687303715884105726",
            withdrawable: "85070591730234615865843651857942052863",
          },
          [TOKEN_B]: {
            totalAmount: "680564733841876926926749214863536421852",
            total: "680564733841876926926749214863536421852",
            withdrawn: "340282366920938463463374607431768210926",
            vested: "680564733841876926926749214863536421852",
            withdrawable: "340282366920938463463374607431768210926",
          },
        },
      },
      outgoing: {
        count: 4,
        byToken: {
          [TOKEN_A]: {
            totalAmount: "680564733841876926926749214863536210000",
            total: "680564733841876926926749214863536210000",
            withdrawn: "255211775190703847597530955573826105000",
            vested: "510423550381407695195061911147652210000",
            withdrawable: "255211775190703847597530955573826105000",
          },
          [TOKEN_B]: {
            totalAmount: "680564733841876926926749214863536411448",
            total: "680564733841876926926749214863536411448",
            withdrawn: "170141183460469231731687303715884100000",
            vested: "340282366920938463463374607431768200000",
            withdrawable: "170141183460469231731687303715884100000",
          },
        },
      },
    });
  });
});
