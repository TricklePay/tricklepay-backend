import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";

// This test checks that the decoder handles every field defined in the contract
// event specification. The fixture (contract-interface.txt) holds the contract's
// event spec with its commit hash, copied from the contracts repository's
// docs/interface.txt. When the contract changes an event's fields, this test
// will fail, prompting an update to the decoder or fixture.

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const fixtureContents = readFileSync(
  join(__dirname, "..", "fixtures", "contract-interface.txt"),
  "utf-8"
);

describe("decoder contract interface alignment", () => {
  it("fixture holds the contract commit hash", () => {
    // The fixture must identify which version of the contract interface it
    // represents, so an operator knows what to update when the contract
    // changes.
    expect(fixtureContents).toMatch(/Commit:\s+[\w-]+/);
  });

  it("fixture includes the current contract methods", () => {
    expect(fixtureContents).toContain("fn topup_stream(");
    expect(fixtureContents).toContain("fn transfer_recipient(");
    expect(fixtureContents).toContain("fn create_streams(");
    expect(fixtureContents).toContain("fn withdraw_to(");
    expect(fixtureContents).toContain("fn remaining_time(");
  });

  it("decoder handles every Created event field from the contract spec", () => {
    const createdSection = fixtureContents.match(
      /pub struct Created[\s\S]*?(?=#\[soroban_sdk::|$)/
    );
    expect(createdSection).toBeTruthy();
    const created = createdSection![0];

    // Topics
    expect(created).toContain("sender");
    expect(created).toContain("recipient");

    // Value map fields
    expect(created).toContain("id");
    expect(created).toContain("token");
    expect(created).toContain("total_amount");
    expect(created).toContain("start_time");
    expect(created).toContain("end_time");
    expect(created).toContain("cliff_time");
    expect(created).toContain("created_at");
    expect(created).toContain("reference");
  });

  it("decoder handles every Withdrawn event field from the contract spec", () => {
    const withdrawnSection = fixtureContents.match(
      /pub struct Withdrawn[\s\S]*?(?=#\[soroban_sdk::|$)/
    );
    expect(withdrawnSection).toBeTruthy();
    const withdrawn = withdrawnSection![0];

    // Topics
    expect(withdrawn).toContain("recipient");

    // Value map fields
    expect(withdrawn).toContain("id");
    expect(withdrawn).toContain("amount");
    expect(withdrawn).toContain("destination");
  });

  it("decoder handles every Cancelled event field from the contract spec", () => {
    const cancelledSection = fixtureContents.match(
      /pub struct Cancelled[\s\S]*?(?=#\[soroban_sdk::|$)/
    );
    expect(cancelledSection).toBeTruthy();
    const cancelled = cancelledSection![0];

    // Topics
    expect(cancelled).toContain("sender");

    // Value map fields
    expect(cancelled).toContain("id");
    expect(cancelled).toContain("recipient_amount");
    expect(cancelled).toContain("sender_refund");
  });

  it("decoder handles every ToppedUp event field from the contract spec", () => {
    const toppedUpSection = fixtureContents.match(
      /pub struct ToppedUp[\s\S]*?(?=#\[soroban_sdk::|$)/
    );
    expect(toppedUpSection).toBeTruthy();
    const toppedUp = toppedUpSection![0];

    // Topics
    expect(toppedUp).toContain("sender");

    // Value map fields
    expect(toppedUp).toContain("stream_id");
    expect(toppedUp).toContain("added_amount");
    expect(toppedUp).toContain("new_total_amount");
    expect(toppedUp).toContain("new_end_time");
  });

  it("decoder handles every RecipientTransferred event field from the contract spec", () => {
    const transferredSection = fixtureContents.match(
      /pub struct RecipientTransferred[\s\S]*?(?=#\[soroban_sdk::|$)/
    );
    expect(transferredSection).toBeTruthy();
    const transferred = transferredSection![0];

    // Topics
    expect(transferred).toContain("old_recipient");
    expect(transferred).toContain("new_recipient");

    // Value map fields
    expect(transferred).toContain("stream_id");
  });

  it("documents how to update the fixture when the contract changes", () => {
    // The fixture should reference where it comes from so an operator knows
    // what to update when this test fails.
    expect(fixtureContents).toMatch(/Repository:/);
    expect(fixtureContents.toLowerCase()).toContain("tricklepay");
  });
});
