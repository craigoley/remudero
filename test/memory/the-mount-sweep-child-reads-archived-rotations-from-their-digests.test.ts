// W1-T16862. The mount headroom sweep's CLI entry (main, run as a child with --state-dir and --json before build
// dispatches) reads archived rotations from the W1-T15627 digests, as the config gardener's in-process sweep already does.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type SweepFs = { readdirSync: (dir: string) => string[]; existsSync: (path: string) => boolean;
  readFileSync: (path: string) => Buffer; gunzipSync: (buf: Buffer) => Buffer };
type Sweep = { corpus: { archiveCount: number; distinctRunCount: number; unread: string[]; formsOpened: string[] }; cells: unknown[] };
// The script ships no declarations; a non-literal specifier keeps the package alias without one.
const SWEEP_MODULE: string = "#scripts/mount-headroom-sweep.mjs";
const sweep = (await import(SWEEP_MODULE)) as {
  main: (argv: string[]) => void;
  buildMountHeadroomSweep: (stateDir: string) => Sweep;
  realMountHeadroomFs: SweepFs;
  MOUNT_SWEEP_DIGEST_HOLDER: string;
  MOUNT_SWEEP_DIGEST_VERSION: string;
};
const { main, buildMountHeadroomSweep, realMountHeadroomFs, MOUNT_SWEEP_DIGEST_HOLDER, MOUNT_SWEEP_DIGEST_VERSION } = sweep;
const SCRIPT = join(REPO_ROOT, "scripts", "mount-headroom-sweep.mjs");

