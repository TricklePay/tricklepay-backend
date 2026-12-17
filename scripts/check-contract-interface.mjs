#!/usr/bin/env node

// Compares a downloaded tricklepay-contracts docs/interface.txt against the
// fixture in tests/fixtures/contract-interface.txt. Entry points (functions)
// and events (contractevent structs with their topics and fields) are compared
// independently of formatting and of the fixture's commit header comment.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ROOT = resolve(SCRIPT_DIR, "..");
export const DEFAULT_FIXTURE = resolve(DEFAULT_ROOT, "tests/fixtures/contract-interface.txt");

function normalizeWhitespace(value) {
  return value.replace(/\s+/g, " ").trim();
}

function normalizeParams(value) {
  return normalizeWhitespace(value)
    .replace(/\s*,\s*/g, ", ")
    .replace(/^,\s*/, "")
    .replace(/,\s*$/, "")
    .replace(/\(\s+/g, "(")
    .replace(/\s+\)/g, ")");
}

function parseTopics(attributes) {
  const match = /topics\s*=\s*\[([^\]]*)\]/.exec(attributes);
  if (!match) return [];
  return match[1]
    .split(",")
    .map((item) => item.trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean);
}

function parseEventFields(body) {
  const fields = [];
  let topicPending = false;
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("//")) continue;
    if (line.includes("#[topic]")) topicPending = true;
    const stripped = line.replace(/#\[[^\]]*\]/g, "").trim();
    if (stripped === "") continue;
    const match = /^pub\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.+?),?$/.exec(stripped);
    if (!match) continue;
    fields.push({
      name: match[1],
      type: normalizeWhitespace(match[2]),
      topic: topicPending,
    });
    topicPending = false;
  }
  return fields;
}

export function parseContractInterface(text) {
  // Strip line comments so header comments (Repository/Source/Commit) do not
  // participate in the comparison.
  const cleaned = text.replace(/\/\/[^\n]*/g, "");

  const entryPoints = new Map();
  const fnPattern = /\bfn\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([\s\S]*?)\)\s*(?:->\s*([^;]+?))?\s*;/g;
  for (const match of cleaned.matchAll(fnPattern)) {
    entryPoints.set(match[1], {
      name: match[1],
      params: normalizeParams(match[2]),
      returns: normalizeWhitespace(match[3] ?? ""),
    });
  }

  const events = new Map();
  const eventPattern =
    /#\[soroban_sdk::contractevent\(([\s\S]*?)\)\]\s*(?:#\[[^\]]*\]\s*)*pub\s+struct\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{([\s\S]*?)\}/g;
  for (const match of cleaned.matchAll(eventPattern)) {
    const name = match[2];
    events.set(name, {
      name,
      topics: parseTopics(match[1]),
      fields: parseEventFields(match[3]),
    });
  }

  return { entryPoints, events };
}

function stableSignature(value) {
  return JSON.stringify(value);
}

function diffSection(fixtureMap, upstreamMap, label) {
  const added = [];
  const removed = [];
  const changed = [];

  for (const name of [...upstreamMap.keys()].sort()) {
    if (!fixtureMap.has(name)) added.push(name);
  }
  for (const name of [...fixtureMap.keys()].sort()) {
    if (!upstreamMap.has(name)) removed.push(name);
  }
  for (const name of [...fixtureMap.keys()].sort()) {
    if (!upstreamMap.has(name)) continue;
    const before = fixtureMap.get(name);
    const after = upstreamMap.get(name);
    if (stableSignature(before) !== stableSignature(after)) {
      changed.push({ name, label, fixture: before, upstream: after });
    }
  }

  return { added, removed, changed };
}

export function compareContractInterfaces(fixtureText, upstreamText) {
  const fixture = parseContractInterface(fixtureText);
  const upstream = parseContractInterface(upstreamText);

  const entryPoints = diffSection(fixture.entryPoints, upstream.entryPoints, "entry point");
  const events = diffSection(fixture.events, upstream.events, "event");

  const ok =
    entryPoints.added.length === 0 &&
    entryPoints.removed.length === 0 &&
    entryPoints.changed.length === 0 &&
    events.added.length === 0 &&
    events.removed.length === 0 &&
    events.changed.length === 0;

  return {
    ok,
    entryPoints,
    events,
    counts: {
      fixtureEntryPoints: fixture.entryPoints.size,
      upstreamEntryPoints: upstream.entryPoints.size,
      fixtureEvents: fixture.events.size,
      upstreamEvents: upstream.events.size,
    },
  };
}

function formatDifference(result) {
  const lines = [];
  const sections = [
    ["Entry points", result.entryPoints],
    ["Events", result.events],
  ];
  for (const [title, section] of sections) {
    if (
      section.added.length === 0 &&
      section.removed.length === 0 &&
      section.changed.length === 0
    ) {
      continue;
    }
    lines.push(`${title}:`);
    for (const name of section.added) lines.push(`  + added in contracts repo: ${name}`);
    for (const name of section.removed) lines.push(`  - removed from contracts repo: ${name}`);
    for (const item of section.changed) {
      lines.push(`  ~ changed: ${item.name}`);
      lines.push(`      fixture:  ${stableSignature(item.fixture)}`);
      lines.push(`      upstream: ${stableSignature(item.upstream)}`);
    }
  }
  return lines;
}

function parseArgs(argv) {
  let upstreamPath = null;
  let fixturePath = DEFAULT_FIXTURE;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--fixture") {
      const value = argv[i + 1];
      if (!value) throw new Error("--fixture requires a path");
      fixturePath = resolve(value);
      i += 1;
    } else if (arg.startsWith("--")) {
      throw new Error(`Unknown argument: ${arg}`);
    } else if (upstreamPath === null) {
      upstreamPath = resolve(arg);
    } else {
      throw new Error(`Unexpected argument: ${arg}`);
    }
  }
  if (!upstreamPath) {
    throw new Error(
      "Usage: node scripts/check-contract-interface.mjs <downloaded-interface.txt> [--fixture <path>]"
    );
  }
  return { upstreamPath, fixturePath };
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }

  let result;
  try {
    const fixtureText = readFileSync(options.fixturePath, "utf8");
    const upstreamText = readFileSync(options.upstreamPath, "utf8");
    result = compareContractInterfaces(fixtureText, upstreamText);
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }

  if (
    result.counts.fixtureEntryPoints === 0 ||
    result.counts.upstreamEntryPoints === 0 ||
    result.counts.fixtureEvents === 0 ||
    result.counts.upstreamEvents === 0
  ) {
    console.error(
      "::error::Could not parse entry points and events from both files; " +
        `fixture counts: ${result.counts.fixtureEntryPoints} functions / ${result.counts.fixtureEvents} events, ` +
        `contracts counts: ${result.counts.upstreamEntryPoints} functions / ${result.counts.upstreamEvents} events.`
    );
    process.exit(1);
  }

  if (result.ok) {
    console.log(
      `Contract interface matches fixture (${result.counts.fixtureEntryPoints} entry points, ${result.counts.fixtureEvents} events).`
    );
    return;
  }

  console.error(`::error::Contract interface differs from ${options.fixturePath}:`);
  console.error(formatDifference(result).join("\n"));
  console.error(
    "Update tests/fixtures/contract-interface.txt and follow docs/contract-event-changes.md for any decoder, apply, schema or docs changes."
  );
  process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
