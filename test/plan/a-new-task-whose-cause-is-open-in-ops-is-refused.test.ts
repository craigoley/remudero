import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { stringify } from "yaml";

import { openFilingOf } from "#src/lib/catalog-origins.js";
import { REGISTERED_GARDEN_NAMES } from "#src/lib/garden-registry.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { planDestinationPath } from "#src/lib/plan-destination.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { GIT_REPO_FIXTURE_IDENTITY, originWithClone } from "#test/helpers/git-repo.js";
import { daemonGardenWorkspace, type GardenName } from "#test/helpers/run-task-test.js";

const run = promisify(execFile);
const CAUSE = "a-new-path:src/subject.ts";
const pathOf = (id: string): string => `plan/tasks.d/${id}-fixture.yaml`;
const record = (id: string, extra: Record<string, unknown> = {}): string =>
  stringify([{ id, title: "Fix the cause", repo: "remudero", status: "queued", attempts: 0, origin: CAUSE, ...extra }]);

/** The public repository and the ops one, each a bare origin and a clone, as the daemon's own workspace finds them. */
function world(t: TestContext, held: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}open-cause-`));
  mkdirSync(join(root, "state"), { recursive: true });
  const pub = originWithClone(join(root, "public"), { seed: { "plan/tasks.yaml": "[]\n", "plan/tasks.d/keep.txt": "\n", "world.txt": `${root}\n` } });
  const ops = originWithClone(join(root, "repos", "remudero-ops"), { seed: { "plan/tasks.yaml": "[]\n", "world.txt": `${root} ops\n`, ...held } });
  for (const { clone } of [pub, ops]) {
    clone.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
    clone.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  }
  writeFileSync(planDestinationPath(join(root, "state")), JSON.stringify({ repository: "acme/remudero-ops", kinds: ["task"] }));
  t.after(() => {
    for (const { origin } of [pub, ops]) origin.cleanup();
    rmSync(root, { recursive: true, force: true });
  });
  const rows: Array<Record<string, unknown>> = [];
  const ctx = { config: { root } as Parameters<typeof daemonGardenWorkspace>[0]["config"], repoRoot: pub.clone.dir, owner: "acme", repo: "remudero",
    log: (step: string, extra: Record<string, unknown> = {}) => { rows.push({ ...extra, step }); } };
  return { ctx, rows, opsGit: async (...args: string[]) => (await run("git", ["-C", ops.clone.dir, ...args])).stdout };
}

test("W1-T17968: every registered gardener's new task is refused when an open ops record has its cause", async (t) => {
  const w = world(t, { [pathOf("W1-T90002")]: record("W1-T90002") });
  // Each name through the workspace the daemon builds for it: a garden registered later is covered without a word here.
  for (const name of REGISTERED_GARDEN_NAMES) {
    w.rows.length = 0;
    const ws = await daemonGardenWorkspace(w.ctx, name as GardenName)();
    try {
      writeFileSync(join(ws.root, pathOf("W1-T95001")), record("W1-T95001"));
      const landed = await withLiveWritesAllowed(() => ws.land({ paths: [pathOf("W1-T95001")], title: "chore(plan): file the task",
        body: `File one task.\n\n## Acceptance\n- claim: the task is filed\n  proof: grep: id: W1-T95001 in ${pathOf("W1-T95001")}` }));
      assert.equal(landed, undefined, name);
      assert.deepEqual(w.rows.filter((row) => row.step === `${name}.garden_plan_destination`).map((row) => [row.outcome, row.error]),
        [["refused", `the cause ${CAUSE} is already filed as W1-T90002, which is open`]], name);
    } finally { await ws.dispose(); }
  }
});

test("W1-T17968: only an open record with the same whole cause holds it", async (t) => {
  // Longer than a YAML writer keeps on one line, as a flaky test's file and title are.
  const long = `flake-incident:test/${"a-long-test-file-name-".repeat(4)}ends.test.ts#a title that is long enough to be folded over several lines`;
  const w = world(t, {
    [pathOf("W1-T90003")]: record("W1-T90003", { status: "merged" }),
    [pathOf("W1-T90004")]: record("W1-T90004", { status: "blocked", retirement: "withdrawn" }),
    [pathOf("W1-T90005")]: record("W1-T90005", { origin: `${CAUSE}x` }),
    [pathOf("W1-T90006")]: record("W1-T90006", { origin: "another cause", note: `see ${CAUSE}` }),
    [pathOf("W1-T90007")]: record("W1-T90007", { origin: long, status: "blocked" }),
  });
  const holderOf = async (origin: string): Promise<string | undefined> => (await openFilingOf(record("W1-T95001", { origin }), "plan/tasks.d", w.opsGit))?.id;
  assert.equal(await holderOf(CAUSE), undefined);
  assert.equal(await holderOf(`${CAUSE}x`), "W1-T90005", "the search sees this catalog");
  assert.equal(await holderOf(long), "W1-T90007", "a folded cause is found, and a parked record is open");
  assert.equal(await holderOf("a cause no record names"), undefined);
});

test("W1-T17968: a search that did not run files nothing", async () => {
  const broken = async (): Promise<string> => { throw Object.assign(new Error("fatal: not a git repository"), { code: 128 }); };
  await assert.rejects(openFilingOf(record("W1-T95001"), "plan/tasks.d", broken), /not a git repository/);
});
