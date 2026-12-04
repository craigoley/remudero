import assert from "node:assert/strict";
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { runMeasurementCadenceReport, runMeasurementCadenceReportAsync } from "#src/lib/measurement-cadence.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const files = ["src/lib/first.ts", "src/lib/second.ts"];
const origin = "https://example.invalid/owner/repo.git";

function repository(t: TestContext, date = "2026-01-02T03:04:05+01:00") {
  const repo = gitRepo({ kind: "ship-date-slots" });
  t.after(() => repo.cleanup());
  for (const [index, file] of files.entries()) {
    const path = join(repo.dir, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `export function mechanism${index}() { return ${index}; }\n`);
  }
  repo.git("add", "src");
  repo.git("commit", "--quiet", "-m", "ship mechanisms", "--date", date);
  return repo;
}

function fixture(t: TestContext) {
  const repo = repository(t);
  const slotA = repo.addWorktree(join(repo.dir, "daemon-slots", "a"), "slot-a");
  const slotB = repo.addWorktree(join(repo.dir, "daemon-slots", "b"), "slot-b");
  const stateDir = join(repo.dir, "state");
  const store = join(stateDir, "adoption-ship-dates.json");
  const rows: Record<string, unknown>[] = [];
  const options = (checkoutDir: string) => ({
    stateDir, cwd: checkoutDir, checkoutDir, escalate: false,
    gitLog: () => ({ dump: "", ref: "fixture" }),
    writeLedgerLine: (row: Record<string, unknown>) => {
      if (row.step === "measurement_cadence.ship_dates") rows.push(row);
    },
  });
  return {
    repo, slotA, slotB, options,
    read: () => JSON.parse(readFileSync(store, "utf8")),
    write: (value: unknown) => writeFileSync(store, JSON.stringify(value)),
    metrics: () => rows.at(-1)!,
    commonDir: realpathSync(repo.git("rev-parse", "--path-format=absolute", "--git-common-dir")),
  };
}

test("W1-T14793 criterion 1: switching linked deploy slots keeps all dates without history lookups", async (t) => {
  const f = fixture(t);
  const cold = runMeasurementCadenceReport(f.options(f.slotA.dir));
  const stored = f.read();
  assert.equal(stored.dates.length, files.length);
  assert.equal(f.metrics().git_lookups, stored.dates.length);

  const warm = await runMeasurementCadenceReportAsync(f.options(f.slotB.dir));
  assert.equal(f.metrics().store_read_error, undefined);
  assert.equal(f.metrics().kept_dates_read, stored.dates.length);
  assert.equal(f.metrics().git_lookups, 0);
  assert.deepEqual(warm.adoptionReport, cold.adoptionReport);
  assert.deepEqual(f.read(), { ...stored, version: 2, repository: f.commonDir, checkoutDir: f.slotB.dir });
});

test("W1-T14793 criterion 2: foreign and stale stores are rebuilt and absent files are pruned", (t) => {
  const f = fixture(t);
  const foreign = repository(t, "2026-02-03T04:05:06+01:00");
  f.repo.addRemote("origin", origin);
  foreign.addRemote("origin", origin);
  runMeasurementCadenceReport(f.options(foreign.dir));
  const foreignStore = f.read();
  const current = () => runMeasurementCadenceReport(f.options(f.slotB.dir));
  current();
  let rebuilt = f.read();
  assert.match(String(f.metrics().store_read_error), /another repository/);
  assert.equal(f.metrics().kept_dates_read, 0);
  assert.equal(f.metrics().git_lookups, files.length);
  assert.notDeepEqual(rebuilt.dates, foreignStore.dates);

  current();
  const sameRepositoryStore = f.read();
  assert.equal(sameRepositoryStore.origin, "https://example.invalid/owner/repo");
  f.repo.git("remote", "set-url", "origin", "https://example.invalid/owner/another-repo.git");
  current();
  assert.match(String(f.metrics().store_read_error), /another repository/);
  assert.equal(f.metrics().kept_dates_read, 0);
  assert.equal(f.metrics().git_lookups, files.length);
  assert.equal(f.read().origin, "https://example.invalid/owner/another-repo");
  rebuilt = f.read();

  f.repo.git("worktree", "remove", f.slotA.dir);
  f.write({ version: 1, repository: origin, checkoutDir: f.slotA.dir, dates: foreignStore.dates });
  current();
  assert.match(String(f.metrics().store_read_error), /another repository/);
  assert.equal(f.metrics().kept_dates_read, 0);
  assert.equal(f.metrics().git_lookups, files.length);
  assert.deepEqual(f.read(), rebuilt);

  rmSync(join(f.slotB.dir, files[1]));
  current();
  assert.equal(f.metrics().store_read_error, undefined);
  assert.equal(f.metrics().kept_dates_read, 1);
  assert.equal(f.metrics().git_lookups, 0);
  assert.deepEqual(f.read().dates, rebuilt.dates.filter(([file]: string[]) => file === files[0]));
});

