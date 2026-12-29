import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { getImportantFiles } from "../src/utils/github.ts";
import type { TreeItem } from "../src/types.ts";

function blob(path: string, size = 500): TreeItem {
  return { path, type: "blob", sha: path, size };
}

describe("getImportantFiles directory ignorePatterns", () => {
  it("keeps source files in directories ending with out, build, dist, or node_modules", () => {
    const tree: TreeItem[] = [
      blob("src/layout/Header.tsx"),
      blob("src/about/page.tsx"),
      blob("src/checkout/index.ts"),
      blob("src/rebuild/worker.ts"),
      blob("src/redist/cache.ts"),
      blob("src/my_node_modules/helper.ts"),
      blob("src/index.ts")
    ];

    const selected = getImportantFiles(tree, 15).map((f) => f.path);

    for (const expected of [
      "src/layout/Header.tsx",
      "src/about/page.tsx",
      "src/checkout/index.ts",
      "src/rebuild/worker.ts",
      "src/redist/cache.ts",
      "src/my_node_modules/helper.ts",
      "src/index.ts"
    ]) {
      assert.ok(
        selected.includes(expected),
        `Expected "${expected}" to be included, got: ${JSON.stringify(selected)}`
      );
    }
  });

  it("still ignores actual root and nested dist, build, out, and node_modules directories", () => {
    const tree: TreeItem[] = [
      blob("dist/bundle.js"),
      blob("packages/web/dist/index.js"),
      blob("build/app.js"),
      blob("packages/web/build/app.js"),
      blob("out/index.html"),
      blob("apps/site/out/index.html"),
      blob("node_modules/pkg/index.js"),
      blob("packages/web/node_modules/pkg/index.js"),
      blob("src/index.ts")
    ];

    const selected = getImportantFiles(tree, 15).map((f) => f.path);

    assert.deepEqual(selected, ["src/index.ts"]);
  });
});
