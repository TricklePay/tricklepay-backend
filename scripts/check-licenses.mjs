#!/usr/bin/env node

// Lists the licenses of every production dependency in package-lock.json and
// fails when a dependency's license is denied or not on the allow list. The
// policy lives in .license-policy.json. See CONTRIBUTING.md ("Dependency
// License Policy").

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ROOT = resolve(SCRIPT_DIR, "..");
const DEFAULT_POLICY_PATH = ".license-policy.json";
const DEFAULT_LOCK_PATH = "package-lock.json";

export function extractLicense(entry) {
  if (typeof entry?.license === "string" && entry.license.trim() !== "") {
    return entry.license.trim();
  }
  if (entry?.license && typeof entry.license === "object" && typeof entry.license.type === "string") {
    return entry.license.type.trim();
  }
  if (Array.isArray(entry?.licenses) && entry.licenses.length > 0) {
    const types = entry.licenses
      .map((item) => (typeof item === "string" ? item : item?.type))
      .filter((item) => typeof item === "string" && item.trim() !== "");
    if (types.length > 0) return types.join(" OR ");
  }
  return "UNKNOWN";
}

function splitTopLevel(expression, operator) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < expression.length; i += 1) {
    const char = expression[i];
    if (char === "(") depth += 1;
    else if (char === ")") depth = Math.max(0, depth - 1);
    else if (depth === 0) {
      const slice = expression.slice(i);
      const match = new RegExp(`^\\s+${operator}\\s+`, "i").exec(slice);
      if (match) {
        parts.push(expression.slice(start, i).trim());
        i += match[0].length - 1;
        start = i + 1;
      }
    }
  }
  parts.push(expression.slice(start).trim());
  return parts.filter((part) => part !== "");
}

function stripOuterParentheses(expression) {
  let result = expression.trim();
  while (result.startsWith("(") && result.endsWith(")")) {
    let depth = 0;
    let closesAtEnd = false;
    for (let i = 0; i < result.length; i += 1) {
      if (result[i] === "(") depth += 1;
      else if (result[i] === ")") {
        depth -= 1;
        if (depth === 0) {
          closesAtEnd = i === result.length - 1;
          break;
        }
      }
    }
    if (!closesAtEnd) break;
    result = result.slice(1, -1).trim();
  }
  return result;
}

export function evaluateLicense(expression, policy) {
  const allowed = new Set(policy.allowed.map((item) => item.trim().toUpperCase()));
  const denied = new Set(policy.denied.map((item) => item.trim().toUpperCase()));

  function evaluate(raw) {
    const expressionValue = stripOuterParentheses(raw);
    if (expressionValue === "") return "unknown";

    const orParts = splitTopLevel(expressionValue, "OR");
    if (orParts.length > 1) {
      const statuses = orParts.map((part) => evaluate(part));
      if (statuses.includes("allowed")) return "allowed";
      if (statuses.includes("denied")) return "denied";
      return "unknown";
    }

    const andParts = splitTopLevel(expressionValue, "AND");
    if (andParts.length > 1) {
      const statuses = andParts.map((part) => evaluate(part));
      if (statuses.every((status) => status === "allowed")) return "allowed";
      if (statuses.includes("denied")) return "denied";
      return "unknown";
    }

    // Exceptions (for example "GPL-2.0-only WITH Classpath-exception-2.0") do
    // not remove the base license's obligations; evaluate the base license.
    const base = expressionValue.replace(/\s+WITH\s+.*$/i, "").trim();
    if (base === "") return "unknown";
    const normalized = base.toUpperCase();
    if (denied.has(normalized)) return "denied";
    if (allowed.has(normalized)) return "allowed";
    return "unknown";
  }

  return evaluate(String(expression ?? "").trim() || "UNKNOWN");
}

export function resolvePackageKey(fromKey, dependencyName, packages) {
  let base = fromKey;
  for (;;) {
    const candidate = `${base ? `${base}/` : ""}node_modules/${dependencyName}`;
    if (packages[candidate]) return candidate;
    if (base === "") return null;
    const marker = "/node_modules/";
    const index = base.lastIndexOf(marker);
    base = index === -1 ? "" : base.slice(0, index);
  }
}

export function collectProductionDependencies(lock) {
  const packages = lock.packages ?? {};
  const root = packages[""] ?? {};
  const resolved = new Map();
  const queue = [];

  const enqueue = (fromKey, entry) => {
    for (const name of Object.keys(entry.dependencies ?? {})) {
      queue.push({ name, fromKey, optional: false });
    }
    for (const name of Object.keys(entry.optionalDependencies ?? {})) {
      queue.push({ name, fromKey, optional: true });
    }
  };

  enqueue("", root);

  while (queue.length > 0) {
    const { name, fromKey, optional } = queue.shift();
    const key = resolvePackageKey(fromKey, name, packages);
    if (!key) {
      if (!optional) {
        throw new Error(
          `package-lock.json: missing resolved entry for dependency "${name}" (required by "${fromKey || "root"}")`
        );
      }
      continue;
    }
    if (resolved.has(key)) continue;
    const entry = packages[key];
    const packageName = entry.name ?? name;
    resolved.set(key, {
      name: packageName,
      version: entry.version ?? "",
      path: key,
      license: extractLicense(entry),
    });
    enqueue(key, entry);
  }

  return [...resolved.values()].sort(
    (a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version)
  );
}

