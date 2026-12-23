import { access, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const rulesPath = fileURLToPath(new URL("../docs/alert-rules.yml", import.meta.url));
const alertingDocPath = fileURLToPath(new URL("../docs/alerting.md", import.meta.url));
const metricsPath = fileURLToPath(new URL("../src/metrics.ts", import.meta.url));
const docsDirectory = new URL("../docs/", import.meta.url);

const EXPECTED_ALERTS = [
  "TricklePayIndexerLagHigh",
  "TricklePayIndexerConsecutiveFailures",
  "TricklePayIndexerPollErrors",
  "TricklePayIndexerPollStale",
  "TricklePayRateLimitRejections",
];

interface RuleBlock {
  name: string;
  text: string;
}

function parseRuleBlocks(yaml: string): RuleBlock[] {
  return yaml
    .split(/(?=^\s{6}-\s+alert:|^\s{2}-\s+name:)/m)
    .filter((block) => /^\s{6}-\s+alert:/m.test(block))
    .map((text) => ({
      name: text.match(/^\s{6}-\s+alert:\s*(\S+)/m)![1]!,
      text,
    }));
}

function extractField(block: string, field: string): string | undefined {
  const value = block.match(new RegExp(`^\\s+${field}:\\s*(.+?)\\s*$`, "m"))?.[1];
  if (value === undefined) return undefined;
  return value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value;
}

async function exposedMetricNames(): Promise<Set<string>> {
  const source = await readFile(metricsPath, "utf8");
  const names = new Set<string>();
  for (const match of source.matchAll(
    /new (Counter|Gauge|Histogram)\(\s*\n?\s*"([^"]+)"/g,
  )) {
    const [, kind, name] = match;
    names.add(kind === "Counter" && !name!.endsWith("_total") ? `${name}_total` : name!);
  }
  return names;
}

describe("example Prometheus alert rules", () => {
  it("defines the expected alerts with expressions, thresholds, labels and runbook links", async () => {
    const rules = await readFile(rulesPath, "utf8");
    const document = await readFile(alertingDocPath, "utf8");
    const metrics = await exposedMetricNames();
    const blocks = parseRuleBlocks(rules);
    const names = blocks.map((block) => block.name);

    expect(names).toEqual(expect.arrayContaining(EXPECTED_ALERTS));
    expect(new Set(names).size).toBe(names.length);
    expect(document).toContain("alert-rules.yml");

    for (const block of blocks) {
      const expr = extractField(block.text, "expr");
      const forDuration = extractField(block.text, "for");
      const severity = extractField(block.text, "severity");
      const summary = extractField(block.text, "summary");
      const description = extractField(block.text, "description");
      const runbookUrl = extractField(block.text, "runbook_url");

      expect(expr, `${block.name} has an expr`).toBeTruthy();
      expect(forDuration, `${block.name} has a for duration`).toMatch(/^\d+[smhd]$/);
      expect(severity, `${block.name} has a severity`).toMatch(/^(warning|critical)$/);
      expect(summary, `${block.name} has a summary`).toBeTruthy();
      expect(description, `${block.name} has a description`).toBeTruthy();
      expect(runbookUrl, `${block.name} has a runbook_url`).toMatch(
        /^https:\/\/github\.com\/TricklePay\/tricklepay-backend\/blob\/main\/docs\/[^/]+\.md$/,
      );

      const docName = runbookUrl!.split("/").pop()!;
      await expect(
        access(new URL(docName, docsDirectory)),
        `${block.name} runbook ${docName} does not exist`,
      ).resolves.toBeUndefined();
      expect(document, `${block.name} runbook is linked from alerting.md`).toContain(
        `(${docName})`,
      );

      for (const metric of expr!.match(/\btricklepay_[a-z0-9_]+/g) ?? []) {
        expect(metrics.has(metric), `${block.name} uses unknown metric ${metric}`).toBe(true);
      }
    }
  });
});
