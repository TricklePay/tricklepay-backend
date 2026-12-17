import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// @ts-expect-error the script is plain ESM JavaScript with no type declarations
import { parseCiNodeMatrix, validateNodeVersions } from "../../scripts/check-node-versions.mjs";

const ROOT = resolve(import.meta.dirname, "..", "..");

function read(path: string): string {
  return readFileSync(resolve(ROOT, path), "utf8");
}

function baseFiles() {
  return {
    dockerfile: "FROM node:22-alpine AS build\nFROM node:22-alpine AS runtime\n",
    nvmrc: "20.12.0\n",
    packageJson: JSON.stringify({ engines: { node: ">=20.12" } }),
    ciYml: `jobs:
  build:
    strategy:
      matrix:
        node-version: [20, 22]
`,
  };
}

describe("Node version consistency check (#879)", () => {
  it("passes for the repository files", () => {
    const result = validateNodeVersions({
      dockerfile: read("Dockerfile"),
      nvmrc: read(".nvmrc"),
      packageJson: read("package.json"),
      ciYml: read(".github/workflows/ci.yml"),
    });
    expect(result).toMatchObject({
      ok: true,
      errors: [],
      summary: {
        engines: ">=20.12",
        nvmrc: "20.12.0",
        dockerfile: ["22-alpine"],
        ciMatrix: [20, 22],
      },
    });
  });

  it("fails when the Dockerfile image major is not allowed by engines", () => {
    const files = baseFiles();
    files.dockerfile = "FROM node:18-alpine AS build\nFROM node:18-alpine AS runtime\n";
    const result = validateNodeVersions(files);
    expect(result.ok).toBe(false);
    expect(result.errors.join("\n")).toMatch(/Dockerfile.*engines\.node.*package\.json/);
  });

  it("fails when the Dockerfile image major is missing from the CI matrix", () => {
    const files = baseFiles();
    files.dockerfile = "FROM node:24-alpine AS build\n";
    const result = validateNodeVersions(files);
    expect(result.ok).toBe(false);
    expect(result.errors.join("\n")).toMatch(/Dockerfile.*not in the CI matrix.*\.github\/workflows\/ci\.yml/);
  });

  it("fails when .nvmrc is below the engines floor and names .nvmrc", () => {
    const files = baseFiles();
    files.nvmrc = "18.20.0\n";
    const result = validateNodeVersions(files);
    expect(result.ok).toBe(false);
    expect(result.errors.join("\n")).toMatch(/\.nvmrc.*engines\.node.*package\.json/);
  });

  it("fails when the CI matrix includes a version below the engines floor", () => {
    const files = baseFiles();
    files.ciYml = `jobs:
  build:
    strategy:
      matrix:
        node-version: [18, 22]
`;
    const result = validateNodeVersions(files);
    expect(result.ok).toBe(false);
    expect(result.errors.join("\n")).toMatch(/\.github\/workflows\/ci\.yml.*Node 18.*package\.json/);
  });

  it("parses block-style CI matrices and ignores single tooling versions", () => {
    const ciYml = `jobs:
  build:
    strategy:
      matrix:
        node-version:
          - 20
          - 22
  docs:
    steps:
      - uses: actions/setup-node@v4
        with:
          node-version: 22
`;
    expect(parseCiNodeMatrix(ciYml)).toEqual([20, 22]);
  });
});
