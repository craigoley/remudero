import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync, type Dirent } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

// @ts-expect-error -- native JavaScript scripts are outside the TypeScript project.
const { listSuites } = (await import("#scripts/clock-sweep.mjs")) as {
  listSuites: (root?: string, readDirectory?: (dir: string, options: { withFileTypes: true }) => Dirent[]) => string[];
};

test("W1-T19819 criterion 1: the clock sweep walk never enters a short-lived test directory", () => {
  for (const prefix of [".tmp-", "mutants-"]) {
    const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}clock-walk-`));
    try {
      const parent = join(root, "nested");
      const fleeting = join(parent, `${prefix}probe`);
      mkdirSync(fleeting, { recursive: true });
      writeFileSync(join(fleeting, "hidden.test.ts"), "");
      writeFileSync(join(parent, "kept.test.ts"), "");
      const visited: string[] = [];
      const readDirectory = (dir: string, options: { withFileTypes: true }) => {
        visited.push(dir);
        const entries = readdirSync(dir, options);
        if (dir === parent) rmSync(fleeting, { recursive: true });
        return entries;
      };
      assert.deepEqual(listSuites(root, readDirectory), ["nested/kept"]);
      assert.deepEqual(visited, [root, parent]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("W1-T19819 invariant: every suite outside a short-lived directory is still listed", () => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}clock-walk-`));
  const kept = ["z.test.ts", "nested/a.test.ts", ".tmp/inside.test.ts", "mutants/inside.test.ts",
    "nested/.tmp-file.test.ts", "mutants-file.test.ts", "ordinary.tmp-dir/inside.test.ts"];
  try {
    for (const file of [...kept, ".tmp-probe/hidden.test.ts", "nested/mutants-probe/hidden.test.ts",
      "fixtures/hidden.test.ts", "nested/node_modules/hidden.test.ts", "nested/other.ts"]) {
      const path = join(root, file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "");
    }
    assert.deepEqual(listSuites(root), kept.map((file) => file.replace(/\.test\.ts$/, "")).sort());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
