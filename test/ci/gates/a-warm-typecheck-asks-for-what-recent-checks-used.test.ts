// A warm type check asks the host for the memory recent checks really used, also after the ledger has rolled over.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  installedTypescriptVersion, keepTypecheckWarmPeak, learnedTypecheckWarmPeakBytes, TYPECHECK_BUILDINFO_NAME, TYPECHECK_COLD_PEAK_BYTES,
  typecheckWarmPeaksPath, type TypecheckPeakRow,
} from "#src/lib/typecheck-buildinfo.js";
import { runTypecheck, typecheckAdmissionPeak, typecheckPeakWriter } from "#src/lib/typecheck-run.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const MiB = 1024 ** 2;
const GiB = 1024 ** 3;

const row = (bytes: number | "unknown", warm = true): TypecheckPeakRow =>
  ({ step: "typecheck.peak", entry: "merge-probe", warm, peak_rss_bytes: bytes });

/** A tree whose next check runs warm, and its own ledger path. */
function warmTree(t: TestContext): { root: string; ledger: string } {
  const root = ownedFixtureDir(t, "warm-peak").dir;
  mkdirSync(join(root, ".git"));
  symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"));
  writeFileSync(join(root, "tsconfig.json"), "{}\n");
  writeFileSync(join(root, ".git", TYPECHECK_BUILDINFO_NAME), JSON.stringify({
    version: installedTypescriptVersion(root), fileNames: ["a.ts"], fileInfos: ["hash"],
  }));
  return { root, ledger: writeLedger([], { dir: join(root, "state"), scope: t }).path };
}

/** What `run` wrote to stderr. */
function stderrOf(t: TestContext, run: () => void): string {
  const said: string[] = [];
  const mocked = t.mock.method(process.stderr, "write", (chunk: string | Uint8Array) => { said.push(String(chunk)); return true; });
  try {
    run();
  } finally {
    mocked.mock.restore();
  }
  return said.join("");
}

test("a warm check asks for what recent checks used after the ledger has rolled over", (t) => {
  const { root, ledger } = warmTree(t);
  const write = typecheckPeakWriter(root);
  for (let i = 1; i <= 60; i++) write(row(i * MiB));
  assert.equal(readFileSync(ledger, "utf8").split("\n").filter(Boolean).length, 60, "every row still reaches the ledger");
  writeFileSync(ledger, "");

  assert.equal(typecheckAdmissionPeak(root, true), 57 * MiB);
  assert.equal(typecheckAdmissionPeak(root, false), TYPECHECK_COLD_PEAK_BYTES, "a cold check still asks for the cold peak");
});

test("a warm check starts at once in room for its real use but not for the cold figure", (t) => {
  const { root, ledger } = warmTree(t);
  for (let i = 0; i < 60; i++) keepTypecheckWarmPeak(ledger, row(1.5 * GiB));
  const slots = join(root, "slots");
  mkdirSync(slots);
  // A live peer holds 1 GiB of the 3 GiB free, so 1.5 GiB more fits and the cold figure does not.
  writeFileSync(join(slots, "static-00000000-0000-4000-8000-000000000000.json"), JSON.stringify({
    pid: process.pid, host: "h", bootId: "b", startedAt: "2026-01-01T00:00:00.000Z", heartbeatAt: "2026-01-01T00:00:00.000Z",
    label: "peer", memoryBytes: GiB, admittedAt: "2026-01-01T00:00:00.000Z",
  }));
  const asked: number[] = [];
  const lines: string[] = [];
  const code = runTypecheck(root, [], {
    spawn: () => {
      for (const name of readdirSync(slots).filter((file) => /^static-.*\.json$/.test(file))) {
        const held = JSON.parse(readFileSync(join(slots, name), "utf8")) as { label: string; memoryBytes: number };
        if (held.label !== "peer") asked.push(held.memoryBytes);
      }
      return { status: 0 };
    },
    testSlot: { dir: slots, memoryHeadroom: () => 3 * GiB, pollMs: 5, waitBoundMs: 40, log: () => {}, hostname: () => "h", bootId: () => "b",
      isPidAlive: () => true },
    log: (line) => lines.push(line),
  });
  assert.equal(code, 0);
  assert.deepEqual(asked, [1.5 * GiB], lines.join("\n"));
  assert.doesNotMatch(lines.join("\n"), /wait_bound_exceeded/);
});

test("the kept peaks hold measured warm checks only, and only the recent ones", (t) => {
  const { ledger } = warmTree(t);
  const kept = typecheckWarmPeaksPath(ledger);
  keepTypecheckWarmPeak(ledger, row("unknown"));
  keepTypecheckWarmPeak(ledger, row(9 * GiB, false));
  assert.equal(existsSync(kept), false, "an unmeasured or a cold check teaches nothing");

  for (let i = 0; i < 201; i++) keepTypecheckWarmPeak(ledger, row(9 * GiB));
  for (let i = 1; i <= 200; i++) keepTypecheckWarmPeak(ledger, row(i * MiB));
  const lines = readFileSync(kept, "utf8").split("\n").filter(Boolean);
  assert.equal(lines.length, 200, "the file is cut back to the rows a check reads");
  assert.deepEqual(readdirSync(dirname(kept)), ["typecheck-warm-peaks.ndjson"]);
  assert.equal(learnedTypecheckWarmPeakBytes(ledger), 190 * MiB);
});

test("too few kept peaks leave the ledger's own rows to decide, and then the cold figure", (t) => {
  const { ledger } = warmTree(t);
  for (let i = 0; i < 49; i++) keepTypecheckWarmPeak(ledger, row(MiB));
  writeFileSync(typecheckWarmPeaksPath(ledger), `${readFileSync(typecheckWarmPeaksPath(ledger), "utf8")}{"step":"typecheck.peak","warm":true,"peak_rss`);
  assert.equal(learnedTypecheckWarmPeakBytes(ledger), TYPECHECK_COLD_PEAK_BYTES, "a torn line is not the fiftieth");
  writeFileSync(ledger, Array.from({ length: 50 }, () => `${JSON.stringify(row(2 * GiB))}\n`).join(""));
  assert.equal(learnedTypecheckWarmPeakBytes(ledger), 2 * GiB);
});

test("a store that cannot be written or read costs the check nothing but what it would have learned", (t) => {
  const { root, ledger } = warmTree(t);
  writeFileSync(join(dirname(ledger), "cache"), "not a folder\n");
  assert.match(stderrOf(t, () => typecheckPeakWriter(root)(row(GiB))), /a warm peak could not be kept for later checks/);
  assert.equal(readFileSync(ledger, "utf8").split("\n").filter(Boolean).length, 1, "the ledger has the row");
  let peak = 0;
  assert.match(stderrOf(t, () => { peak = typecheckAdmissionPeak(root, true); }), /could not be learned from typecheck-warm-peaks\.ndjson/);
  assert.equal(peak, TYPECHECK_COLD_PEAK_BYTES);
});
