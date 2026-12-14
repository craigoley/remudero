/**
 * W1-T16886 — while a reviewer-model incident is open, the refused-model read answers archived calibration rows from
 * their durable line digests, and concurrent callers share one read, so a light pass's reserved heads no longer each
 * stream every calibration rotation since the incident opened.
 */
import assert from "node:assert/strict";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { ledgerRowsFor } from "#src/lib/ledger-union.js";
import { refusedReviewerModels, type RefusedReviewerModel } from "#src/lib/reviewer-model-incidents.js";
import { writeLedger, type LedgerRotationFixture } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

type Row = Record<string, unknown>;

const STEP = "review.calibration.result";
const MODEL = "gpt-6.2-sol";
const INCIDENT = `reviewer-model-divergence-${MODEL}`;
/** The host's open incident (state/reviewer-health.json, 2026-12-14). */
const OPENED_AT = "2026-12-03T02:39:19.000Z";
const REFUSED: RefusedReviewerModel[] = [{ model: MODEL, provider: "codex", incidentId: INCIDENT }];

const fsModule = createRequire(import.meta.url)("node:fs") as { createReadStream: (...args: unknown[]) => unknown };

/** Every path fs.createReadStream opens while `body` runs, in order. */
async function opened<T>(body: () => Promise<T>): Promise<{ value: T; paths: string[] }> {
  const original = fsModule.createReadStream;
  const paths: string[] = [];
  fsModule.createReadStream = (...args: unknown[]) => {
    paths.push(String(args[0]));
    return original(...args);
  };
  syncBuiltinESMExports();
  try {
    return { value: await body(), paths };
  } finally {
    fsModule.createReadStream = original;
    syncBuiltinESMExports();
  }
}

const at = (iso: string, minutes: number): string => new Date(Date.parse(iso) + minutes * 60_000).toISOString();

/** Rows the daemon writes beside calibration results, so the rotations are not calibration-only. */
function ordinary(ts: string, pr: number): Row[] {
  return [
    { ts, host: "a607ae02cc14", actor_pid: 194376, run_id: `sweep-${pr}`, task_id: `PR-${pr}`, step: "sweep.disposed",
      outcome: "deferred", pr, reason: "review bound", actor: "daemon" },
    { ts, host: "a607ae02cc14", actor_pid: 194376, run_id: `review-${pr}`, task_id: `PR-${pr}`, step: "review.posted",
      outcome: "ok", pr, actor: "daemon" },
  ];
}

/** review.calibration.result rows as reviewer-calibration.ts writes them on the host: a refusal and a scored pass. */
function calibration(ts: string, n: number, over: { decided?: string; incident?: string } = {}): Row[] {
  const base = { host: "a607ae02cc14", actor_pid: 194376, run_id: `REVIEWER-CALIBRATION-${1797199518407 + n}`,
    task_id: "REVIEWER-CALIBRATION", lane: "measurement-cadence", step: STEP };
  const empty = { cases: 0, hits: 0, rate: null, lower: null, upper: null };
  return [
    { ts, ...base, outcome: "refused", reason: "refusing to calibrate: the fleet is down", at: ts, epoch: 22,
      billing: "subscription", provider: "codex", model: MODEL, incident_id: over.incident ?? INCIDENT, headroom_percent: null,
      actor: "daemon" },
    { ts, ...base, outcome: "scored", epoch: 22, provider: "codex", model: MODEL, control_false_fail: empty,
      escaped_detection: empty, unmeasured: 0, cost_usd: { total: null, perCase: null, unread: 0 },
      duration_ms: { total: 0, perCase: null }, incumbent_rerun: empty, ran_this_pass: 1,
      stopped: over.decided === undefined ? [] : [{ pair: ["codex:gpt-6.1-sol", `codex:${MODEL}`], metric: "control-false-fail",
        decision: `decided: ${over.decided} is right more often`, p_value: 0.01, cases_spent: 30 }],
      incident_id: over.incident ?? INCIDENT, baseline_models: ["gpt-6.1-sol"], actor: "daemon" },
  ];
}

/** reviewer-health.json as reviewer-health.ts keeps it, with the given model incidents open. */
function writeHealth(stateDir: string, incidents: ReadonlyArray<{ model: string; openedAt?: string }>): void {
  writeFileSync(join(stateDir, "reviewer-health.json"), JSON.stringify({ version: 1, modelIncidents: Object.fromEntries(
    incidents.map(({ model, openedAt }) => [model, { id: `reviewer-model-divergence-${model}`, model, provider: "codex",
      ...(openedAt === undefined ? {} : { openedAt }) }])) }));
}

