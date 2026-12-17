import {
  Account,
  BASE_FEE,
  Contract,
  Keypair,
  nativeToScVal,
  rpc,
  scValToNative,
  TransactionBuilder,
} from "@stellar/stellar-sdk";

import {
  InvalidEventError,
  requireBigInt,
  requireBoolean,
  requireBytes,
  requireString,
  validateAmount,
} from "./events.js";

// Authoritative stream state read directly from the contract. The fields mirror
// the contract's `Stream` struct.
export interface OnChainStream {
  sender: string;
  recipient: string;
  token: string;
  totalAmount: bigint;
  withdrawn: bigint;
  startTime: bigint;
  endTime: bigint;
  cliffTime: bigint;
  cancelled: boolean;
  chainCreatedAt?: bigint | null;
  reference?: Uint8Array | null;
}

// Reads a stream's full state by simulating a `get_stream` call. Simulation is
// read only and costs nothing, so a throwaway source account is used. Returns
// null when the stream does not exist (the call returns StreamNotFound).
export async function fetchStream(
  server: rpc.Server,
  contractId: string,
  networkPassphrase: string,
  streamId: bigint,
): Promise<OnChainStream | null> {
  const contract = new Contract(contractId);
  const source = new Account(Keypair.random().publicKey(), "0");

  const tx = new TransactionBuilder(source, {
    fee: BASE_FEE,
    networkPassphrase,
  })
    .addOperation(contract.call("get_stream", nativeToScVal(streamId, { type: "u64" })))
    .setTimeout(30)
    .build();

  const sim = await server.simulateTransaction(tx);
  if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) {
    return null;
  }

  const raw = scValToNative(sim.result.retval);
  if (raw === null || raw === undefined || typeof raw !== "object" || Array.isArray(raw)) {
    throw new InvalidEventError("get_stream result is missing or invalid");
  }
  const s = raw as Record<string, unknown>;
  const totalAmount = requireBigInt(s, "total_amount");
  const withdrawn = requireBigInt(s, "withdrawn");
  validateAmount(totalAmount, "total_amount");
  validateAmount(withdrawn, "withdrawn");

  const stream: OnChainStream = {
    sender: requireString(s, "sender"),
    recipient: requireString(s, "recipient"),
    token: requireString(s, "token"),
    totalAmount,
    withdrawn,
    startTime: requireBigInt(s, "start_time"),
    endTime: requireBigInt(s, "end_time"),
    cliffTime: requireBigInt(s, "cliff_time"),
    cancelled: requireBoolean(s, "cancelled"),
  };
  if (s.created_at !== undefined) {
    stream.chainCreatedAt = requireBigInt(s, "created_at");
  }
  if (s.reference !== undefined) {
    stream.reference = requireBytes(s, "reference");
  }
  return stream;
}
