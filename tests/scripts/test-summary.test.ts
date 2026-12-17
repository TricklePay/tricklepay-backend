import { describe, expect, it } from "vitest";

// @ts-expect-error the script is plain ESM JavaScript with no type declarations
import { parseJunit, renderTestSummary } from "../../scripts/test-summary.mjs";

const SAMPLE = `<?xml version="1.0" encoding="UTF-8" ?>
<testsuites name="vitest tests" tests="6" failures="1" errors="0">
  <testsuite name="tests/slow.test.ts" tests="6" failures="1" errors="0">
    <testcase classname="tests/slow.test.ts" name="suite &gt; passes &amp; moves on" time="1.5" />
    <testcase classname="tests/slow.test.ts" name="suite &gt; fails" time="2.25">
      <failure message="expected &lt;1&gt; to be &gt; 2">stack trace here</failure>
    </testcase>
    <testcase classname="tests/slow.test.ts" name="suite &gt; skipped" time="0.1">
      <skipped />
    </testcase>
    <testcase classname="tests/slow.test.ts" name="suite &gt; fast one" time="0.002" />
    <testcase classname="tests/slow.test.ts" name="suite &gt; third" time="0.5" />
    <testcase classname="tests/slow.test.ts" name="suite &gt; fourth" time="0.75" />
  </testsuite>
</testsuites>`;

describe("test-summary script", () => {
  it("parses test cases, failures, skips and durations from JUnit XML", () => {
    const tests = parseJunit(SAMPLE);

    expect(tests).toHaveLength(6);
    expect(tests[0]).toMatchObject({
      classname: "tests/slow.test.ts",
      name: "suite > passes & moves on",
      time: 1.5,
      failure: null,
      skipped: false,
    });
    expect(tests[1].failure).toBe("expected <1> to be > 2");
    expect(tests[2].skipped).toBe(true);
    expect(tests[3].time).toBe(0.002);
  });

  it("renders failed tests and the five slowest tests", () => {
    const summary = renderTestSummary(parseJunit(SAMPLE), { title: "Unit test results" });

    expect(summary).toContain("## Unit test results");
    expect(summary).toContain("**4 passed**, **1 failed**, **1 skipped** (6 total)");
    expect(summary).toContain(
      "- `tests/slow.test.ts > suite > fails` — expected <1> to be > 2",
    );

    const slowestSection = summary.split("### Five slowest tests")[1];
    expect(slowestSection).toContain("| `tests/slow.test.ts > suite > fails` | 2.25 s |");
    expect(slowestSection).toContain("| `tests/slow.test.ts > suite > passes & moves on` | 1.50 s |");
    expect(slowestSection).toContain("| `tests/slow.test.ts > suite > skipped` | 100 ms |");
    expect(slowestSection).not.toContain("fast one");
    expect(slowestSection.match(/\| `tests\/slow\.test\.ts/g)).toHaveLength(5);
  });

  it("says when there are no failed tests", () => {
    const summary = renderTestSummary(
      [{ classname: "tests/a.test.ts", name: "works", time: 0.01, failure: null, skipped: false }],
      { title: "Integration test results" },
    );

    expect(summary).toContain("### Failed tests\n\nNone.");
    expect(summary).toContain("**1 passed**, **0 failed**, **0 skipped** (1 total)");
  });
});
