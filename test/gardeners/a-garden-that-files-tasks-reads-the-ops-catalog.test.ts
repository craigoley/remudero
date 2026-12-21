import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { flakeIncidentOrigin, runFlakeIncidentGardener } from "#src/lib/flake-incident-gardener.js";
import { REGISTERED_GARDEN_NAMES } from "#src/lib/garden-registry.js";
import type { OpsCatalogSnapshot } from "#src/lib/ops-catalog-source.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const TEST_FILE = "test/a-flaky.test.ts";
const TITLE = "a flaky title";
const ORIGIN = flakeIncidentOrigin(TEST_FILE, TITLE);
const NOW = Date.parse("2026-12-21T12:00:00Z");

function harness(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}flake-ops-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "state"));
  mkdirSync(join(root, "plan", "tasks.d"), { recursive: true });
  mkdirSync(join(root, "test"));
  writeFileSync(join(root, TEST_FILE), "");
  const ledger = join(root, "state", "ledger.ndjson");
  const log = (step: string, extra: Record<string, unknown> = {}) =>
    appendFileSync(ledger, JSON.stringify({ ts: new Date(NOW).toISOString(), step, ...extra }) + "\n");
  for (const pr of [101, 102, 103, 104]) {
    log("test.flake_retry", { file: TEST_FILE, headline: "recovered on retry", ci_run_id: pr * 10, shard: 3, source: "selector-shadow",
      retry_outcome: "recovered", head_sha: `head-${pr}`, base_sha: `base-${pr}`, pr_numbers: [pr], titles: [TITLE] });
  }
  let landed = 0;
  const deps = { stateDir: join(root, "state"), repoRoot: root, clock: fixedClock(NOW), log,
    openWorkspace: () => ({ root, branch: "selector-shadow-garden-1", dispose: () => {},
      land: () => `https://github.com/acme/remudero/pull/${20000 + ++landed}` }) };
  const run = (extra: { opsSnapshot?: () => OpsCatalogSnapshot | undefined } = {}) => runFlakeIncidentGardener(deps, {
    mintTaskId: () => "W1-T9001", readChangedPaths: () => ["src/lib/unrelated.ts"], planTasks: () => [], readSource: () => "", ...extra });
  const rows = (step: string) => readFileSync(ledger, "utf8").split("\n").filter(Boolean)
    .map(line => JSON.parse(line) as Record<string, unknown>).filter(row => row.step === step);
  return { root, run, rows, landed: () => landed };
}

const catalog = (task: Record<string, unknown>) =>
  ({ outcome: "ok", plan: { tasks: [{ id: "W1-T8001", origin: ORIGIN, ...task }], byId: new Map() } }) as unknown as OpsCatalogSnapshot;

test("a flake incident open in the ops catalog is not filed again", async t => {
  const held = harness(t);
  await held.run({ opsSnapshot: () => catalog({ status: "queued" }) });
  assert.equal(held.landed(), 0);
  assert.deepEqual(held.rows("flake_incident.skipped").map(row => row.reason), ["open-task W1-T8001"]);
  // The ops record's own status decides: a merged repair does not hold evidence no filing has cited.
  const merged = harness(t);
  await merged.run({ opsSnapshot: () => catalog({ status: "merged" }) });
  assert.equal(merged.landed(), 1);
  // No plan destination: the public plan alone, as before.
  const off = harness(t);
  await off.run();
  assert.equal(off.landed(), 1);
});

test("a flake incident is not filed while the ops catalog cannot be read", async t => {
  const refused = harness(t);
  await refused.run({ opsSnapshot: () => ({ outcome: "unreadable" }) as unknown as OpsCatalogSnapshot });
  assert.equal(refused.landed(), 0);
  assert.match(String(refused.rows("flake_incident.filing_failed")[0]?.error), /ops catalog is unreadable \(unreadable\)/);
  const damaged = harness(t);
  writeFileSync(join(damaged.root, "state", "plan-destination.json"), "not JSON");
  await damaged.run();
  assert.equal(damaged.landed(), 0);
  assert.match(String(damaged.rows("flake_incident.filing_failed")[0]?.error), /plan destination is unreadable/);
});

/** Where each registered garden that mints task ids reads the ops catalog, when that is not in its own registry case. */
const FILER_MODULES: Readonly<Record<string, string>> = {
  gate: "gate-gardener", "ci-friction": "ci-friction-gardener", "selector-shadow": "selector-shadow-gardener",
  "flake-incident": "flake-incident-gardener", scout: "scout-gardener", flow: "flow-gardener", "flow-remedy": "flow-remedy-gardener",
  "fix-lane": "fix-lane-gardener", redesign: "redesign-gardener", "queue-judge": "queue-judge-gardener",
};
/** Known to read the public plan alone. An entry whose garden gains an ops read must be deleted. */
const NO_OPS_READ: Readonly<Record<string, string>> = { scout: "effect not measured", "queue-judge": "effect not measured" };
const OPS_READ = /\b(?:readEscalationOpsSnapshot|readOpsSnapshotForDedupe|withOpsSnapshot|readOpsCatalogSnapshotAsync|withCiFrictionDestinationPlan|ladderOpsReader)\(|\breadOpsPlan: ops\.read\b|\bplanInventory\([^()]*,[^()]*,[^()]*\)/;

test("every registered garden that files tasks reads the ops catalog or is a named exception", () => {
  const code = (file: string) => readFileSync(join(REPO_ROOT, file), "utf8").replace(/^\s*(?:\/\/|\*|\/\*).*$/gm, "");
  const registry = code("src/run-task.ts").split("export function buildRegisteredGarden(")[1]!;
  const caseOf = (name: string) => {
    const at = registry.indexOf(`case "${name}":`);
    assert.notEqual(at, -1, `${name} has no case in buildRegisteredGarden`);
    const rest = registry.slice(at);
    return rest.slice(0, rest.slice(1).search(/\n {4}case "|\n {2}\}\n/) + 1);
  };
  const filers = REGISTERED_GARDEN_NAMES.filter(name => /[mM]intTaskId|TaskIdMinter/.test(caseOf(name)));
  assert.ok(filers.includes("fix-lane") && filers.includes("hot-file"), `the filers were found: ${filers.join(", ")}`);
  // The flake-incident garden runs inside the selector-shadow pass; the queue judge edits records and mints none.
  for (const name of [...filers, "flake-incident", "queue-judge"]) {
    const own = REGISTERED_GARDEN_NAMES.includes(name as never) ? caseOf(name) : "";
    const reads = OPS_READ.test(own) || (FILER_MODULES[name] !== undefined && OPS_READ.test(code(`src/lib/${FILER_MODULES[name]}.ts`)));
    assert.equal(reads, NO_OPS_READ[name] === undefined, NO_OPS_READ[name] === undefined
      ? `${name} files tasks but never reads the ops catalog, so it cannot see what it filed`
      : `${name} now reads the ops catalog: delete its exception`);
  }
});
