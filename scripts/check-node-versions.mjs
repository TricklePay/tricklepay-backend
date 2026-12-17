#!/usr/bin/env node

// Checks that the four places naming a Node version agree:
//   - Dockerfile (node:<version>-... base images)
//   - .nvmrc (local dev default)
//   - package.json engines.node (minimum supported)
//   - .github/workflows/ci.yml test matrix
//
// The Dockerfile image major must satisfy engines.node and appear in the CI
// matrix. The other versions are checked against the same policy so a single
// edit to any one file cannot silently drift. See docs/node-version-policy.md.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ROOT = resolve(SCRIPT_DIR, "..");

const FILES = {
  dockerfile: "Dockerfile",
  nvmrc: ".nvmrc",
  packageJson: "package.json",
  ciYml: ".github/workflows/ci.yml",
};

function parseVersionPrefix(value, context) {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(value.trim());
  if (!match) {
    throw new Error(`${context}: could not parse Node version "${value}"`);
  }
  return {
    raw: value.trim(),
    major: Number(match[1]),
    minor: match[2] === undefined ? undefined : Number(match[2]),
    patch: match[3] === undefined ? undefined : Number(match[3]),
  };
}

export function parseEnginesFloor(spec) {
  if (typeof spec !== "string" || spec.trim() === "") {
    throw new Error(`package.json: "engines.node" is missing or empty`);
  }
  const match = /(?:^|\s)(?:>=|>|\^|~)?\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(spec);
  if (!match) {
    throw new Error(`package.json: could not parse "engines.node" value "${spec}"`);
  }
  return {
    raw: spec.trim(),
    major: Number(match[1]),
    minor: match[2] === undefined ? 0 : Number(match[2]),
    patch: match[3] === undefined ? 0 : Number(match[3]),
  };
}

export function parseDockerfileNodeVersions(content) {
  const versions = [];
  const lines = content.split(/\r?\n/);
  for (const line of lines) {
    // Matches `FROM node:22-alpine`, `FROM --platform=... node:22.11.0-bookworm-slim`, etc.
    const match = /^\s*FROM\s+(?:--\S+\s+)*node:([^\s@]+)/i.exec(line);
    if (!match) continue;
    const tag = match[1];
    if (!/^v?\d/.test(tag)) {
      throw new Error(
        `Dockerfile: node:${tag} does not start with a numeric major version; use node:<major>-<variant> (for example node:22-alpine)`
      );
    }
    versions.push(parseVersionPrefix(tag, "Dockerfile"));
  }
  return versions;
}

export function parseNvmrc(content) {
  const line = content
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .find((entry) => entry !== "" && !entry.startsWith("#"));
  if (!line) {
    throw new Error(".nvmrc: file is empty; pin a Node version such as 20.12.0");
  }
  return parseVersionPrefix(line, ".nvmrc");
}

