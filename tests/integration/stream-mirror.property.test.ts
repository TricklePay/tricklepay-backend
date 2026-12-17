import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { prisma } from "../../src/db.js";
import {
  applyCancellation,
  applyRecipientTransfer,
  applyTopUp,
  applyWithdrawal,
  insertStream,
} from "../../src/repositories/streams.js";
import { mapStreamResponse } from "../../src/lib/stream-view.js";

const enabled = !!process.env.DATABASE_URL;
const FIRST_STREAM_ID = 581_000_000n;
const SENDER = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const RECIPIENT = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const ALT_RECIPIENTS = [
  "GDQP2KPQGKIHYJGXNUIYOMHARUARCA7DJT5FO2FFOOUJ3B2N2M7T2M4K",
  "GCZST3XVCDTUJ76ZAV2HA72KYQM4Y46P6J724X7Y2I2P5K3B4O4V5M7X",
] as const;
const TOKEN = "CBFS2HT4TIHTMWA5ZND6FEC27BRRA4V6JWOD7JIIDZVSPVAM7EJ2LZS7";
const START = 1_700_000_000n;

/** Small seeded generator: failures are reproducible and no dependency is needed. */
function randomFrom(seed: number) {
  let state = seed >>> 0;
  return (max: number) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state % max;
  };
}

/** The contract's integer linear vesting formula, including cliff and truncation. */
function contractVested(total: bigint, start: bigint, end: bigint, cliff: bigint, now: bigint) {
  if (now < start || now < cliff) return 0n;
  if (now >= end) return total;
  return (total * (now - start)) / (end - start);
}

describe("stream mirror lifecycle invariants", () => {
  beforeAll(async () => {
    if (!enabled) return;
    await prisma.stream.deleteMany({
      where: { streamId: { gte: FIRST_STREAM_ID, lt: FIRST_STREAM_ID + 40n } },
    });
  });

  afterAll(async () => {
    if (!enabled) return;
    await prisma.stream.deleteMany({
      where: { streamId: { gte: FIRST_STREAM_ID, lt: FIRST_STREAM_ID + 40n } },
    });
  });

  it.skipIf(!enabled)("preserves amount and withdrawable invariants for generated valid event sequences", async () => {
    for (let caseIndex = 0; caseIndex < 40; caseIndex++) {
      const random = randomFrom(581_000 + caseIndex);
      const streamId = FIRST_STREAM_ID + BigInt(caseIndex);
      const totalAmount = BigInt(100_000 + random(900_000));
      const duration = BigInt(1_000 + random(2_000));
      const end = START + duration;
      const cliff = START + duration / 8n;
      let sequence = 0;
      let modelTotal = totalAmount;
      let modelEndTime = end;
      let modelRecipient: string = RECIPIENT;
      let modelWithdrawn = 0n;
      let previousTotal = totalAmount;

      const eventId = () => `${String(caseIndex).padStart(4, "0")}-${String(sequence++).padStart(4, "0")}`;
      const ledger = () => 58_100_000 + caseIndex * 10 + sequence;

      const createdId = eventId();
      await insertStream({
        streamId,
        sender: SENDER,
        recipient: modelRecipient,
        token: TOKEN,
        totalAmount: modelTotal,
        startTime: START,
        endTime: modelEndTime,
        cliffTime: cliff,
        ledger: ledger(),
        eventId: createdId,
      });

      async function assertMirror(
        now: bigint,
        eventKind: "created" | "withdrawn" | "topped_up" | "recipient_transferred" | "cancelled",
      ) {
        const row = await prisma.stream.findUnique({ where: { streamId } });
        expect(row).not.toBeNull();
        const total = BigInt(row!.totalAmount.toString());
        const withdrawn = BigInt(row!.withdrawn.toString());
        expect(total).toBe(modelTotal);
        expect(withdrawn).toBe(modelWithdrawn);
        expect(row!.endTime).toBe(modelEndTime);
        expect(row!.recipient).toBe(modelRecipient);
        expect(withdrawn).toBeGreaterThanOrEqual(0n);
        expect(withdrawn).toBeLessThanOrEqual(total);
        if (total < previousTotal) {
          expect(eventKind).toBe("cancelled");
        } else if (total > previousTotal) {
          expect(eventKind).toBe("topped_up");
        }

        const expectedVested = contractVested(
          total,
          row!.startTime,
          row!.endTime,
          row!.cliffTime,
          now,
        );
        const expectedWithdrawable = expectedVested > withdrawn ? expectedVested - withdrawn : 0n;
        expect(BigInt(mapStreamResponse(row!, now).withdrawable!)).toBe(expectedWithdrawable);
        previousTotal = total;
      }

      await assertMirror(START, "created");

      // Generate one to four lifecycle steps (withdrawals, top-ups, and
      // recipient transfers) at increasing times.
      const stepCount = 1 + random(4);
      for (let step = 1; step <= stepCount; step++) {
        const now = START + ((modelEndTime - START) * BigInt(step)) / BigInt(stepCount + 2);
        const op = (caseIndex + step) % 3;

        if (op === 1) {
          const addedAmount = BigInt(1_000 + random(50_000));
          modelTotal += addedAmount;
          modelEndTime += BigInt(100 + random(500));
          expect(await applyTopUp({
            streamId,
            addedAmount,
            newTotalAmount: modelTotal,
            newEndTime: modelEndTime,
            ledger: ledger(),
            eventId: eventId(),
          })).toBe("applied");
          await assertMirror(now, "topped_up");
          continue;
        }

        if (op === 2) {
          modelRecipient = ALT_RECIPIENTS[random(ALT_RECIPIENTS.length)];
          expect(await applyRecipientTransfer({
            streamId,
            newRecipient: modelRecipient,
            ledger: ledger(),
            eventId: eventId(),
          })).toBe("applied");
          await assertMirror(now, "recipient_transferred");
          continue;
        }

        const vested = contractVested(modelTotal, START, modelEndTime, cliff, now);
        const available = vested - modelWithdrawn;
        if (available <= 0n) continue;
        const amount = 1n + BigInt(random(Number(available)));
        const withdrawalId = eventId();
        expect(await applyWithdrawal({
          streamId,
          amount,
          ledger: ledger(),
          eventId: withdrawalId,
        })).toBe("applied");
        modelWithdrawn += amount;
        await assertMirror(now, "withdrawn");
      }

      const cancelAt = START + ((modelEndTime - START) * BigInt(stepCount + 1)) / BigInt(stepCount + 2);
      const recipientAmount = contractVested(modelTotal, START, modelEndTime, cliff, cancelAt) - modelWithdrawn;
      const cancellationId = eventId();
      modelTotal = modelWithdrawn + recipientAmount;
      modelEndTime = cancelAt;
      expect(await applyCancellation({
        streamId,
        recipientAmount,
        cancelledAt: cancelAt,
        ledger: ledger(),
        eventId: cancellationId,
      })).toBe("applied");
      await assertMirror(cancelAt, "cancelled");

      const cancelled = await prisma.stream.findUnique({ where: { streamId } });
      expect(cancelled!.cancelled).toBe(true);
      expect(cancelled!.withdrawn.toString()).toBe(modelWithdrawn.toString());
      expect(cancelled!.recipient).toBe(modelRecipient);
      expect(BigInt(mapStreamResponse(cancelled!, cancelAt).withdrawable!)).toBe(recipientAmount);
    }
  });
});
