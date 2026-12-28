import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import type { GardenerDeps } from "#src/lib/gardener.js";
import { appendLedger } from "#src/lib/ledger.js";
import { readLedgerUnionRecordsSync } from "#src/lib/ledger-union.js";
import type { OpsCatalogApi } from "#src/lib/ops-catalog-source.js";
import { productionQueueJudgeGarden, rankingPath } from "#src/lib/queue-judge-gardener.js";
import { gitRepo, originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const TASK = "W1-T1";
const RECORD = `plan/tasks.d/${TASK}-waiting.yaml`;
const CHECKOUT_ERROR = "the ops catalog could not be read (ops-checkout-unreadable); nothing is ranked";
const WINDOW_ERROR = `${TASK}: malformed row 0: expected_outcome.starts_within`;

function world(t: TestContext, options: { staleCatalog?: boolean; badWindow?: boolean; stableMain?: boolean } = {}) {
  const { dir: root } = ownedFixtureDir(t, "queue-judge-unavailable");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  mkdirSync(join(root, "repos"));
  writeFileSync(join(stateDir, "plan-destination.json"), JSON.stringify({ repository: "acme/ops", kinds: ["task"] }));
  const publicRepo = gitRepo({ scope: t });
  mkdirSync(join(publicRepo.dir, "plan"));
  writeFileSync(join(publicRepo.dir, "plan/tasks.yaml"), "[]\n");
  const { origin, clone } = originWithClone(join(root, "repos", "ops"), {
    scope: t, seed: { "plan/tasks.yaml": "[]\n" },
  });
  const writer = gitRepo({ scope: t, cloneFrom: origin.dir });
  mkdirSync(join(writer.dir, "plan/tasks.d"));
  const record = (priority: number) => [
    `- id: ${TASK}`, "  title: waiting task", "  repo: remudero", "  depends_on: []",
    "  type: implement", "  verify: auto", "  risk: low", "  status: queued", "  attempts: 1",
    `  priority: ${priority}`, "  origin: operator-session#waiting-task", "",
  ].join("\n");
  const advance = (priority: number) => {
    writeFileSync(join(writer.dir, RECORD), record(priority));
    writer.git("add", RECORD);
    writer.git("commit", "-qm", `file priority ${priority}`);
    writer.git("push", "-q", "origin", "main");
    return writer.git("rev-parse", "HEAD");
  };
  const firstPin = advance(options.stableMain ? 4 : 3);
  let refReads = 0;
  const api: OpsCatalogApi = async (path) => {
    const route = path.slice("repos/acme/ops".length);
    const oid = route.slice(route.lastIndexOf("/") + 1);
    if (route === "") return { id: 42, full_name: "acme/ops", default_branch: "main" };
    if (route === "/git/ref/heads/main") {
      const sha = options.staleCatalog ? firstPin : origin.git("rev-parse", "main");
      // The closing ref response still names the pin. The checkout's next fetch sees the newer main.
      if (++refReads === 2 && !options.stableMain) advance(4);
      return { object: { type: "commit", sha } };
    }
    if (route.startsWith("/git/commits/")) return { sha: oid, tree: { sha: writer.git("rev-parse", `${oid}^{tree}`) } };
    if (route.startsWith("/git/trees/")) {
      const tree = writer.git("ls-tree", oid).split("\n").map((entry) => {
        const [mode, type, sha, path] = entry.split(/[ \t]/);
        return { mode, type, sha, path };
      });
      return { sha: oid, tree, truncated: false };
    }
    assert.ok(route.startsWith("/git/blobs/"));
    const blob = Buffer.from(writer.git("show", oid) + "\n");
    return { sha: oid, encoding: "base64", size: blob.length, content: blob.toString("base64") };
  };
  const clock = fixedClock(Date.parse("2026-12-27T20:00:00.191Z"));
  const log: GardenerDeps["log"] = (step, extra) => {
    appendLedger(join(stateDir, "ledger.ndjson"), { run_id: "GARDEN-queue-judge-test", task_id: "GARDENER", ...extra, step }, { clock });
  };
  const deps: GardenerDeps = {
    repoRoot: publicRepo.dir, stateDir, clock, log,
    openWorkspace: () => assert.fail("inventory does not open a workspace"),
  };
  const prompts: string[] = [];
  const garden = productionQueueJudgeGarden(deps, { ...deps, stateRoot: root, api }, {
    ledger: () => [], history: () => [], filingDates: () => new Map(), credited: () => 0,
    openPrNumbers: () => new Set(), incidents: () => [],
    judgeText: async (prompt) => {
      prompts.push(prompt);
      const pack = JSON.parse(prompt.split("\n").find((line) => line.startsWith(`{"id":"${TASK}"`))!);
      assert.equal(pack.priority, 4);
      const startsWithin = !options.badWindow && prompt.includes("Retry: expected_outcome.starts_within") ? 4 : "4 hours";
      return JSON.stringify({ moves: [{
        id: TASK, priority: 2, reason: "the task is waiting", evidence: ["origin"], expected_cost_of_delay: 5,
        expected_outcome: { unblocks_tasks: [], ends_incidents: [], unsticks_prs: [], starts_within: startsWithin },
      }] });
    },
  });
  const reasons = (step: string) => {
    const ledger = readLedgerUnionRecordsSync(stateDir, { step, refuseIncomplete: true });
    assert.ok(ledger.ok);
    return ledger.rows.map(({ reason, error }) => reason ?? error);
  };
  return { inventory: () => garden.spec.inventoryAsync!(), reasons, prompts, refReads: () => refReads, clone, origin, stateDir };
}

test("W1-T19611: queue_judge.unavailable no longer recurs", async (t) => {
  const w = world(t);
  const inventory = await w.inventory();
  assert.equal(inventory.plan?.ops?.pin, w.origin.git("rev-parse", "main"));
  assert.equal(w.clone.git("rev-parse", "origin/main"), inventory.plan?.ops?.pin);
  assert.equal(w.refReads(), 4);
  assert.equal(w.prompts.length, 2);
  assert.ok(w.prompts[1]!.length <= w.prompts[0]!.length);
  assert.deepEqual(inventory.moves.map(({ target, from, to, expectedOutcome }) => [target, from, to, expectedOutcome.starts_within]),
    [[TASK, 4, 2, 4]]);
  assert.deepEqual(w.reasons("plan.ops_checkout_unreadable"), ["ops-status-source-moved"]);
  assert.deepEqual(w.reasons("queue_judge.row_refused"), ["malformed row 0: expected_outcome.starts_within"]);
  assert.deepEqual(w.reasons("queue_judge.unavailable"), []);
});

test("W1-T19611: the symptom is still recorded when its failure occurs", async (t) => {
  await t.test("the checkout still cannot read the pin", async (t) => {
    const w = world(t, { staleCatalog: true });
    await assert.rejects(w.inventory, /ops catalog could not be read/);
    assert.equal(w.refReads(), 4);
    assert.deepEqual(w.prompts, []);
    assert.deepEqual(w.reasons("queue_judge.unavailable"), [CHECKOUT_ERROR]);
    assert.equal(existsSync(rankingPath(w.stateDir)), false);
  });
  await t.test("the judge still gives an invalid start window", async (t) => {
    const w = world(t, { badWindow: true, stableMain: true });
    await assert.rejects(w.inventory, /every proposed row was refused/);
    assert.equal(w.prompts.length, 2);
    assert.deepEqual(w.reasons("queue_judge.unavailable"), [`every proposed row was refused: ${WINDOW_ERROR}`]);
    assert.equal(existsSync(rankingPath(w.stateDir)), false);
  });
});