function scratch(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "rmd-mount-sweep-child-digest-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const isRotation = (path: string) => /ledger\.[^/]+\.ndjson(\.gz)?$/.test(path) && !path.includes("rotation-digests");

/** Count rotation reads and gunzips through the script's own fs seam, which main's default arguments resolve to. */
function countRotationParses(t: TestContext, onRotationRead?: (path: string) => void) {
  const counts = { rotationReads: 0, gunzips: 0, readPaths: [] as string[] };
  const { readFileSync, gunzipSync } = realMountHeadroomFs;
  realMountHeadroomFs.readFileSync = (path) => {
    if (isRotation(path)) {
      counts.rotationReads += 1;
      counts.readPaths.push(path);
      onRotationRead?.(path);
    }
    return readFileSync(path);
  };
  realMountHeadroomFs.gunzipSync = (buf) => (counts.gunzips += 1, gunzipSync(buf));
  const restore = () => Object.assign(realMountHeadroomFs, { readFileSync, gunzipSync });
  t.after(restore);
  return { counts, restore };
}

/** Run main as loadMountHeadroomCells runs the child, capturing what it prints. Re-entrant: a nested run restores the outer capture. */
function runMain(dir: string): { out: string; exitCode: typeof process.exitCode } {
  const out: string[] = [];
  const realLog = console.log;
  const priorExit = process.exitCode;
  console.log = (...a: unknown[]) => void out.push(a.map(String).join(" "));
  try {
    main(["--state-dir", dir, "--json"]);
    return { out: out.join("\n"), exitCode: process.exitCode };
  } finally {
    console.log = realLog;
    process.exitCode = priorExit;
  }
}

/** One run's evidence rows, as production writes them, plus a row the sweep does not keep. */
function run(id: string, ts: string, provider: string): string[] {
  const base = { ts, run_id: id, task_id: `T-${id}` };
  return [
    JSON.stringify({ ...base, step: "run.start", type: "implement", risk: "medium", task_class: "src", provider, served_model: `${provider}-m`, effort: "high" }),
    JSON.stringify({ ...base, step: "implement.done", num_turns: id.length * 7 }),
    JSON.stringify({ ...base, step: "pr.opened", pr_url: `https://example.invalid/pr/${id}` }),
    JSON.stringify({ ...base, step: "worker.activity", pr_url: `https://example.invalid/pr/${id}` }),
    JSON.stringify({ ...base, step: "verdict", verdict: id.endsWith("b") ? "blocked_ci" : "merged", cost_usd: id.length * 1.25 }),
    JSON.stringify({ ts, step: "daemon.tick", detail: "not evidence" }),
  ];
}
const write = (dir: string, name: string, lines: string[], gz: boolean) =>
  writeFileSync(join(dir, name), gz ? gzipSync(`${lines.join("\n")}\n`) : `${lines.join("\n")}\n`);

const ROTATIONS = [
  "ledger.2026-11-01T02-00-00-000Z.ndjson.gz",
  "ledger.2026-11-02T00-00-00-000Z.ndjson",
  "ledger.2026-11-03T00-00-00-000Z.ndjson.gz",
];
/** Gzip and plain rotations with torn lines, an overlapping window and a newest ts on an unkept row, plus the live file. */
function corpus(dir: string): void {
  const a = [...run("ra", "2026-11-01T00:00:00.000Z", "claude"), ...run("rbb", "2026-11-01T01:00:00.000Z", "codex")];
  write(dir, ROTATIONS[0]!, [...a, "{torn", "42", "[1,2]"], true);
  write(dir, ROTATIONS[1]!, [...a.slice(0, 3), ...run("rcc", "2026-11-02T00:00:00.000Z", "claude")], false);
  write(dir, ROTATIONS[2]!, [...run("rddb", "2026-11-03T00:00:00.000Z", "codex"),
    JSON.stringify({ ts: "2026-11-03T05:00:00.000Z", step: "daemon.tick" })], true);
  write(dir, "ledger.ndjson", [...run("re", "2026-11-03T03:00:00.000Z", "claude"), a[0]!], false);
}
const digestDir = (dir: string) => join(dir, "cache", "rotation-digests", encodeURIComponent(MOUNT_SWEEP_DIGEST_HOLDER).replaceAll(".", "%2E"));
const digestOf = (dir: string, rotation: string) => join(digestDir(dir), `${rotation}.json`);
/** The report main printed before W1-T16862: the full parse, rendered exactly as main renders --json. */
const preChangeReport = (dir: string) => JSON.stringify(buildMountHeadroomSweep(dir), null, 2);

test("W1-T16862 criterion 1: the sweep CLI digests each archived rotation once, and a second run parses none of them", (t) => {
  const dir = scratch(t);
  corpus(dir);
  const expected = preChangeReport(dir);

  const first = countRotationParses(t);
  const one = runMain(dir);
  first.restore();
  assert.equal(one.exitCode, 0);
  assert.equal(one.out, expected);
  assert.equal(first.counts.rotationReads, ROTATIONS.length, "positive control: a first run reads every rotation");
  assert.equal(first.counts.gunzips, 2, "positive control: a first run decompresses each gzip rotation");

  const second = countRotationParses(t);
  const two = runMain(dir);
  second.restore();
  assert.equal(two.out, expected);
  assert.deepEqual(second.counts.readPaths, [], "a second run reads no rotation from its own file");
  assert.equal(second.counts.gunzips, 0, "a second run decompresses nothing");
  assert.deepEqual(readdirSync(digestDir(dir)).sort(), ROTATIONS.map((name) => `${name}.json`).sort(), "one digest per rotation");

  write(dir, "ledger.2026-11-04T00-00-00-000Z.ndjson.gz", run("rf", "2026-11-04T00:00:00.000Z", "codex"), true);
  const third = countRotationParses(t);
  const three = runMain(dir);
  third.restore();
  assert.equal(three.out, preChangeReport(dir));
  assert.deepEqual(third.counts.readPaths, [join(dir, "ledger.2026-11-04T00-00-00-000Z.ndjson.gz")], "only the new rotation is parsed");
});

test("W1-T16862 criterion 2: the CLI's --json report is byte-identical to the full parse, corpus controls included, before and after digests exist", (t) => {
  const dir = scratch(t);
  corpus(dir);
  // A rotation found on disk that cannot be opened stays named in unread on every run.
  write(dir, "ledger.2026-11-05T00-00-00-000Z.ndjson.gz", ["not gzip"], false);
  const expected = preChangeReport(dir);
  const full = JSON.parse(expected) as Sweep;
  assert.equal(full.corpus.archiveCount, 4, "positive control: every rotation is in the corpus");
  assert.deepEqual(full.corpus.formsOpened, ["gzip", "live", "plain"], "positive control: every form is opened");
  assert.deepEqual(full.corpus.unread, [join(dir, "ledger.2026-11-05T00-00-00-000Z.ndjson.gz")], "positive control: the broken rotation is unread");
  assert.ok(full.corpus.distinctRunCount >= 5, `positive control: the runs resolve (${full.corpus.distinctRunCount})`);
  assert.ok(full.cells.length > 0, "positive control: the sweep builds cells");

  const digesting = runMain(dir);
  assert.equal(digesting.out, expected, "the run that writes the digests prints the full parse's report");
  assert.equal(readdirSync(digestDir(dir)).length, 3, "each readable rotation is digested");
  const fromDigests = runMain(dir);
  assert.equal(fromDigests.out, expected, "the run that reads the digests prints the full parse's report");
});

test("W1-T16862 criterion 3: a missing, malformed or other-version digest is parsed from its rotation, and racing children both print the full report", async (t) => {
  const dir = scratch(t);
  corpus(dir);
  const expected = preChangeReport(dir);
  assert.equal(runMain(dir).out, expected);

  const [gzA, plain, gzB] = ROTATIONS as [string, string, string];
  const valid = JSON.parse(realMountHeadroomFs.readFileSync(digestOf(dir, gzB)).toString("utf8")) as Record<string, unknown>;
  assert.equal(valid.reducerVersion, MOUNT_SWEEP_DIGEST_VERSION, "positive control: the digest carries this reducer's version");
  rmSync(digestOf(dir, gzA));
  const whole = realMountHeadroomFs.readFileSync(digestOf(dir, plain)).toString("utf8");
  writeFileSync(digestOf(dir, plain), whole.slice(0, Math.floor(whole.length / 2)));
  writeFileSync(digestOf(dir, gzB), JSON.stringify({ ...valid, reducerVersion: `${MOUNT_SWEEP_DIGEST_VERSION}-other` }));

  const fallback = countRotationParses(t);
  assert.equal(runMain(dir).out, expected, "every damaged digest falls back to its rotation and the report is unchanged");
  fallback.restore();
  assert.deepEqual(fallback.counts.readPaths.sort(), ROTATIONS.map((name) => join(dir, name)).sort(), "each rotation without a usable digest is parsed");
  const healed = countRotationParses(t);
  assert.equal(runMain(dir).out, expected);
  healed.restore();
  assert.deepEqual(healed.counts.readPaths, [], "the fallback rewrote usable digests");

  // Interleaved: a second run digests the same new rotation while the first is mid-parse; both print the full report.
  const fresh = "ledger.2026-11-04T00-00-00-000Z.ndjson.gz";
  write(dir, fresh, run("rf", "2026-11-04T00:00:00.000Z", "codex"), true);
  const grown = preChangeReport(dir);
  let inner: string | undefined;
  const race = countRotationParses(t, (path) => {
    if (inner === undefined && path.endsWith(fresh)) {
      inner = "";
      inner = runMain(dir).out;
    }
  });
  const outer = runMain(dir).out;
  race.restore();
  assert.equal(inner, grown, "the run that digested the rotation first printed the full report");
  assert.equal(outer, grown, "the run whose digest replaced it printed the full report");
  assert.equal(race.counts.rotationReads, 2, "both runs parsed the new rotation, and only it");

  // Two real children digesting the same new rotations at once.
  for (const name of readdirSync(digestDir(dir))) rmSync(join(digestDir(dir), name));
  const child = () => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const proc = spawn(process.execPath, ["--import", "tsx", SCRIPT, "--state-dir", dir, "--json"], { cwd: REPO_ROOT });
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (chunk: Buffer) => void (stdout += chunk.toString("utf8")));
    proc.stderr.on("data", (chunk: Buffer) => void (stderr += chunk.toString("utf8")));
    proc.on("error", reject);
    proc.on("close", (code) => resolve({ code, stdout, stderr }));
  });
  const children = await Promise.all([child(), child()]);
  for (const [i, result] of children.entries()) {
    assert.equal(result.code, 0, `child ${i} exited cleanly: ${result.stderr}`);
    assert.equal(result.stdout, `${grown}\n`, `child ${i} printed the full report`);
  }
  const names = readdirSync(digestDir(dir));
  assert.equal(names.filter((name) => name.endsWith(".tmp")).length, 0, "no temp digest is left behind");
  const after = countRotationParses(t);
  assert.equal(runMain(dir).out, grown);
  after.restore();
  assert.deepEqual(after.counts.readPaths, [], "the racing children left only usable digests");
});
