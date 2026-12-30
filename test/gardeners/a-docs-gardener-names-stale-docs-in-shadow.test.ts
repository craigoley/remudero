import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { fixedClock } from "#src/lib/clock.js";
import { LEDGER_COLD_DIRNAME, ledgerColdIndexPath } from "#src/lib/ledger-cold-index.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { docsGardenPass, scanDocsDrift } from "#src/lib/docs-gardener.js";
const sources: Record<string, string> = {
  "docs/": "docs/a.md\ndocs/b.md",
  "docs/README.md": "[a](a.md)",
  "docs/a.md": "sweep.enabled default `false`",
  "docs/b.md": "",
  "plan/policy.yaml": "sweep:\n  enabled:\n    value: true",
  "docs/operator-guide.md": "| `rmd scan` | scan |",
  "src/run-task.ts": 'const COMMANDS = [{ name: "scan", syntax: "rmd scan [--extra]" }];',
};
const scan = () => scanDocsDrift(p => { if (!(p in sources)) throw new Error(p); return sources[p]; });
test("W1-T14534 criterion 1: only unlinked docs are unmapped", () => {
  assert.deepEqual(scan().findings.filter(f => f.kind === "unmapped_doc").map(f => f.path), ["docs/b.md"]);
});
test("W1-T14534 criterion 2: changed boolean defaults are stale", () => {
  assert.equal(scan().findings.filter(f => f.kind === "stale_policy_value").length, 1);
});
test("W1-T14534 criterion 3: accepted flags missing from guide are reported", () => {
  assert.equal(scan().findings.find(f => f.kind === "undocumented_flag")?.detail, "scan --extra");
});
test("W1-T14534 criterion 4: unreadable scan inputs propagate rather than count zero", () => {
  assert.throws(() => scanDocsDrift(() => { throw new Error("unreadable"); }), /unreadable/);
});

test("W1-T14534 criterion 3: real registry reports run-task flags despite earlier name fields", () => {
  const result = scanDocsDrift(path =>
    path === "src/run-task.ts" || path === "docs/operator-guide.md"
      ? readFileSync(join(REPO_ROOT, path), "utf8")
      : sources[path]);
  const flags = result.findings.filter(f => f.kind === "undocumented_flag").map(f => f.detail);
  assert.ok(flags.includes("run-task --allow-stale"));
  assert.ok(flags.includes("run-task --rerun"));
  assert.ok(flags.every(flag => !flag.startsWith("operator-reviewer ")));
});

const DAY = Date.parse("2026-12-30T09:00:00.000Z");
const HOUR = 60 * 60_000;

/** The production pass over a real clone and a real ledger, whose older archives have been moved to cold storage. */
function garden(t: TestContext, files: Record<string, string>) {
  const { dir } = ownedFixtureDir(t, "docs-garden");
  const stateDir = join(dir, "state"), checkout = join(dir, "checkout"), ledger = join(stateDir, "ledger.ndjson");
  mkdirSync(stateDir);
  writeFileSync(ledger, "");
  mkdirSync(join(stateDir, LEDGER_COLD_DIRNAME));
  writeFileSync(ledgerColdIndexPath(stateDir), JSON.stringify({ archive: "ledger.ndjson.1", last_ts: "2026-11-01T00:00:00.000Z" }) + "\n");
  originWithClone(checkout, { scope: t, seed: files });
  const rows: Record<string, unknown>[] = [];
  const pass = (at: number) => docsGardenPass(stateDir, checkout, (step, data) => {
    const row = { ts: fixedClock(at).iso(), step, ...data };
    rows.push(row);
    appendFileSync(ledger, JSON.stringify(row) + "\n");
  }, fixedClock(at))();
  return { rows, pass, stateDir, checkout };
}
const { "docs/": _listing, ...seed } = sources;

test("W1-T14534 criterion 4: a pass writes one shadow row a UTC day and no other file", async t => {
  const g = garden(t, seed);
  const before = readdirSync(g.stateDir).sort();
  await g.pass(DAY);
  await g.pass(DAY + HOUR);
  assert.deepEqual(g.rows.map(r => r.step), ["docs_garden.shadow"]);
  assert.deepEqual(g.rows[0]!.counts, { unmapped_doc: 2, stale_policy_value: 1, undocumented_flag: 1 });
  await g.pass(DAY + 24 * HOUR);
  assert.deepEqual(g.rows.map(r => r.day), ["2026-12-30", "2026-12-31"]);
  assert.deepEqual(readdirSync(g.stateDir).sort(), before);
  assert.equal(readFileSync(join(g.checkout, "docs/README.md"), "utf8"), seed["docs/README.md"]);
});

test("W1-T14534 criterion 4: an unreadable source writes one unreadable row with its path and no count", async t => {
  const { "plan/policy.yaml": _policy, ...withoutPolicy } = seed;
  const g = garden(t, withoutPolicy);
  await g.pass(DAY);
  await g.pass(DAY + HOUR);
  assert.deepEqual(g.rows.map(r => [r.step, r.path, r.counts]), [["docs_garden.unreadable", "plan/policy.yaml", undefined]]);
});

test("W1-T14534 criterion 4: a day recorded in a rotated archive is not scanned again", async t => {
  const g = garden(t, seed);
  const recorded = { ts: fixedClock(DAY).iso(), step: "docs_garden.shadow", day: "2026-12-30" };
  writeFileSync(join(g.stateDir, "ledger.2026-12-30T10-00-00-000Z.ndjson.gz"), gzipSync(JSON.stringify(recorded) + "\n"));
  await g.pass(DAY + 2 * HOUR);
  assert.deepEqual(g.rows.map(r => [r.step, r.day]), []);
  await g.pass(DAY + 24 * HOUR);
  assert.deepEqual(g.rows.map(r => [r.step, r.day]), [["docs_garden.shadow", "2026-12-31"]], "control: the next day is scanned");
});

test("W1-T14534 criterion 4: a ledger file the daily check could not read is named once, with no count", async t => {
  for (const name of ["ledger.2026-12-30T08-00-00-000Z.ndjson.gz", "ledger.of-no-known-kind"]) {
    const g = garden(t, seed);
    const path = join(g.stateDir, name);
    writeFileSync(path, "not a ledger archive");
    await g.pass(DAY);
    await g.pass(DAY + HOUR);
    assert.deepEqual(g.rows.map(r => [r.step, r.path, r.reason, r.counts]),
      [["docs_garden.unreadable", path, "daily history incomplete", undefined]], name);
  }
});
