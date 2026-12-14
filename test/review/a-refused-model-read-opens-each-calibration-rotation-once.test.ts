import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { ledgerRowsFor } from "#src/lib/ledger-union.js";
import { refusedReviewerModels } from "#src/lib/reviewer-model-incidents.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const STEP = "review.calibration.result";
const HOLDER = "reviewer-model-incidents.calibration-results";
const OPENED = "2026-10-01T00:00:00.000Z";
const AFTER = "2026-10-01T01:00:00.000Z";
let calibrationRun = 0;
const id = (model: string) => `reviewer-model-divergence-${model}`;
const refusal = (model: string) => ({ model, provider: "codex", incidentId: id(model) });

function health(dir: string, models: string[]): void {
  writeFileSync(join(dir, "reviewer-health.json"), JSON.stringify({ modelIncidents: Object.fromEntries(
    models.map((model) => [model, { id: id(model), model, provider: "codex", openedAt: OPENED }]),
  ) }));
}

function calibration(model: string, ts = AFTER, stopped = true): Record<string, unknown> {
  return { ts, run_id: `REVIEWER-CALIBRATION-${++calibrationRun}`, task_id: "REVIEWER-CALIBRATION",
    lane: "measurement-cadence", step: STEP, outcome: "scored", incident_id: id(model), provider: "codex", model,
    stopped: stopped ? [{ metric: "control-false-fail", decision: `decided: codex:${model} is right more often` }] : [] };
}

function fixture(t: TestContext) {
  const fx = writeLedger([], { scope: t, rotations: [1, 2, 3].map((hour) => ({
    at: `2026-10-01T0${hour}:00:00.000Z`, gz: true,
    rows: [{ ts: AFTER, step: "review.posted", run_id: `review-${hour}`, task_id: "PR-1" },
      calibration("archived"), calibration("earlier", "2026-09-30T23:00:00.000Z"), calibration("undecided", AFTER, false)],
  })) });
  health(fx.dir, ["archived", "earlier", "undecided", "live"]);
  return { ...fx, archives: readdirSync(fx.dir).filter((name) => name.endsWith(".ndjson.gz")).sort() };
}

function archiveReads(t: TestContext): string[] {
  const reads: string[] = [];
  const original = fs.createReadStream;
  const spy = t.mock.method(fs, "createReadStream", (...args: Parameters<typeof original>) => {
    if (String(args[0]).endsWith(".ndjson.gz")) reads.push(String(args[0]));
    return original(...args);
  });
  syncBuiltinESMExports();
  t.after(() => { spy.mock.restore(); syncBuiltinESMExports(); });
  return reads;
}

test("W1-T16886 criterion 1: concurrent sweeps and a later sweep stream each indexed calibration rotation once", async (t) => {
  const fx = fixture(t);
  // Build manifests through the real reader, as the daemon's other ledger readers do; never seed cache bytes.
  await ledgerRowsFor(fx.dir, { steps: [STEP] });
  const reads = archiveReads(t);
  const expected = ["earlier", "undecided", "live"].map(refusal);
  const concurrent = await Promise.all([refusedReviewerModels(fx.dir), refusedReviewerModels(fx.dir), refusedReviewerModels(fx.dir)]);
  assert.deepEqual(concurrent, [expected, expected, expected]);
  assert.deepEqual(await refusedReviewerModels(fx.dir), expected);
  assert.deepEqual(reads.map((path) => basename(path)).sort(), fx.archives);
});