export function validatePolicy(policy) {
  if (!policy || !Array.isArray(policy.allowed) || !Array.isArray(policy.denied)) {
    throw new Error(`${DEFAULT_POLICY_PATH}: expected "allowed" and "denied" arrays`);
  }
  const allowed = new Set(policy.allowed.map((item) => String(item).trim().toUpperCase()));
  const overlap = policy.denied
    .map((item) => String(item).trim().toUpperCase())
    .filter((item) => allowed.has(item));
  if (overlap.length > 0) {
    throw new Error(
      `${DEFAULT_POLICY_PATH}: license(s) listed in both allowed and denied: ${[...new Set(overlap)].join(", ")}`
    );
  }
}

export function checkLicenses({ lock, policy }) {
  validatePolicy(policy);
  const dependencies = collectProductionDependencies(lock);
  const packages = dependencies.map((dependency) => ({
    ...dependency,
    status: evaluateLicense(dependency.license, policy),
  }));
  const violations = packages.filter((item) => item.status !== "allowed");
  const counts = {
    checked: packages.length,
    allowed: packages.filter((item) => item.status === "allowed").length,
    denied: packages.filter((item) => item.status === "denied").length,
    unknown: packages.filter((item) => item.status === "unknown").length,
  };
  return { ok: violations.length === 0, counts, packages, violations };
}

function markdownReport(result) {
  const lines = [
    "### Production dependency licenses",
    "",
    `Checked ${result.counts.checked} production dependencies: ` +
      `${result.counts.allowed} allowed, ${result.counts.denied} denied, ${result.counts.unknown} unknown.`,
    "",
  ];
  if (result.violations.length > 0) {
    lines.push("| Package | Version | License | Status |", "|---|---|---|---|");
    for (const item of result.violations) {
      lines.push(`| ${item.name} | ${item.version} | ${item.license} | ${item.status} |`);
    }
  } else {
    lines.push("No denied or unknown licenses found.");
  }
  return `${lines.join("\n")}\n`;
}

function printReport(result) {
  const rows = result.packages.map(
    (item) => `${item.name}@${item.version}: ${item.license} (${item.status})`
  );
  console.log(rows.join("\n"));
  console.log(
    `\nChecked ${result.counts.checked} production dependencies: ` +
      `${result.counts.allowed} allowed, ${result.counts.denied} denied, ${result.counts.unknown} unknown.`
  );
}

function parseArgs(argv) {
  const options = { root: DEFAULT_ROOT, report: null, summary: null, lock: null, policy: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--report" || arg === "--summary" || arg === "--lock" || arg === "--policy" || arg === "--root") {
      const value = argv[i + 1];
      if (!value) throw new Error(`${arg} requires a path`);
      i += 1;
      if (arg === "--root") options.root = resolve(value);
      else options[arg.slice(2)] = value;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }

  const lockPath = resolve(options.root, options.lock ?? DEFAULT_LOCK_PATH);
  const policyPath = resolve(options.root, options.policy ?? DEFAULT_POLICY_PATH);

  let result;
  try {
    const lock = JSON.parse(readFileSync(lockPath, "utf8"));
    const policy = JSON.parse(readFileSync(policyPath, "utf8"));
    result = checkLicenses({ lock, policy });
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }

  printReport(result);

  if (options.report) {
    const reportPath = resolve(options.report);
    const report = {
      generatedAt: new Date().toISOString(),
      policy: {
        path: options.policy ?? DEFAULT_POLICY_PATH,
      },
      counts: result.counts,
      packages: result.packages,
      violations: result.violations,
    };
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  }

  if (options.summary) {
    const summaryPath = resolve(options.summary);
    const markdown = markdownReport(result);
    // GITHUB_STEP_SUMMARY is a file path on CI; append to it when present.
    try {
      const existing = readFileSync(summaryPath, "utf8");
      writeFileSync(summaryPath, `${existing}${markdown}`);
    } catch {
      writeFileSync(summaryPath, markdown);
    }
    console.log(markdown);
  }

  if (!result.ok) {
    for (const violation of result.violations) {
      const action =
        violation.status === "denied"
          ? `is denied by ${options.policy ?? DEFAULT_POLICY_PATH}`
          : `is not in the allow list in ${options.policy ?? DEFAULT_POLICY_PATH}`;
      console.error(
        `::error::${violation.name}@${violation.version} uses license "${violation.license}", which ${action}; update the dependency or the policy file.`
      );
    }
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
