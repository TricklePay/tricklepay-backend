import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// @ts-expect-error the script is plain ESM JavaScript with no type declarations
import { checkWorkflows, findUnpinnedUses } from "../../scripts/check-action-pins.mjs";

describe("findUnpinnedUses", () => {
  it("accepts actions pinned to a commit SHA with a tag comment", () => {
    const content = [
      "- uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0",
      "  uses: oasdiff/oasdiff-action/install@41e652f7ffbf019204e6ee01cec6221bcc3780e6 # v0.0.3",
      "  uses: ./local-action",
      "  # uses: actions/setup-node@v4",
    ].join("\n");

    expect(findUnpinnedUses(content)).toEqual([]);
  });

  it("rejects a tag reference", () => {
    const findings = findUnpinnedUses("  - uses: actions/checkout@v4");

    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ line: 1, ref: "actions/checkout@v4" });
    expect(findings[0].message).toContain("commit SHA");
  });

  it("rejects a SHA pin without the tag comment", () => {
    const findings = findUnpinnedUses(
      "uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262"
    );

    expect(findings).toHaveLength(1);
    expect(findings[0].message).toContain("release tag");
  });

  it("rejects a SHA pin whose comment is not a version tag", () => {
    const findings = findUnpinnedUses(
      "uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # main"
    );

    expect(findings).toHaveLength(1);
    expect(findings[0].message).toContain("release tag");
  });

  it("reports the line number of each violation", () => {
    const findings = findUnpinnedUses(
      ["name: ci", "jobs:", "  test:", "    steps:", "      - uses: actions/setup-node@v4"].join("\n")
    );

    expect(findings).toHaveLength(1);
    expect(findings[0].line).toBe(5);
  });
});

describe("checkWorkflows", () => {
  it("scans nested composite action files", () => {
    const root = mkdtempSync(join(tmpdir(), "action-pins-"));
    try {
      mkdirSync(join(root, "setup"));
      writeFileSync(join(root, "setup", "action.yml"), "runs:\n  steps:\n    - uses: actions/setup-node@v4\n");

      const findings = checkWorkflows(root);

      expect(findings).toEqual([
        expect.objectContaining({ file: join("setup", "action.yml"), ref: "actions/setup-node@v4" }),
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