interface HostLike { stateDir: string; ledgerPath: string; calibrationRotations: string[] }

/**
 * A state dir shaped like the host's: the open incident, gzipped rotations named as rotateLedger names them, each
 * holding ordinary rows beside calibration rows after the incident opened, one rotation with no calibration row and one
 * stamped before the incident. `decidedIn` places a deciding row in that calibration rotation (0-based).
 */
function hostLike(t: TestContext, opts: { rotations?: number; decidedIn?: number; decidedTs?: string } = {}): HostLike {
  const stateDir = join(ownedFixtureDir(t, "t16886").dir, "state");
  mkdirSync(stateDir, { recursive: true });
  const rotations: LedgerRotationFixture[] = [
    { at: at(OPENED_AT, -60), gz: true, rows: [...ordinary(at(OPENED_AT, -120), 21000), ...calibration(at(OPENED_AT, -90), 0)] },
    { at: at(OPENED_AT, 600), gz: true, rows: ordinary(at(OPENED_AT, 300), 21001) },
  ];
  const count = opts.rotations ?? 5;
  for (let i = 0; i < count; i += 1) {
    const start = at(OPENED_AT, 1440 * (i + 1));
    const decided = opts.decidedIn === i ? calibration(opts.decidedTs ?? at(start, 30), 100 + i, { decided: `codex:${MODEL}` }) : [];
    rotations.push({ at: at(start, 1400), gz: true, rows: [...ordinary(start, 22000 + i), ...calibration(at(start, 10), i + 1),
      ...ordinary(at(start, 20), 22100 + i), ...decided] });
  }
  const fx = writeLedger([...ordinary(at(OPENED_AT, 1440 * (count + 1)), 22200)], { dir: stateDir, rotations });
  writeHealth(stateDir, [{ model: MODEL, openedAt: OPENED_AT }]);
  const calibrationRotations = readdirSync(stateDir).filter((name) => name.endsWith(".ndjson.gz")).sort()
    .slice(2).map((name) => join(stateDir, name));
  assert.equal(calibrationRotations.length, count);
  return { stateDir, ledgerPath: fx.path, calibrationRotations };
}

/** The key manifests the daemon's keyed readers have already built on the host, built by ledgerRowsFor itself. */
async function buildManifests(stateDir: string): Promise<void> {
  const warm = await ledgerRowsFor(stateDir, { steps: [STEP] });
  assert.ok(warm.manifestsBuilt > 0, "the warm-up built the rotations' key manifests");
}

const tally = (paths: readonly string[], of: readonly string[]): Record<string, number> =>
  Object.fromEntries(of.map((path) => [basename(path), paths.filter((p) => p === path).length]));

/** The line digest files the refused-model read keeps, by rotation name. */
function lineDigests(stateDir: string): Map<string, string> {
  const root = join(stateDir, "cache", "rotation-digests");
  const found = new Map<string, string>();
  for (const holder of readdirSync(root)) {
    if (!decodeURIComponent(holder).startsWith("reviewer-model-incidents")) continue;
    for (const name of readdirSync(join(root, holder))) {
      if (name.endsWith(".lines.json")) found.set(name.slice(0, -".lines.json".length), join(root, holder, name));
    }
  }
  return found;
}

test("W1-T16886 criterion 1: three concurrent refused-model reads and a later one open each calibration rotation at most once", async (t) => {
  const fx = hostLike(t);
  await buildManifests(fx.stateDir);
  const { value, paths } = await opened(async () => {
    // As three per-PR sweeps of one light pass reach the sticky-reviewer step together.
    const concurrent = await Promise.all([refusedReviewerModels(fx.stateDir), refusedReviewerModels(fx.stateDir),
      refusedReviewerModels(fx.stateDir)]);
    return [...concurrent, await refusedReviewerModels(fx.stateDir)];
  });
  for (const answer of value) assert.deepEqual(answer, REFUSED);
  const each = Object.fromEntries(fx.calibrationRotations.map((path) => [basename(path), 1]));
  assert.deepEqual(tally(paths, fx.calibrationRotations), each, "each calibration rotation streamed once, then answered from its digest");
  assert.equal(paths.filter((path) => path === fx.ledgerPath).length, 2, "the shared read and the later call each read the live file");
  assert.deepEqual([...lineDigests(fx.stateDir).keys()].sort(), fx.calibrationRotations.map((path) => basename(path)));
});

