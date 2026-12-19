// @not-a-rule-suite: drives the clock-signature ratchet's --check on fixture trees; it walks no population and asserts no count.
/**
 * THE CLOCK-SIGNATURE CHECK JUDGES GROWTH, NOT SERIALIZED TEXT — W1-T16604.
 *
 * `--check` and `--no-record` used to compare JSON.stringify of the measured rows with JSON.stringify of the
 * committed baseline, so a baseline listing the same rows in another key order (or a row whose count had only
 * shrunk) exited 1 with an empty drift list. They now exit 1 only when growthRows(current, baseline) is non-empty.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
// @ts-ignore the executable .mjs module has no declaration file.
import { growthRows } from "#scripts/clock-signature-ratchet.mjs";

const SCRIPT = join(REPO_ROOT, "scripts", "clock-signature-ratchet.mjs");

function fixture(files: Record<string, string>, baseline: unknown) {
  const root = mkdtempSync(join(tmpdir(), "rmd-clock-growth-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const baselinePath = join(root, "baseline.json");
  writeFileSync(baselinePath, `${JSON.stringify(baseline, null, 2)}\n`);
  return { root, baselinePath };
}

function check(root: string, baselinePath: string, flag = "--check") {
  return spawnSync(process.execPath, [SCRIPT, "--root", root, "--baseline", baselinePath, flag], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
}

const row = (legacy: number, dateNow: number, newDate: number) => ({ legacy, dateNow, newDate });

test("W1-T16604 criterion 1: --check exits zero when the baseline lists the same rows in another key order", () => {
  const { root, baselinePath } = fixture(
    { "src/a.ts": "export const t = Date.now();\n", "src/b.ts": "export const d = new Date(0);\n" },
    { "src/b.ts": row(0, 0, 1), "src/a.ts": row(0, 1, 0) },
  );
  try {
    for (const flag of ["--check", "--no-record"]) {
      const result = check(root, baselinePath, flag);
      assert.equal(result.status, 0, `${flag}: ${result.stdout}\n${result.stderr}`);
      assert.match(result.stdout, /clock-signature-ratchet: OK/);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T16604 criterion 2: --check exits zero and names a shrunk baseline row as recordable, not as a failure", () => {
  const { root, baselinePath } = fixture(
    { "src/a.ts": "export const t = Date.now();\n" },
    { "src/a.ts": row(0, 3, 0), "src/gone.ts": row(0, 1, 0) },
  );
  try {
    const before = readFileSync(baselinePath, "utf8");
    const result = check(root, baselinePath);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /src\/a\.ts shrank or left the tree -- recordable/);
    assert.match(result.stdout, /src\/gone\.ts shrank or left the tree -- recordable/);
    assert.doesNotMatch(result.stderr, /CHECK FAILED/);
    assert.equal(readFileSync(baselinePath, "utf8"), before, "--check never writes the baseline");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T16604 criterion 3: --check exits one and names a grown row with its old and new counts", () => {
  const { root, baselinePath } = fixture(
    { "src/a.ts": "export const t = [Date.now(), Date.now(), Date.now()];\n" },
    { "src/a.ts": row(0, 1, 0) },
  );
  try {
    const result = check(root, baselinePath);
    assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stderr, /CHECK FAILED -- 1 growth\/new row change\(s\)/);
    assert.ok(
      result.stderr.includes(`src/a.ts: ${JSON.stringify(row(0, 1, 0))} -> ${JSON.stringify(row(0, 3, 0))}`),
      result.stderr,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T16604 criterion 5: --check refuses a brand-new row that is absent from the baseline", () => {
  const { root, baselinePath } = fixture(
    { "src/a.ts": "export const t = Date.now();\n", "src/fresh.ts": "export const n = new Date(1);\n" },
    { "src/a.ts": row(0, 1, 0) },
  );
  try {
    const result = check(root, baselinePath);
    assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
    assert.ok(result.stderr.includes(`src/fresh.ts: null -> ${JSON.stringify(row(0, 0, 1))}`), result.stderr);
    assert.doesNotMatch(result.stderr, /src\/a\.ts:/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T16604 criterion 4: growthRows judges per file key and per count field, never serialized text", () => {
  const baseline = { _comment: "ignored", "src/a.ts": row(1, 1, 1) };
  assert.deepEqual(growthRows({ "src/a.ts": row(1, 1, 1) }, baseline), []);
  assert.deepEqual(growthRows({ "src/a.ts": row(0, 0, 0) }, baseline), []);
  assert.deepEqual(growthRows({ "src/a.ts": row(1, 1, 2) }, baseline).map((g: { key: string }) => g.key), ["src/a.ts"]);
  assert.deepEqual(growthRows({ "src/new.ts": row(0, 1, 0) }, baseline).map((g: { key: string }) => g.key), ["src/new.ts"]);
});

test("W1-T16604 criterion 6: the committed clock-signature baseline lists its rows in sorted key order", () => {
  const keys = Object.keys(JSON.parse(readFileSync(join(REPO_ROOT, "scripts", "clock-signature-baseline.json"), "utf8")));
  assert.ok(keys.length > 0);
  assert.deepEqual(keys, [...keys].sort());
  const result = check(REPO_ROOT, join(REPO_ROOT, "scripts", "clock-signature-baseline.json"));
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
});
