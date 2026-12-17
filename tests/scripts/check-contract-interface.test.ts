import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// @ts-expect-error the script is plain ESM JavaScript with no type declarations
import { compareContractInterfaces, parseContractInterface } from "../../scripts/check-contract-interface.mjs";

const ROOT = resolve(import.meta.dirname, "..", "..");

const SAMPLE = `// Repository: https://github.com/TricklePay/tricklepay-contracts
// Source: docs/interface.txt
// Commit: abc123
#[soroban_sdk::contractargs(name = "Args")]
pub trait Contract {
    fn cancel(env: soroban_sdk::Env, id: u64) -> Result<i128, StreamError>;
    fn get_stream(
        env: soroban_sdk::Env,
        id: u64,
    ) -> Result<Stream, StreamError>;
}
#[soroban_sdk::contractevent(export = false, topics = ["created"])]
#[derive(Debug, Clone, Eq, PartialEq, Ord, PartialOrd)]
pub struct Created {
    #[topic]
    pub sender: soroban_sdk::Address,
    pub id: u64,
}
`;

describe("contract interface drift check (#875)", () => {
  it("parses entry points and events from the repository fixture", () => {
    const fixture = readFileSync(resolve(ROOT, "tests/fixtures/contract-interface.txt"), "utf8");
    const parsed = parseContractInterface(fixture);
    expect(parsed.entryPoints.has("create_stream")).toBe(true);
    expect(parsed.entryPoints.has("transfer_recipient")).toBe(true);
    const created = parsed.events.get("Created");
    expect(created.topics).toEqual(["created"]);
    const fields = Object.fromEntries(
      created.fields.map((field: { name: string; type: string; topic: boolean }) => [field.name, field])
    );
    expect(fields.sender).toEqual({
      name: "sender",
      type: "soroban_sdk::Address",
      topic: true,
    });
    expect(fields.recipient).toMatchObject({ topic: true });
    expect(fields.id).toEqual({ name: "id", type: "u64", topic: false });
    expect([...parsed.events.keys()].sort()).toEqual([
      "Cancelled",
      "Created",
      "RecipientTransferred",
      "ToppedUp",
      "Withdrawn",
    ]);
  });

  it("treats formatting and commit-header changes as equal", () => {
    const reformatted = SAMPLE.replace(
      "// Commit: abc123",
      "// Commit: def456"
    ).replace(
      "    fn cancel(env: soroban_sdk::Env, id: u64) -> Result<i128, StreamError>;",
      "    fn cancel(\n        env: soroban_sdk::Env,\n        id: u64,\n    ) -> Result<i128, StreamError>;"
    );
    expect(compareContractInterfaces(SAMPLE, reformatted).ok).toBe(true);
  });

  it("detects added and removed entry points", () => {
    const upstream = SAMPLE.replace(
      "    fn cancel(env: soroban_sdk::Env, id: u64) -> Result<i128, StreamError>;",
      "    fn cancel(env: soroban_sdk::Env, id: u64) -> Result<i128, StreamError>;\n    fn pause(env: soroban_sdk::Env, id: u64) -> Result<(), StreamError>;"
    );
    const result = compareContractInterfaces(SAMPLE, upstream);
    expect(result.ok).toBe(false);
    expect(result.entryPoints.added).toEqual(["pause"]);
    expect(result.entryPoints.removed).toEqual([]);
  });

  it("detects changed function signatures and event fields", () => {
    const upstream = SAMPLE.replace(
      "fn cancel(env: soroban_sdk::Env, id: u64) -> Result<i128, StreamError>;",
      "fn cancel(env: soroban_sdk::Env, id: u32) -> Result<i128, StreamError>;"
    ).replace(
      "    pub id: u64,\n}",
      "    pub id: u64,\n    #[topic]\n    pub recipient: soroban_sdk::Address,\n}"
    );
    const result = compareContractInterfaces(SAMPLE, upstream);
    expect(result.ok).toBe(false);
    expect(result.entryPoints.changed.map((item: { name: string }) => item.name)).toEqual(["cancel"]);
    expect(result.events.changed.map((item: { name: string }) => item.name)).toEqual(["Created"]);
  });

  it("detects added and removed event structs", () => {
    const upstream = SAMPLE.replace(/pub struct Created \{[\s\S]*?\}/, `pub struct Withdrawn {
    pub id: u64,
}`);
    const result = compareContractInterfaces(SAMPLE, upstream);
    expect(result.ok).toBe(false);
    expect(result.events.added).toEqual(["Withdrawn"]);
    expect(result.events.removed).toEqual(["Created"]);
  });
});
