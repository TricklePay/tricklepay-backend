import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { prisma as sharedPrisma } from "../../src/db.js";
import {
  listIndexedEventsByAccount,
} from "../../src/repositories/indexed-events.js";

// Guard that the account event feed query uses the sender/recipient indexes
// on the IndexedEvent table. Without a real database the plan is unavailable,
// so the test is skipped when DATABASE_URL is unset.

const url = process.env.DATABASE_URL;
const enabled = !!url;

const ROW_COUNT = 2_000;
const BATCH_SIZE = 500;
const BASE_ID = "9999900000000000";

const SENDERS = Array.from({ length: 20 }, (_, i) => `SENDER_ACCOUNT_${String(i).padStart(3, "0")}`);
const RECIPIENTS = Array.from({ length: 20 }, (_, i) => `RECIPIENT_ACCOUNT_${String(i).padStart(3, "0")}`);
const TARGET_SENDER = SENDERS[0];
const TARGET_RECIPIENT = RECIPIENTS[0];

let seeder: PrismaClient;

interface PlanNode {
  "Node Type": string;
  "Index Name"?: string;
  Plans?: PlanNode[];
}
type ExplainRow = { "QUERY PLAN": Array<{ Plan: PlanNode }> };

function planNodes(root: PlanNode): PlanNode[] {
  const nodes: PlanNode[] = [root];
  for (const child of root.Plans ?? []) nodes.push(...planNodes(child));
  return nodes;
}

function seedData() {
  return Array.from({ length: ROW_COUNT }, (_, i) => ({
    eventId: `${BASE_ID}-${String(i).padStart(10, "0")}`,
    kind: "created",
    streamId: String(i),
    ledger: 56_000_000 + i,
    txHash: `tx-${i}`,
    sender: SENDERS[i % SENDERS.length],
    recipient: RECIPIENTS[(i * 3 + 1) % RECIPIENTS.length],
  }));
}

interface CapturedQuery { query: string; params: string }
let captured: CapturedQuery | undefined;
let capturing = false;

beforeAll(async () => {
  if (!enabled) return;
  seeder = new PrismaClient({ datasourceUrl: url });

  sharedPrisma.$on("query", (event) => {
    if (
      capturing &&
      event.query.startsWith("SELECT") &&
      event.query.includes('"IndexedEvent"')
    ) {
      captured = { query: event.query, params: event.params };
    }
  });

  await seeder.indexedEvent.deleteMany({
    where: { eventId: { startsWith: BASE_ID } },
  });
  const rows = seedData();
  for (let i = 0; i < rows.length; i += BATCH_SIZE) {
    await seeder.indexedEvent.createMany({ data: rows.slice(i, i + BATCH_SIZE) });
  }
  await seeder.$executeRawUnsafe('ANALYZE "IndexedEvent"');
}, 60_000);

afterAll(async () => {
  if (!enabled) return;
  await seeder.indexedEvent.deleteMany({
    where: { eventId: { startsWith: BASE_ID } },
  });
  await seeder.$disconnect();
});

async function explainFor(address: string, kind?: "created" | "withdrawn") {
  captured = undefined;
  capturing = true;
  try {
    await listIndexedEventsByAccount(address, { kind, limit: 50 });
  } finally {
    capturing = false;
  }
  if (!captured) {
    throw new Error(`listIndexedEventsByAccount(${address}) did not issue a SELECT`);
  }
  const params = JSON.parse(captured.params) as unknown[];
  const rows = await sharedPrisma.$queryRawUnsafe<ExplainRow[]>(
    `EXPLAIN (FORMAT JSON) ${captured.query}`,
    ...params,
  );
  const root = rows[0]?.["QUERY PLAN"]?.[0]?.Plan;
  if (!root) throw new Error(`EXPLAIN returned no plan`);
  return {
    root,
    report: `SQL: ${captured.query}\nPlan:\n${JSON.stringify(rows, null, 2)}`,
  };
}

describe("account events query plans", () => {
  it("sender filter uses IndexedEvent_sender_eventId_idx", async () => {
    if (!enabled) return;
    const { root, report } = await explainFor(TARGET_SENDER);
    const nodes = planNodes(root);
    const indexNames = nodes
      .map((n) => n["Index Name"])
      .filter((n): n is string => n !== undefined);
    expect(
      nodes.map((n) => n["Node Type"]).includes("Seq Scan"),
      `Expected no Seq Scan.\n${report}`,
    ).toBe(false);
    expect(indexNames, `Expected IndexedEvent_sender_eventId_idx.\n${report}`)
      .toContain("IndexedEvent_sender_eventId_idx");
  });

  it("recipient filter uses IndexedEvent_recipient_eventId_idx", async () => {
    if (!enabled) return;
    const { root, report } = await explainFor(TARGET_RECIPIENT);
    const nodes = planNodes(root);
    const indexNames = nodes
      .map((n) => n["Index Name"])
      .filter((n): n is string => n !== undefined);
    expect(
      nodes.map((n) => n["Node Type"]).includes("Seq Scan"),
      `Expected no Seq Scan.\n${report}`,
    ).toBe(false);
    expect(indexNames, `Expected IndexedEvent_recipient_eventId_idx.\n${report}`)
      .toContain("IndexedEvent_recipient_eventId_idx");
  });
});
