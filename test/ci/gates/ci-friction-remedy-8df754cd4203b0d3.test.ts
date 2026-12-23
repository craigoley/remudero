import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
// @ts-ignore executable census module has no declaration file.
import { CENSUS_SNAPSHOT_ENV } from "#scripts/census-precheck.mjs";
// @ts-ignore executable ratchet module has no declaration file.
import { BASELINE_PATH as BASELINE, GATE } from "#scripts/write-only-ledger-step-ratchet.mjs";
import { censusRefusalRepairable } from "#src/lib/fix-census-retry.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const WRITER = "src/dispatch-fixture.ts";
const READER = "src/headroom-fixture.ts";
const STALE = ["dispatch.lane_target", "dispatch.lane_target_held"];
const UNRECORDED = "dispatch.host_headroom.recovered";

function recordedRound(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "rmd-ledger-precheck-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const save = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const baseline = (writeOnly: string[], recordOnly: Record<string, string> = {}) =>
    JSON.stringify({ writeOnly, recordOnly });
  // PR #21613's red before cc6cf733d6, reduced to the three steps that commit repaired.
  const baseBlobs = {
    [BASELINE]: baseline(STALE),
    [WRITER]: STALE.map((step) => `log("${step}", {});`).join("\n"),
  };
  const headBlobs = {
    ...baseBlobs,
    [READER]: `export function observe(step: string) {
  return step === "${STALE[0]}" || step === "${STALE[1]}";
}
log("${UNRECORDED}", {});`,
  };
  for (const [path, text] of Object.entries(headBlobs)) save(path, text);
  save("snapshot.json", JSON.stringify({
    version: 1, root, headSha: "head", mainSha: "base", mergeBase: "base",
    headPaths: Object.keys(baseBlobs), listedPaths: Object.keys(baseBlobs),
    basePaths: Object.keys(baseBlobs), baseBlobs, mainBlobs: { [BASELINE]: baseBlobs[BASELINE] },
  }));
  const check = () => {
    const result = spawnSync(process.execPath, [
      join(REPO_ROOT, "scripts/census-precheck.mjs"), "--root", root, "--counts-only",
    ], {
      encoding: "utf8",
      env: { ...process.env, PATH: root, [CENSUS_SNAPSHOT_ENV]: join(root, "snapshot.json") },
    });
    assert.ifError(result.error);
    return { status: result.status, output: result.stdout + result.stderr };
  };
  return {
    check,
    repair: () => save(BASELINE, baseline([], { [UNRECORDED]: "Headroom recovery audit row" })),
    growDebt: () => save(BASELINE, baseline([UNRECORDED])),
    readBaseline: () => readFileSync(join(root, BASELINE), "utf8"),
  };
}

test("W1-T16877: check:ci-log:comment-load-ratchet:write-only-ledger-step-blocked-n-unrecorded-n-stale-n-grown- is prevented, not retried", (t) => {
  const round = recordedRound(t);
  const before = round.readBaseline();
  const red = round.check();
  assert.equal(red.status, 1, red.output);
  assert.match(red.output, /write-only-ledger-step: BLOCKED — 1 unrecorded, 2 stale, 0 grown, 0 empty reason/);
  for (const step of [...STALE, UNRECORDED]) assert.ok(red.output.includes(step), red.output);
  assert.equal(round.readBaseline(), before);
  round.repair();
  const green = round.check();
  assert.equal(green.status, 0, green.output);
  assert.match(green.output, /census-precheck: counts OK/);
});

test("W1-T16877: a failure the remedy does not heal still gets its fix round", (t) => {
  const round = recordedRound(t);
  round.growDebt();
  const red = round.check();
  assert.equal(red.status, 1, red.output);
  const row = /this branch grows 1 census count\(s\) CI will refuse:\n {2}([\w-]+): BLOCKED — 0 unrecorded, 0 stale, 1 grown/.exec(red.output);
  assert.ok(row, red.output);
  assert.equal(row[1], GATE);
  assert.equal(censusRefusalRepairable({ censuses: [row[1]!] }, {
    harnessCommits: true, leftEdits: true, action: "commit",
  }), true);
});