export function parseCiNodeMatrix(content) {
  const lines = content.split(/\r?\n/);
  const versions = new Set();
  const indentOf = (line) => /^\s*/.exec(line)[0].length;

  for (let i = 0; i < lines.length; i += 1) {
    const matrixMatch = /^(\s*)matrix:\s*(?:#.*)?$/.exec(lines[i]);
    if (!matrixMatch) continue;

    const matrixIndent = indentOf(lines[i]);
    for (let j = i + 1; j < lines.length; j += 1) {
      const line = lines[j];
      if (line.trim() === "" || line.trim().startsWith("#")) continue;
      if (indentOf(line) <= matrixIndent) break;

      const versionMatch = /^(\s*)node-version:\s*(.*)$/.exec(line);
      if (!versionMatch) continue;

      const value = versionMatch[2].replace(/\s+#.*$/, "").trim();
      if (value.startsWith("[") && value.endsWith("]")) {
        const items = value
          .slice(1, -1)
          .split(",")
          .map((item) => item.trim().replace(/^['"]|['"]$/g, ""))
          .filter(Boolean);
        for (const item of items) {
          versions.add(parseVersionPrefix(item, ".github/workflows/ci.yml").major);
        }
      } else if (value !== "") {
        versions.add(parseVersionPrefix(value, ".github/workflows/ci.yml").major);
      } else {
        // Block style:
        //   node-version:
        //     - 20
        //     - 22
        const valueIndent = indentOf(line);
        for (let k = j + 1; k < lines.length; k += 1) {
          const itemLine = lines[k];
          if (itemLine.trim() === "" || itemLine.trim().startsWith("#")) continue;
          if (indentOf(itemLine) <= valueIndent) break;
          const itemMatch = /^\s*-\s*(.+?)\s*(?:#.*)?$/.exec(itemLine);
          if (!itemMatch) continue;
          const item = itemMatch[1].trim().replace(/^['"]|['"]$/g, "");
          versions.add(parseVersionPrefix(item, ".github/workflows/ci.yml").major);
        }
      }
    }
  }

  return [...versions].sort((a, b) => a - b);
}

export function satisfiesEnginesFloor(version, floor) {
  if (version.major !== floor.major) return version.major > floor.major;
  // A major-only version (for example the CI matrix entry `20` or
  // `node:22-alpine`) can resolve to any minor/patch release of that major.
  if (version.minor === undefined) return true;
  if (version.minor !== floor.minor) return version.minor > floor.minor;
  if (version.patch === undefined) return true;
  return version.patch >= floor.patch;
}

export function validateNodeVersions({ dockerfile, nvmrc, packageJson, ciYml }) {
  const errors = [];
  const dockerVersions = parseDockerfileNodeVersions(dockerfile);
  const nvmVersion = parseNvmrc(nvmrc);
  const parsedPackage = JSON.parse(packageJson);
  const enginesSpec = parsedPackage?.engines?.node;
  const floor = parseEnginesFloor(enginesSpec);
  const ciMatrix = parseCiNodeMatrix(ciYml);

  if (dockerVersions.length === 0) {
    errors.push(
      `Dockerfile: no FROM node:<version> stage found; add a node:<version> base image such as node:22-alpine.`
    );
  }

  if (ciMatrix.length === 0) {
    errors.push(
      `.github/workflows/ci.yml: no strategy.matrix node-version entries found; add the supported Node majors (for example [20, 22]).`
    );
  }

  const dockerMajors = [...new Set(dockerVersions.map((version) => version.major))];
  if (dockerMajors.length > 1) {
    errors.push(
      `Dockerfile: stages use different Node major versions (${dockerMajors.join(", ")}); use the same node:<major>-<variant> image in every stage.`
    );
  }

  for (const version of dockerVersions) {
    if (!satisfiesEnginesFloor(version, floor)) {
      errors.push(
        `Dockerfile: node:${version.raw} does not satisfy engines.node "${enginesSpec}" in package.json; update the Dockerfile base image or package.json "engines.node" so they agree.`
      );
    }
    if (ciMatrix.length > 0 && !ciMatrix.includes(version.major)) {
      errors.push(
        `Dockerfile: node:${version.raw} (major ${version.major}) is not in the CI matrix (${ciMatrix.join(", ")}) in .github/workflows/ci.yml; add ${version.major} to the matrix in .github/workflows/ci.yml or change the Dockerfile base image so they agree.`
      );
    }
  }

  if (!satisfiesEnginesFloor(nvmVersion, floor)) {
    errors.push(
      `.nvmrc: pins ${nvmVersion.raw}, which does not satisfy engines.node "${enginesSpec}" in package.json; update .nvmrc or package.json "engines.node" so they agree.`
    );
  }
  if (ciMatrix.length > 0 && !ciMatrix.includes(nvmVersion.major)) {
    errors.push(
      `.nvmrc: pins ${nvmVersion.raw} (major ${nvmVersion.major}), which is not in the CI matrix (${ciMatrix.join(", ")}) in .github/workflows/ci.yml; update .nvmrc or .github/workflows/ci.yml so they agree.`
    );
  }

  for (const major of ciMatrix) {
    if (!satisfiesEnginesFloor({ major, minor: undefined, patch: undefined }, floor)) {
      errors.push(
        `.github/workflows/ci.yml: Node ${major} in the CI matrix is below engines.node "${enginesSpec}" in package.json; update the matrix in .github/workflows/ci.yml or package.json "engines.node" so they agree.`
      );
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    summary: {
      engines: enginesSpec,
      nvmrc: nvmVersion.raw,
      dockerfile: [...new Set(dockerVersions.map((version) => version.raw))],
      ciMatrix,
    },
  };
}

export function loadNodeVersionFiles(root = DEFAULT_ROOT) {
  const read = (relativePath) => readFileSync(resolve(root, relativePath), "utf8");
  return {
    dockerfile: read(FILES.dockerfile),
    nvmrc: read(FILES.nvmrc),
    packageJson: read(FILES.packageJson),
    ciYml: read(FILES.ciYml),
  };
}

function main() {
  let result;
  try {
    result = validateNodeVersions(loadNodeVersionFiles());
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }

  if (!result.ok) {
    for (const error of result.errors) {
      console.error(`::error::${error}`);
    }
    process.exit(1);
  }

  const { summary } = result;
  console.log(
    `Node versions agree: Dockerfile [${summary.dockerfile.join(", ")}], .nvmrc ${summary.nvmrc}, ` +
      `engines.node ${summary.engines}, CI matrix [${summary.ciMatrix.join(", ")}].`
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
