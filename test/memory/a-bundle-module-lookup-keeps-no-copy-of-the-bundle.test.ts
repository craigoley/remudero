// On 2026-12-05 a heap snapshot of the core daemon held a second 39.6 MB copy of its own bundle text: spawnSite's
// bundle-header lookup kept each module name as a slice of the whole file it read, so the file stayed resident.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

test("bundle header criterion 1: naming a frame's bundle module keeps no copy of the bundle's text", () => {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}bundle-header-`));
  try {
    // A 16 MB bundle with a module header every 1,000 lines, reached through 8 names: a lookup that kept the text would
    // hold 8 copies (128 MB) after a collection; one that keeps only the names holds a few kilobytes.
    const lines: string[] = [];
    for (let i = 0; i < 160_000; i++) lines.push(i % 1000 === 0 ? `// src/lib/module-number-${i}.ts` : `var v${i} = "${"x".repeat(90)}";`);
    const bundle = join(dir, "bundle.mjs");
    writeFileSync(bundle, lines.join("\n"));
    const names = Array.from({ length: 8 }, (_, i) => { const name = join(dir, `bundle-${i}.mjs`); symlinkSync(bundle, name); return name; });
    const script = join(dir, "measure.mts");
    writeFileSync(script, `
      import { spawnSite } from ${JSON.stringify(pathToFileURL(join(REPO_ROOT, "src/lib/worker-heaps.ts")).href)};
      const names = ${JSON.stringify(names)};
      globalThis.gc(); globalThis.gc();
      const before = process.memoryUsage().heapUsed;
      const sites = names.map((name) => spawnSite("Error\\n    at caller (" + name + ":150500:3)"));
      globalThis.gc(); globalThis.gc();
      console.log(JSON.stringify({ sites, grew: process.memoryUsage().heapUsed - before }));
    `);
    const out = JSON.parse(execFileSync(process.execPath, ["--expose-gc", "--import", "tsx", script], { cwd: REPO_ROOT, encoding: "utf8" }));
    assert.deepEqual(out.sites, names.map(() => "module-number-150000:caller"), "positive control: each frame is named by its bundle header");
    assert.ok(out.grew < 32 * 2 ** 20, `the heap kept ${(out.grew / 2 ** 20).toFixed(1)} MB after naming 8 bundle frames`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
