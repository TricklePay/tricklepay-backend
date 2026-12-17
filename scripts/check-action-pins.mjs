#!/usr/bin/env node

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const USES_LINE = /^\s*(?:-\s+)?uses:\s*([^\s#]+)(?:\s+#\s*(\S.*?))?\s*$/;
const SHA_REF = /^[^@]+@[0-9a-f]{40}$/;
const TAG_COMMENT = /^v\d+(?:\.\d+)*(?:[-+][0-9A-Za-z.-]+)?$/;

export function findUnpinnedUses(content) {
  const findings = [];
  content.split(/\r?\n/).forEach((line, index) => {
    if (/^\s*#/.test(line)) return;
    const match = line.match(USES_LINE);
    if (!match) return;

    const [, ref, comment] = match;
    if (ref.startsWith("./")) return;

    if (!SHA_REF.test(ref)) {
      findings.push({
        line: index + 1,
        ref,
        message: "must be pinned to a full 40-character commit SHA",
      });
      return;
    }

    if (!comment || !TAG_COMMENT.test(comment.trim())) {
      findings.push({
        line: index + 1,
        ref,
        message: "must have the release tag in a comment, for example `# v4.4.0`",
      });
    }
  });
  return findings;
}

export function checkWorkflows(directory) {
  const findings = [];
  const files = readdirSync(directory)
    .filter((name) => /\.ya?ml$/.test(name))
    .sort();

  for (const file of files) {
    const content = readFileSync(join(directory, file), "utf8");
    for (const finding of findUnpinnedUses(content)) {
      findings.push({ file, ...finding });
    }
  }
  return findings;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const directory = process.argv[2] ?? ".github/workflows";
  const findings = checkWorkflows(directory);

  if (findings.length > 0) {
    for (const finding of findings) {
      const path = join(directory, finding.file);
      console.error(
        `::error file=${path},line=${finding.line}::${finding.ref} ${finding.message}`
      );
    }
    console.error(
      `${findings.length} unpinned action reference(s). Pin every remote action to a full commit SHA with its release tag in a comment (see docs/dependency-updates.md#github-actions-pins).`
    );
    process.exit(1);
  }

  console.log("All GitHub Actions references are pinned to full commit SHAs.");
}
