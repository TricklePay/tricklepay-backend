import { Address, nativeToScVal, rpc, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";

import { fetchStream } from "../../src/chain/contract.js";
import { InvalidEventError } from "../../src/chain/events.js";

const CONTRACT_ID = "CDMB62RVYAXJJNYYH7K442SHSAJIXTZ6K7JANGSMQF2T7MHCTVSK75SW";
const PASSPHRASE = "Test SDF Network ; September 2015";
const SENDER = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const RECIPIENT = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const TOKEN = "CBFS2HT4TIHTMWA5ZND6FEC27BRRA4V6JWOD7JIIDZVSPVAM7EJ2LZS7";

function sym(name: string): xdr.ScVal {
  return xdr.ScVal.scvSymbol(name);
}

function mockServer(retval: xdr.ScVal): rpc.Server {
  return {
    simulateTransaction: async () =>
      ({
        id: "sim-1",
        latestLedger: 100,
        events: [],
        transactionData: {} as never,
        minResourceFee: "100",
        result: { retval, auth: [] },
      }) as unknown as rpc.Api.SimulateTransactionSuccessResponse,
  } as unknown as rpc.Server;
}

describe("fetchStream validation (#824)", () => {
  it("returns typed OnChainStream when all fields are valid", async () => {
    const retval = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: sym("cancelled"), val: xdr.ScVal.scvBool(false) }),
      new xdr.ScMapEntry({ key: sym("cliff_time"), val: xdr.ScVal.scvU64(xdr.Uint64.fromString("1700000000")) }),
      new xdr.ScMapEntry({ key: sym("end_time"), val: xdr.ScVal.scvU64(xdr.Uint64.fromString("1700003600")) }),
      new xdr.ScMapEntry({ key: sym("recipient"), val: Address.fromString(RECIPIENT).toScVal() }),
      new xdr.ScMapEntry({ key: sym("sender"), val: Address.fromString(SENDER).toScVal() }),
      new xdr.ScMapEntry({ key: sym("start_time"), val: xdr.ScVal.scvU64(xdr.Uint64.fromString("1700000000")) }),
      new xdr.ScMapEntry({ key: sym("token"), val: Address.fromString(TOKEN).toScVal() }),
      new xdr.ScMapEntry({ key: sym("total_amount"), val: nativeToScVal(1000n, { type: "i128" }) }),
      new xdr.ScMapEntry({ key: sym("withdrawn"), val: nativeToScVal(250n, { type: "i128" }) }),
    ]);

    const stream = await fetchStream(mockServer(retval), CONTRACT_ID, PASSPHRASE, 42n);
    expect(stream).toEqual({
      sender: SENDER,
      recipient: RECIPIENT,
      token: TOKEN,
      totalAmount: 1000n,
      withdrawn: 250n,
      startTime: 1700000000n,
      endTime: 1700003600n,
      cliffTime: 1700000000n,
      cancelled: false,
    });
  });

  it("throws InvalidEventError when a required field is missing", async () => {
    const missingTotal = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: sym("cancelled"), val: xdr.ScVal.scvBool(false) }),
      new xdr.ScMapEntry({ key: sym("sender"), val: Address.fromString(SENDER).toScVal() }),
      new xdr.ScMapEntry({ key: sym("recipient"), val: Address.fromString(RECIPIENT).toScVal() }),
      new xdr.ScMapEntry({ key: sym("token"), val: Address.fromString(TOKEN).toScVal() }),
      new xdr.ScMapEntry({ key: sym("withdrawn"), val: nativeToScVal(0n, { type: "i128" }) }),
    ]);

    await expect(
      fetchStream(mockServer(missingTotal), CONTRACT_ID, PASSPHRASE, 42n),
    ).rejects.toThrow(InvalidEventError);
  });

  it("throws InvalidEventError when a field has the wrong type or out-of-range amount", async () => {
    const wrongCancelledType = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: sym("cancelled"), val: xdr.ScVal.scvString("false") }),
      new xdr.ScMapEntry({ key: sym("cliff_time"), val: xdr.ScVal.scvU64(xdr.Uint64.fromString("1700000000")) }),
      new xdr.ScMapEntry({ key: sym("end_time"), val: xdr.ScVal.scvU64(xdr.Uint64.fromString("1700003600")) }),
      new xdr.ScMapEntry({ key: sym("recipient"), val: Address.fromString(RECIPIENT).toScVal() }),
      new xdr.ScMapEntry({ key: sym("sender"), val: Address.fromString(SENDER).toScVal() }),
      new xdr.ScMapEntry({ key: sym("start_time"), val: xdr.ScVal.scvU64(xdr.Uint64.fromString("1700000000")) }),
      new xdr.ScMapEntry({ key: sym("token"), val: Address.fromString(TOKEN).toScVal() }),
      new xdr.ScMapEntry({ key: sym("total_amount"), val: nativeToScVal(1000n, { type: "i128" }) }),
      new xdr.ScMapEntry({ key: sym("withdrawn"), val: nativeToScVal(0n, { type: "i128" }) }),
    ]);

    await expect(
      fetchStream(mockServer(wrongCancelledType), CONTRACT_ID, PASSPHRASE, 42n),
    ).rejects.toThrow(InvalidEventError);

    const negativeAmount = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: sym("cancelled"), val: xdr.ScVal.scvBool(false) }),
      new xdr.ScMapEntry({ key: sym("cliff_time"), val: xdr.ScVal.scvU64(xdr.Uint64.fromString("1700000000")) }),
      new xdr.ScMapEntry({ key: sym("end_time"), val: xdr.ScVal.scvU64(xdr.Uint64.fromString("1700003600")) }),
      new xdr.ScMapEntry({ key: sym("recipient"), val: Address.fromString(RECIPIENT).toScVal() }),
      new xdr.ScMapEntry({ key: sym("sender"), val: Address.fromString(SENDER).toScVal() }),
      new xdr.ScMapEntry({ key: sym("start_time"), val: xdr.ScVal.scvU64(xdr.Uint64.fromString("1700000000")) }),
      new xdr.ScMapEntry({ key: sym("token"), val: Address.fromString(TOKEN).toScVal() }),
      new xdr.ScMapEntry({ key: sym("total_amount"), val: nativeToScVal(-1n, { type: "i128" }) }),
      new xdr.ScMapEntry({ key: sym("withdrawn"), val: nativeToScVal(0n, { type: "i128" }) }),
    ]);

    await expect(
      fetchStream(mockServer(negativeAmount), CONTRACT_ID, PASSPHRASE, 42n),
    ).rejects.toThrow(InvalidEventError);
  });
});
