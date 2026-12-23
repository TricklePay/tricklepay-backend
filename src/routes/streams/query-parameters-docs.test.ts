import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

function parseDocumentedParams(markdown: string): string[] {
  const params: string[] = [];
  for (const line of markdown.split("\n")) {
    const match = /^\|\s*`([a-zA-Z0-9_]+)`\s*\|/.exec(line.trim());
    if (match) params.push(match[1]);
  }
  return params.sort();
}

function parseListQueryParams(tsSource: string): string[] {
  const ifaceMatch = /interface ListStreamsQuery\s*\{([\s\S]*?)\}/.exec(tsSource);
  if (!ifaceMatch) throw new Error("ListStreamsQuery interface not found");
  const params: string[] = [];
  for (const line of ifaceMatch[1].split("\n")) {
    const match = /^\s*([a-zA-Z0-9_]+)\??:/.exec(line);
    if (match) params.push(match[1]);
  }
  return params.sort();
}

describe("query-parameters.md parity (#952)", () => {
  it("documents every query parameter in ListStreamsQuery without missing or extra entries", () => {
    const root = process.cwd();
    const doc = fs.readFileSync(path.join(root, "docs/query-parameters.md"), "utf8");
    const route = fs.readFileSync(path.join(root, "src/routes/streams/list.ts"), "utf8");

    const documented = parseDocumentedParams(doc);
    const schemaParams = parseListQueryParams(route);

    const missing = schemaParams.filter((p) => !documented.includes(p));
    const extra = documented.filter((p) => !schemaParams.includes(p));

    expect(missing, `Missing in docs/query-parameters.md: ${missing.join(", ")}`).toEqual([]);
    expect(extra, `Extra in docs/query-parameters.md: ${extra.join(", ")}`).toEqual([]);
  });
});