test("W1-T16886 criterion 2: the refused set is unchanged: undecided stays, an archived or a later live decision lifts, an earlier one does not", async (t) => {
  // An incident no calibration row decides stays refused, first read and digest read alike.
  const undecided = hostLike(t);
  assert.deepEqual(await refusedReviewerModels(undecided.stateDir), REFUSED);
  assert.deepEqual(await refusedReviewerModels(undecided.stateDir), REFUSED);

  // A deciding row in an archived rotation lifts the refusal, and still does when that rotation is answered from its digest.
  const archived = hostLike(t, { decidedIn: 2 });
  assert.deepEqual(await refusedReviewerModels(archived.stateDir), []);
  assert.ok(lineDigests(archived.stateDir).has(basename(archived.calibrationRotations[2])), "positive control: the digest exists");
  const fromDigest = await opened(async () => refusedReviewerModels(archived.stateDir));
  assert.deepEqual(fromDigest.value, []);
  assert.equal(fromDigest.paths.filter((path) => path.endsWith(".gz")).length, 0, "answered from digests");

  // A deciding row appended to the live ledger after a shared read settled is seen by the next call.
  const live = hostLike(t);
  const first = await Promise.all([refusedReviewerModels(live.stateDir), refusedReviewerModels(live.stateDir)]);
  assert.deepEqual(first, [REFUSED, REFUSED]);
  writeFileSync(live.ledgerPath, readFileSync(live.ledgerPath, "utf8") +
    calibration(new Date().toISOString(), 900, { decided: `codex:${MODEL}` }).map((row) => JSON.stringify(row)).join("\n") + "\n");
  assert.deepEqual(await refusedReviewerModels(live.stateDir), []);

  // openedAt applies to rows, never to what a digest keeps: a row dated before the incident decides nothing, and the
  // same digested rotation answers both windows.
  // Rotation 1 starts 2 days after the opening; its own calibration rows follow the deciding one, so it is opened either way.
  const decidedTs = at(OPENED_AT, 1440 * 2 + 5);
  const reopened = hostLike(t, { decidedIn: 1, decidedTs });
  writeHealth(reopened.stateDir, [{ model: MODEL, openedAt: at(decidedTs, 1) }]);
  assert.deepEqual(await refusedReviewerModels(reopened.stateDir), REFUSED, "a decision before the incident opened");
  assert.ok(lineDigests(reopened.stateDir).has(basename(reopened.calibrationRotations[1])), "positive control: the digest exists");
  writeHealth(reopened.stateDir, [{ model: MODEL, openedAt: OPENED_AT }]);
  assert.deepEqual(await refusedReviewerModels(reopened.stateDir), [], "the same digested rotation, an earlier opening");
  writeHealth(reopened.stateDir, [{ model: MODEL, openedAt: at(decidedTs, 1) }]);
  assert.deepEqual(await refusedReviewerModels(reopened.stateDir), REFUSED, "and the later opening again");
});

test("W1-T16886 criterion 3: no open incident answers a plain array unread; a missing, malformed or other-version digest is streamed", async (t) => {
  const quiet = hostLike(t);
  for (const incidents of [[], undefined] as const) {
    if (incidents === undefined) rmSync(join(quiet.stateDir, "reviewer-health.json"));
    else writeHealth(quiet.stateDir, incidents);
    const { value, paths } = await opened(async () => {
      const answer = refusedReviewerModels(quiet.stateDir);
      assert.ok(Array.isArray(answer), "a plain array, never a promise");
      return answer;
    });
    assert.deepEqual(value, []);
    assert.deepEqual(paths, [], "no rotation and no live file opened");
  }

  const damage: Record<string, (path: string) => void> = {
    missing: (path) => rmSync(path),
    malformed: (path) => writeFileSync(path, "{\"schema\":1,\"lines\":"),
    "other-version": (path) => writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), version: "0" })),
  };
  for (const [kind, harm] of Object.entries(damage)) {
    const fx = hostLike(t, { decidedIn: 3 });
    assert.deepEqual(await refusedReviewerModels(fx.stateDir), [], kind);
    const target = fx.calibrationRotations[3];
    const digest = lineDigests(fx.stateDir).get(basename(target));
    assert.ok(digest, `positive control: ${kind} digest written`);
    harm(digest);
    const { value, paths } = await opened(async () => refusedReviewerModels(fx.stateDir));
    assert.deepEqual(value, [], `${kind}: the deciding row is read from the rotation itself`);
    assert.deepEqual(paths.filter((path) => path.endsWith(".gz")), [target], `${kind}: only the damaged rotation streams`);
  }
});
