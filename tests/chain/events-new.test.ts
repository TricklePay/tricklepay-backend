import { Address, nativeToScVal, rpc, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";

import { decodeEvent, InvalidEventError } from "../../src/chain/events.js";

const SENDER = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const RECIPIENT = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const DESTINATION = "CAXZU7AE4GZVRVSHBLURFROY6MDBUS7JPUQDQ3HVDFFH3YFTYYUBLERT";
const TOKEN = "CBFS2HT4TIHTMWA5ZND6FEC27BRRA4V6JWOD7JIIDZVSPVAM7EJ2LZS7";

function sym(name: string): xdr.ScVal {
  return xdr.ScVal.scvSymbol(name);
}

function makeEvent(topics: xdr.ScVal[], value: xdr.ScVal): rpc.Api.EventResponse {
  return {
    type: "contract" as rpc.Api.EventType,
    ledger: 56290020,
    ledgerClosedAt: "2026-01-01T00:00:00Z",
    contractId: TOKEN as never,
    id: "0241763760638787584-0000000001",
    transactionIndex: 1,
    operationIndex: 1,
    inSuccessfulContractCall: true,
    txHash: "abc123",
    topic: topics,
    value,
  };
}

describe("decodeEvent (#818, #819, #820, #821)", () => {
  it("decodes topped_up events and rejects missing/invalid fields", () => {
    const valid = makeEvent(
      [sym("topped_up"), Address.fromString(SENDER).toScVal()],
      xdr.ScVal.scvMap([
        new xdr.ScMapEntry({ key: sym("added_amount"), val: nativeToScVal(500n, { type: "i128" }) }),
        new xdr.ScMapEntry({ key: sym("new_end_time"), val: xdr.ScVal.scvU64(xdr.Uint64.fromString("1770000000")) }),
        new xdr.ScMapEntry({ key: sym("new_total_amount"), val: nativeToScVal(1500n, { type: "i128" }) }),
        new xdr.ScMapEntry({ key: sym("stream_id"), val: xdr.ScVal.scvU64(xdr.Uint64.fromString("42")) }),
      ]),
    );

    expect(decodeEvent(valid)).toMatchObject({
      kind: "topped_up",
      streamId: 42n,
      sender: SENDER,
      addedAmount: 500n,
      newTotalAmount: 1500n,
      newEndTime: 1770000000n,
    });

    const missingField = makeEvent(
      [sym("topped_up"), Address.fromString(SENDER).toScVal()],
      xdr.ScVal.scvMap([
        new xdr.ScMapEntry({ key: sym("stream_id"), val: xdr.ScVal.scvU64(xdr.Uint64.fromString("42")) }),
      ]),
    );
    expect(() => decodeEvent(missingField)).toThrow(InvalidEventError);
  });

  it("decodes recipient_transferred events and rejects missing topics/fields", () => {
    const valid = makeEvent(
      [
        sym("recipient_transferred"),
        Address.fromString(RECIPIENT).toScVal(),
        Address.fromString(DESTINATION).toScVal(),
      ],
      xdr.ScVal.scvMap([
        new xdr.ScMapEntry({ key: sym("stream_id"), val: xdr.ScVal.scvU64(xdr.Uint64.fromString("42")) }),
      ]),
    );

    expect(decodeEvent(valid)).toMatchObject({
      kind: "recipient_transferred",
      streamId: 42n,
      oldRecipient: RECIPIENT,
      newRecipient: DESTINATION,
    });

    const missingTopic = makeEvent(
      [sym("recipient_transferred"), Address.fromString(RECIPIENT).toScVal()],
      xdr.ScVal.scvMap([
        new xdr.ScMapEntry({ key: sym("stream_id"), val: xdr.ScVal.scvU64(xdr.Uint64.fromString("42")) }),
      ]),
    );
    expect(() => decodeEvent(missingTopic)).toThrow(InvalidEventError);
  });

  it("decodes withdrawn destination and falls back to recipient for older events", () => {
    const withDestination = makeEvent(
      [sym("withdrawn"), Address.fromString(RECIPIENT).toScVal()],
      xdr.ScVal.scvMap([
        new xdr.ScMapEntry({ key: sym("amount"), val: nativeToScVal(100n, { type: "i128" }) }),
        new xdr.ScMapEntry({ key: sym("destination"), val: Address.fromString(DESTINATION).toScVal() }),
        new xdr.ScMapEntry({ key: sym("id"), val: xdr.ScVal.scvU64(xdr.Uint64.fromString("42")) }),
      ]),
    );
    expect(decodeEvent(withDestination)).toMatchObject({
      kind: "withdrawn",
      recipient: RECIPIENT,
      destination: DESTINATION,
      amount: 100n,
    });

    const legacyWithoutDestination = makeEvent(
      [sym("withdrawn"), Address.fromString(RECIPIENT).toScVal()],
      xdr.ScVal.scvMap([
        new xdr.ScMapEntry({ key: sym("amount"), val: nativeToScVal(100n, { type: "i128" }) }),
        new xdr.ScMapEntry({ key: sym("id"), val: xdr.ScVal.scvU64(xdr.Uint64.fromString("42")) }),
      ]),
    );
    expect(decodeEvent(legacyWithoutDestination)).toMatchObject({
      kind: "withdrawn",
      recipient: RECIPIENT,
      destination: RECIPIENT,
      amount: 100n,
    });
  });

  it("decodes created_at and reference on created events and rejects >64 byte references", () => {
    const withRef = makeEvent(
      [
        sym("created"),
        Address.fromString(SENDER).toScVal(),
        Address.fromString(RECIPIENT).toScVal(),
      ],
      xdr.ScVal.scvMap([
        new xdr.ScMapEntry({ key: sym("cliff_time"), val: xdr.ScVal.scvU64(xdr.Uint64.fromString("1700000000")) }),
        new xdr.ScMapEntry({ key: sym("created_at"), val: xdr.ScVal.scvU64(xdr.Uint64.fromString("1700000123")) }),
        new xdr.ScMapEntry({ key: sym("end_time"), val: xdr.ScVal.scvU64(xdr.Uint64.fromString("1700003600")) }),
        new xdr.ScMapEntry({ key: sym("id"), val: xdr.ScVal.scvU64(xdr.Uint64.fromString("42")) }),
        new xdr.ScMapEntry({ key: sym("reference"), val: xdr.ScVal.scvBytes(Buffer.from("inv-42")) }),
        new xdr.ScMapEntry({ key: sym("start_time"), val: xdr.ScVal.scvU64(xdr.Uint64.fromString("1700000000")) }),
        new xdr.ScMapEntry({ key: sym("token"), val: Address.fromString(TOKEN).toScVal() }),
        new xdr.ScMapEntry({ key: sym("total_amount"), val: nativeToScVal(1000n, { type: "i128" }) }),
      ]),
    );
    const decoded = decodeEvent(withRef);
    expect(decoded).toMatchObject({
      kind: "created",
      chainCreatedAt: 1700000123n,
    });
    expect(decoded && decoded.kind === "created" ? Buffer.from(decoded.reference ?? []) : null).toEqual(
      Buffer.from("inv-42"),
    );

    const tooLongRef = makeEvent(
      [
        sym("created"),
        Address.fromString(SENDER).toScVal(),
        Address.fromString(RECIPIENT).toScVal(),
      ],
      xdr.ScVal.scvMap([
        new xdr.ScMapEntry({ key: sym("cliff_time"), val: xdr.ScVal.scvU64(xdr.Uint64.fromString("1700000000")) }),
        new xdr.ScMapEntry({ key: sym("end_time"), val: xdr.ScVal.scvU64(xdr.Uint64.fromString("1700003600")) }),
        new xdr.ScMapEntry({ key: sym("id"), val: xdr.ScVal.scvU64(xdr.Uint64.fromString("42")) }),
        new xdr.ScMapEntry({ key: sym("reference"), val: xdr.ScVal.scvBytes(Buffer.alloc(65, 1)) }),
        new xdr.ScMapEntry({ key: sym("start_time"), val: xdr.ScVal.scvU64(xdr.Uint64.fromString("1700000000")) }),
        new xdr.ScMapEntry({ key: sym("token"), val: Address.fromString(TOKEN).toScVal() }),
        new xdr.ScMapEntry({ key: sym("total_amount"), val: nativeToScVal(1000n, { type: "i128" }) }),
      ]),
    );
    expect(() => decodeEvent(tooLongRef)).toThrow(InvalidEventError);
  });
});
