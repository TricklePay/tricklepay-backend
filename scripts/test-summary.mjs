#!/usr/bin/env node

// Renders Vitest's JUnit XML report as a Markdown summary: failed tests and the
// five slowest tests. CI appends the output to the job summary so a failed pull
// request can be diagnosed without downloading the artifact.
//
// Usage: node scripts/test-summary.mjs [path/to/report.xml] [title]

import { existsSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

function decodeXml(value) {
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function parseAttributes(raw) {
  const attrs = {};
  for (const match of raw.matchAll(/([A-Za-z_:][\w:.-]*)="([^"]*)"/g)) {
    attrs[match[1]] = decodeXml(match[2]);
  }
  return attrs;
}

export function parseJunit(xml) {
  const tests = [];
  const testcasePattern = /<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g;

  for (const match of xml.matchAll(testcasePattern)) {
    const attrs = parseAttributes(match[1]);
    const body = match[2] ?? "";
    const failureMatch = body.match(/<(failure|error)\b([^>]*)(?:\/>|>([\s\S]*?)<\/\1>)/);
    let failure = null;
    if (failureMatch) {
      const failureAttrs = parseAttributes(failureMatch[2] ?? "");
      const rawMessage = failureAttrs.message ?? failureMatch[3] ?? "";
      const message = decodeXml(rawMessage)
        .replace(/\s+/g, " ")
        .trim();
      failure = message || "Test failed";
    }

    tests.push({
      classname: attrs.classname ?? "",
      name: attrs.name ?? "Unnamed test",
      time: Number.parseFloat(attrs.time ?? "0") || 0,
      failure,
      skipped: /<skipped\b/.test(body),
    });
  }

  return tests;
}

function testLabel(test) {
  return test.classname ? `${test.classname} > ${test.name}` : test.name;
}

function inlineCode(text) {
  return String(text).replace(/`/g, "'").replace(/\|/g, "\\|");
}

function formatDuration(seconds) {
  const ms = seconds * 1000;
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
  if (ms >= 1) return `${ms.toFixed(0)} ms`;
  return `${ms.toFixed(2)} ms`;
}

export function renderTestSummary(tests, { title = "Test results" } = {}) {
  const failed = tests.filter((test) => test.failure !== null);
  const skipped = tests.filter((test) => test.skipped).length;
  const passed = tests.length - failed.length - skipped;

  const lines = [
    `## ${title}`,
    "",
    `**${passed} passed**, **${failed.length} failed**, **${skipped} skipped** (${tests.length} total)`,
    "",
    "### Failed tests",
    "",
  ];

  if (failed.length === 0) {
    lines.push("None.", "");
  } else {
    for (const test of failed) {
      const message = test.failure.replace(/\s+/g, " ").slice(0, 300);
      lines.push(`- \`${inlineCode(testLabel(test))}\` — ${message}`);
    }
    lines.push("");
  }

  const slowest = [...tests].sort((a, b) => b.time - a.time).slice(0, 5);
  lines.push("### Five slowest tests", "");
  if (slowest.length === 0) {
    lines.push("No tests were recorded.", "");
  } else {
    lines.push("| Test | Duration |", "| --- | ---: |");
    for (const test of slowest) {
      lines.push(`| \`${inlineCode(testLabel(test))}\` | ${formatDuration(test.time)} |`);
    }
    lines.push("");
  }

  return lines.join("\n") + "\n";
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const reportPath = process.argv[2] ?? "test-results.xml";
  const title = process.argv[3] ?? "Test results";

  if (!existsSync(reportPath)) {
    process.stdout.write(
      `## ${title}\n\nNo JUnit report was produced at \`${reportPath}\`; tests may not have run.\n`,
    );
    process.exit(0);
  }

  const tests = parseJunit(readFileSync(reportPath, "utf8"));
  process.stdout.write(renderTestSummary(tests, { title }));
}
