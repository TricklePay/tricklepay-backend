import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// @ts-expect-error the script is plain ESM JavaScript with no type declarations
import { checkLicenses, collectProductionDependencies, evaluateLicense, extractLicense } from "../../scripts/check-licenses.mjs";

const ROOT = resolve(import.meta.dirname, "..", "..");

const POLICY = {
  allowed: ["MIT", "Apache-2.0", "ISC", "BSD-3-Clause"],
  denied: ["GPL-3.0-only", "AGPL-3.0-only", "UNLICENSED", "UNKNOWN"],
};

function lockWith(packages: Record<string, unknown>) {
  return {
    packages: {
      "": { dependencies: { app: "^1.0.0" } },
      "node_modules/app": {
        version: "1.0.0",
        license: "MIT",
        dependencies: { "dep-a": "^1.0.0" },
        optionalDependencies: { "optional-missing": "^1.0.0" },
      },
      "node_modules/dep-a": { version: "2.0.0", license: "Apache-2.0" },
      "node_modules/dev-only": { version: "3.0.0", license: "GPL-3.0-only", dev: true },
      ...packages,
    },
  };
}

describe("dependency license check (#878)", () => {
  it("passes for the repository lockfile and policy", () => {
    const lock = JSON.parse(readFileSync(resolve(ROOT, "package-lock.json"), "utf8"));
    const policy = JSON.parse(readFileSync(resolve(ROOT, ".license-policy.json"), "utf8"));
    const result = checkLicenses({ lock, policy });
    expect(result.ok).toBe(true);
    expect(result.counts.checked).toBeGreaterThan(0);
    expect(result.counts.denied).toBe(0);
    expect(result.counts.unknown).toBe(0);
  });

  it("collects only production dependencies and resolves nested entries", () => {
    const lock = lockWith({
      "node_modules/app/node_modules/dep-a": { version: "1.5.0", license: "MIT" },
    });
    const dependencies = collectProductionDependencies(lock);
    expect(dependencies.map((item: { name: string; version: string }) => `${item.name}@${item.version}`)).toEqual([
      "app@1.0.0",
      "dep-a@1.5.0",
    ]);
  });

  it("fails when a production dependency uses a denied license", () => {
    const lock = lockWith({
      "node_modules/dep-a": { version: "2.0.0", license: "GPL-3.0-only" },
    });
    const result = checkLicenses({ lock, policy: POLICY });
    expect(result.ok).toBe(false);
    expect(result.counts.denied).toBe(1);
    expect(result.violations).toEqual([
      expect.objectContaining({ name: "dep-a", license: "GPL-3.0-only", status: "denied" }),
    ]);
  });

  it("fails closed for licenses outside the allow list", () => {
    const lock = lockWith({
      "node_modules/dep-a": { version: "2.0.0", license: "Zlib" },
    });
    const result = checkLicenses({ lock, policy: POLICY });
    expect(result.ok).toBe(false);
    expect(result.counts.unknown).toBe(1);
    expect(result.violations[0]).toMatchObject({ name: "dep-a", status: "unknown" });
  });

  it("handles SPDX OR and AND expressions", () => {
    expect(evaluateLicense("MIT OR GPL-3.0-only", POLICY)).toBe("allowed");
    expect(evaluateLicense("MIT AND GPL-3.0-only", POLICY)).toBe("denied");
    expect(evaluateLicense("(MIT OR Apache-2.0)", POLICY)).toBe("allowed");
  });

  it("reads legacy license objects and missing license fields", () => {
    expect(extractLicense({ license: { type: "ISC" } })).toBe("ISC");
    expect(extractLicense({ licenses: [{ type: "MIT" }, { type: "Apache-2.0" }] })).toBe(
      "MIT OR Apache-2.0"
    );
    expect(extractLicense({})).toBe("UNKNOWN");
  });
});
