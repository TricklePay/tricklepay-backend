import { beforeEach, describe, expect, it, vi } from "vitest";
import type { rpc } from "@stellar/stellar-sdk";
import type { StreamEvent } from "../../src/chain/events.js";

const contract = vi.hoisted(() => ({
  fetchStream: vi.fn(),
}));

const streams = vi.hoisted(() => ({
  insertStream: vi.fn(),
  upsertStream: vi.fn(),
  applyWithdrawal: vi.fn(),
  applyCancellation: vi.fn(),
  applyTopUp: vi.fn(),
  applyRecipientTransfer: vi.fn(),
}));

vi.mock("../../src/chain/contract.js", () => contract);
vi.mock("../../src/repositories/streams.js", () => streams);

const { applyEvent } = await import("../../src/indexer/apply.js");

const SERVER = {} as rpc.Server;
const CONTRACT = "CDMB62RVYAXJJNYYH7K442SHSAJIXTZ6K7JANGSMQF2T7MHCTVSK75SW";
const PASSPHRASE = "Test SDF Network ; September 2015";
const SENDER = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const OLD_RECIPIENT = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const NEW_RECIPIENT = "CAXZU7AE4GZVRVSHBLURFROY6MDBUS7JPUQDQ3HVDFFH3YFTYYUBLERT";
const TOKEN = "CBFS2HT4TIHTMWA5ZND6FEC27BRRA4V6JWOD7JIIDZVSPVAM7EJ2LZS7";

describe("applyEvent for topped_up and recipient_transferred (#818, #819)", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("applies topped_up directly when stream exists and reconciles when missing", async () => {
    const event: StreamEvent = {
      kind: "topped_up",
      id: "0001-0001",
      ledger: 100,
      closedAt: 1700000500n,
      txHash: "tx1",
      streamId: 42n,
      sender: SENDER,
      addedAmount: 500n,
      newTotalAmount: 1500n,
      newEndTime: 1700007200n,
    };

    streams.applyTopUp.mockResolvedValueOnce("applied");
    await expect(applyEvent(SERVER, CONTRACT, PASSPHRASE, event)).resolves.toBe("applied");
    expect(streams.applyTopUp).toHaveBeenCalledWith(
      {
        streamId: 42n,
        addedAmount: 500n,
        newTotalAmount: 1500n,
        newEndTime: 1700007200n,
        ledger: 100,
        eventId: "0001-0001",
      },
      undefined,
    );
    expect(contract.fetchStream).not.toHaveBeenCalled();

    streams.applyTopUp.mockResolvedValueOnce("missing");
    contract.fetchStream.mockResolvedValueOnce({
      sender: SENDER,
      recipient: OLD_RECIPIENT,
      token: TOKEN,
      totalAmount: 1500n,
      withdrawn: 0n,
      startTime: 1700000000n,
      endTime: 1700007200n,
      cliffTime: 1700000000n,
      cancelled: false,
      chainCreatedAt: 1700000000n,
      reference: Uint8Array.from([1, 2]),
    });
    await expect(applyEvent(SERVER, CONTRACT, PASSPHRASE, event)).resolves.toBe("reconciled");
    expect(streams.upsertStream).toHaveBeenCalledWith(
      expect.objectContaining({
        streamId: 42n,
        totalAmount: 1500n,
        endTime: 1700007200n,
        chainCreatedAt: 1700000000n,
        reference: Uint8Array.from([1, 2]),
      }),
      undefined,
    );
  });

  it("applies recipient_transferred and skips duplicates", async () => {
    const event: StreamEvent = {
      kind: "recipient_transferred",
      id: "0002-0001",
      ledger: 101,
      closedAt: 1700000600n,
      txHash: "tx2",
      streamId: 42n,
      oldRecipient: OLD_RECIPIENT,
      newRecipient: NEW_RECIPIENT,
    };

    streams.applyRecipientTransfer.mockResolvedValueOnce("applied");
    await expect(applyEvent(SERVER, CONTRACT, PASSPHRASE, event)).resolves.toBe("applied");

    streams.applyRecipientTransfer.mockResolvedValueOnce("duplicate");
    await expect(applyEvent(SERVER, CONTRACT, PASSPHRASE, event)).resolves.toBe("duplicate");
    expect(contract.fetchStream).not.toHaveBeenCalled();
  });
});