test("cold calibration reads build their own manifests and durable digests for a new review child", async (t) => {
  const fx = fixture(t);
  const reads = archiveReads(t);
  const expected = ["earlier", "undecided", "live"].map(refusal);
  const concurrent = await Promise.all([refusedReviewerModels(fx.dir), refusedReviewerModels(fx.dir), refusedReviewerModels(fx.dir)]);
  assert.deepEqual(concurrent, [expected, expected, expected]);
  assert.deepEqual(await refusedReviewerModels(fx.dir), expected);
  // ledgerRowsFor first streams each missing key manifest, then the union captures its calibration lines.
  assert.deepEqual(reads.map((path) => basename(path)).sort(), fx.archives.flatMap((name) => [name, name]).sort());
  const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const original = fs.createReadStream;
    let archiveReads = 0;
    fs.createReadStream = (...args) => {
      if (String(args[0]).endsWith(".ndjson.gz")) archiveReads++;
      return original(...args);
    };
    syncBuiltinESMExports();
    const { refusedReviewerModels } = await import("#src/lib/reviewer-model-incidents.js");
    const refused = await refusedReviewerModels(process.argv[1]);
    console.log(JSON.stringify({ refused, archiveReads }));
  `, fx.dir], { cwd: REPO_ROOT, encoding: "utf8", env: { ...process.env, NODE_V8_COVERAGE: "" } });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout.trim()), { refused: expected, archiveReads: 0 });
});

test("W1-T16886 criterion 2: archived decisions lift refusals, earlier decisions do not, and live appends stay fresh", async (t) => {
  const fx = fixture(t);
  assert.deepEqual(await refusedReviewerModels(fx.dir), ["earlier", "undecided", "live"].map(refusal));
  fx.append([calibration("live")]);
  assert.deepEqual(await refusedReviewerModels(fx.dir), ["earlier", "undecided"].map(refusal));
  health(fx.dir, ["undecided"]);
  assert.deepEqual(await refusedReviewerModels(fx.dir), [refusal("undecided")]);
  const other = fixture(t);
  assert.deepEqual(await refusedReviewerModels(other.dir), ["earlier", "undecided", "live"].map(refusal));
});

test("concurrent health-file edits keep each caller's incident window and state directory", async (t) => {
  const fx = fixture(t);
  writeFileSync(join(fx.dir, "reviewer-health.json"), JSON.stringify({ modelIncidents: { archived: {
    id: id("archived"), model: "archived", provider: "codex", openedAt: "2026-10-02T00:00:00.000Z",
  } } }));
  const narrow = refusedReviewerModels(fx.dir);
  health(fx.dir, ["archived"]);
  const wider = refusedReviewerModels(fx.dir);
  writeFileSync(join(fx.dir, "reviewer-health.json"), JSON.stringify({ modelIncidents: { archived: {
    id: id("archived"), model: "archived", provider: "codex",
  } } }));
  const undated = refusedReviewerModels(fx.dir);
  assert.deepEqual(await Promise.all([narrow, wider, undated]), [[refusal("archived")], [], []]);
  const other = fixture(t);
  health(other.dir, ["live"]);
  assert.deepEqual(await Promise.all([refusedReviewerModels(fx.dir), refusedReviewerModels(other.dir)]), [[], [refusal("live")]]);
});

test("W1-T16886 criterion 3: no incident answers synchronously without rotation reads and invalid digests fall back", async (t) => {
  const fx = fixture(t);
  const reads = archiveReads(t);
  health(fx.dir, []);
  const empty = refusedReviewerModels(fx.dir);
  assert.ok(Array.isArray(empty));
  assert.deepEqual(empty, []);
  assert.deepEqual(reads, []);
  health(fx.dir, ["archived", "earlier", "undecided", "live"]);
  const expected = ["earlier", "undecided", "live"].map(refusal);
  assert.deepEqual(await refusedReviewerModels(fx.dir), expected);
  const digestDir = join(fx.dir, "cache", "rotation-digests", encodeURIComponent(HOLDER).replaceAll(".", "%2E"));
  const digestPath = join(digestDir, `${fx.archives[0]}.lines.json`);
  const saved = readFileSync(digestPath, "utf8");
  for (const bad of ["missing", "malformed", "version"] as const) {
    if (bad === "missing") unlinkSync(digestPath);
    else writeFileSync(digestPath, bad === "malformed" ? "{" : JSON.stringify({ ...JSON.parse(saved), version: "other" }));
    reads.length = 0;
    assert.deepEqual(await refusedReviewerModels(fx.dir), expected, bad);
    assert.deepEqual(reads.map((path) => basename(path)), [fx.archives[0]], bad);
    reads.length = 0;
    assert.deepEqual(await refusedReviewerModels(fx.dir), expected);
    assert.deepEqual(reads, [], "the fallback repairs the durable digest");
  }
});
