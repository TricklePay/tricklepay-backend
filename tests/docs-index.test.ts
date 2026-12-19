import { access, readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const docsDirectory = fileURLToPath(new URL("../docs/", import.meta.url));
const indexPath = fileURLToPath(new URL("../docs/README.md", import.meta.url));

function markdownLinks(markdown: string): string[] {
  return [...markdown.matchAll(/\]\(([^)#]+\.md)(?:#[^)]+)?\)/g)].map((match) => match[1]!);
}

function indexListLinks(markdown: string): string[] {
  return [...markdown.matchAll(/^- \[[^\]]+\]\(([^)#]+\.md)(?:#[^)]+)?\)/gm)].map(
    (match) => match[1]!,
  );
}

describe("documentation index", () => {
  it("lists every document in docs/ except the index itself", async () => {
    const files = await readdir(docsDirectory);
    const documents = files.filter((name) => name.endsWith(".md") && name !== "README.md");
    const index = await readFile(indexPath, "utf8");
    const linked = new Set(indexListLinks(index));

    const missing = documents.filter((name) => !linked.has(name));
    expect(missing).toEqual([]);
  });

  it("does not list the same document twice", async () => {
    const index = await readFile(indexPath, "utf8");
    const linked = indexListLinks(index);
    const duplicates = linked.filter((name, position) => linked.indexOf(name) !== position);
    expect(duplicates).toEqual([]);
  });

  it("only links documents that exist", async () => {
    const index = await readFile(indexPath, "utf8");

    for (const name of markdownLinks(index)) {
      const target = resolve(docsDirectory, name);
      await expect(access(target), `${name} is linked from docs/README.md but does not exist`).resolves.toBeUndefined();
    }
  });
});