test("W1-T14793 criterion 3: a version-1 sibling store is read and rewritten as version 2", async (t) => {
  const f = fixture(t);
  runMeasurementCadenceReport(f.options(f.slotA.dir));
  const { dates } = f.read();
  assert.equal(dates.length, files.length);
  f.write({ version: 1, checkoutDir: f.slotA.dir, dates });

  await runMeasurementCadenceReportAsync(f.options(f.slotB.dir));
  assert.equal(f.metrics().store_read_error, undefined);
  assert.equal(f.metrics().kept_dates_read, dates.length);
  assert.equal(f.metrics().git_lookups, 0);
  assert.deepEqual(f.read(), { version: 2, repository: f.commonDir, checkoutDir: f.slotB.dir, dates });

  f.repo.git("worktree", "remove", f.slotA.dir);
  await runMeasurementCadenceReportAsync(f.options(f.slotB.dir));
  assert.equal(f.metrics().store_read_error, undefined);
  assert.equal(f.metrics().kept_dates_read, dates.length);
  assert.equal(f.metrics().git_lookups, 0);
});

test("W1-T14793 criterion 3: a version-1 store naming its origin migrates only while that origin matches", async (t) => {
  const f = fixture(t);
  f.repo.addRemote("origin", origin);
  runMeasurementCadenceReport(f.options(f.slotA.dir));
  const { dates } = f.read();
  const v1 = { version: 1, repository: "https://example.invalid/owner/repo", checkoutDir: f.slotA.dir, dates };
  f.write(v1);
  await runMeasurementCadenceReportAsync(f.options(f.slotB.dir));
  assert.equal(f.metrics().store_read_error, undefined);
  assert.equal(f.metrics().kept_dates_read, dates.length);
  assert.equal(f.metrics().git_lookups, 0);
  assert.deepEqual(f.read(), {
    version: 2, repository: f.commonDir, origin: v1.repository, checkoutDir: f.slotB.dir, dates,
  });

  f.write({ ...v1, repository: "https://example.invalid/owner/another-repo" });
  await runMeasurementCadenceReportAsync(f.options(f.slotB.dir));
  assert.match(String(f.metrics().store_read_error), /another repository/);
  assert.equal(f.metrics().kept_dates_read, 0);
  assert.equal(f.metrics().git_lookups, dates.length);
});

test("an unreadable git common directory preserves same-checkout hits and records a reason", (t) => {
  const f = fixture(t);
  const options = f.options(f.repo.dir);
  runMeasurementCadenceReport(options);
  const { dates } = f.read();
  assert.equal(dates.length, files.length);
  renameSync(join(f.repo.dir, ".git", "HEAD"), join(f.repo.dir, "head-away"));

  runMeasurementCadenceReport(options);
  assert.equal(f.metrics().store_read_error, undefined);
  assert.equal(f.metrics().kept_dates_read, dates.length);
  assert.equal(f.metrics().git_lookups, 0);
  assert.match(String(f.metrics().store_identity_reason), /git common dir/);
  assert.deepEqual(f.read(), { version: 2, checkoutDir: f.repo.dir, dates });
});
