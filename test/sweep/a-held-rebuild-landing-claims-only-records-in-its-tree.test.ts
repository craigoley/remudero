import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { Config } from "#src/lib/config.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { heldRebuildsOfTaskText, takeParkedPrRemedy, type ParkedPrDecision } from "#src/lib/parked-pr-remedy.js";
import { mergePlanBlobs } from "#src/lib/plan.js";
import { buildSweepEffects, escalationTaskIdFor, type BuildSweepEffectsDeps } from "#src/lib/sweep.js";
import { GIT_REPO_FIXTURE_IDENTITY, originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const REPO_URL = "https://github.com/fixture/remudero";
const LANDING_URL = `${REPO_URL}/pull/100`;
const decision: ParkedPrDecision = { remedy: "close-and-rebuild", reason: "the plan round is exhausted", inputCriteria: [] };
let nextId = 9144780;

function world(t: TestContext) {
  const { dir: root } = ownedFixtureDir(t, "w1-t14478");
  mkdirSync(join(root, "state"));
  const { origin, clone: checkout } = originWithClone(join(root, "checkout"), { scope: t, seed: { "plan/tasks.yaml": "[]\n" } });
  const plan = mergePlanBlobs([]);
  const { name, email } = GIT_REPO_FIXTURE_IDENTITY;
  const env = { ...process.env, GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email };
  const reserved: string[] = [], closed: string[] = [];
  const rows: Record<string, unknown>[] = [];
  const published: Array<{ head: string; body: string }> = [];
  let failWrite = false;
  let red = false;
  const head = () => {
    const sha = origin.git("for-each-ref", "--format=%(objectname)", "refs/heads/task-files-landing*");
    assert.match(sha, /^[0-9a-f]{40}$/);
    return sha;
  };
  const publishedBody = (body: string) => {
    const sha = head();
    for (const [, id, path] of body.matchAll(/grep: id: (W1-T\d+) in (\S+)/g)) {
      const content = origin.git("show", `${sha}:${path}`);
      assert.equal(heldRebuildsOfTaskText(content)[0]?.id, id, `the head already holds ${id} when the body is written`);
    }
    published.push({ head: sha, body });
  };
  const effects: BuildSweepEffectsDeps = {
    owner: "fixture", repo: "remudero", repoRoot: checkout.dir, config: { root, claudeBin: "/bin/true" } as Config,
    plan, reloadPlanForFixImpl: () => plan, ledgerPath: join(root, "state", "ledger.ndjson"), runId: "fixture", log: () => {},
    readJsonImpl: async args => { throw new Error(`unexpected API read: ${args.join(" ")}`); },
    planRepairGitImpl: (_file, args) => {
      if (failWrite && args.includes("update-index")) throw new Error("git could not write the holding index");
      return execFileSync("git", [...args], { encoding: "utf8", stdio: "pipe", env });
    },
    planRepairReserveIdImpl: () => {
      const id = `W1-T${nextId++}`;
      reserved.push(id);
      return id;
    },
    planPrPreflightImpl: () => ({ ok: true, failures: [], unreadable: [] }),
    ghJsonImpl: args => {
      if (args[0] === "pr" && args[1] === "list") {
        return published.length === 0 ? [] : [{ url: LANDING_URL, headRefOid: head(), mergeable: "MERGEABLE",
          statusCheckRollup: [{ name: "ci-gate", conclusion: red ? "FAILURE" : "SUCCESS" }] }];
      }
      if (args[0] === "pr" && args[1] === "create") {
        publishedBody(args[args.indexOf("--body") + 1]!);
        return LANDING_URL;
      }
      if (args[0] === "api" && args.includes("PATCH")) {
        publishedBody(args[args.indexOf("-f") + 1]!.slice("body=".length));
        return {};
      }
      throw new Error(`unexpected GitHub call: ${args.join(" ")}`);
    },
  };
  const { parkedPr: production } = buildSweepEffects(effects);
  assert.ok(production);
  const host = { ...production, closePr: async (url: string) => { closed.push(url); } };
  const act = (number: number) => withLiveWritesAllowed(() => takeParkedPrRemedy({
    prNumber: number, prUrl: `${REPO_URL}/pull/${number}`, headSha: headOfSource(number), isPlanFiling: true,
    planFiles: [`plan/tasks.d/W1-T${number}-original.yaml`], unmetCriteria: [],
  }, decision, [], host, {
    cause: "plan-round-exhausted", runId: "fixture", ledgerTaskId: escalationTaskIdFor({ prNumber: number }), nowIso: "2026-12-18T12:00:00Z",
    text: "what changes should the plan keep?", append: row => { rows.push(row); },
  }));
  return { act, closed, head, published, reserved, rows, redden: () => { red = true; }, refuseWrite: () => { failWrite = true; } };
}

const headOfSource = (number: number) => number.toString(16).padStart(40, "0");

test("W1-T14478 criterion 1: the open landing claims a held rebuild only alongside its committed file", async t => {
  const w = world(t);
  const first = await w.act(201);
  assert.ok(first.heldTaskId, first.reason);
  const initial = w.published[0]!;
  assert.match(initial.body, new RegExp(`grep: id: ${first.heldTaskId} in `));

  const waiting = await w.act(202);
  assert.ok(waiting.heldTaskId, waiting.reason);
  assert.deepEqual(w.published, [initial]);
  assert.equal(w.head(), initial.head);
  const waitingRow = w.rows.at(-1);

  w.redden();
  const added = await w.act(203);
  assert.ok(added.heldTaskId, added.reason);
  assert.equal(w.published.length, 2);
  const replacement = w.published[1]!;
  assert.notEqual(replacement.head, initial.head);
  for (const [id, number] of [[first.heldTaskId, 201], [waiting.heldTaskId, 202], [added.heldTaskId, 203]]) {
    assert.ok(replacement.body.includes(`- the held rebuild task ${id} for ${REPO_URL}/pull/${number} is filed | grep: id: ${id} in `));
  }
  assert.equal(w.rows.at(-1)?.landing_pr_url, LANDING_URL);
  assert.equal(waitingRow?.landing_pr_url, undefined, "the sealed head did not yet carry the queued rebuild");
});

test("W1-T14478 criterion 2: invariant:every-claimed-record-is-in-the-tree, a write failure leaves the body and logs the id", async t => {
  const w = world(t);
  const first = await w.act(201);
  assert.ok(first.heldTaskId, first.reason);
  const initial = w.published[0]!;
  w.redden();
  w.refuseWrite();
  const failed = await w.act(202);

  assert.match(failed.error ?? "", /git could not write the holding index/);
  assert.deepEqual(w.published, [initial]);
  assert.equal(w.head(), initial.head);
  assert.deepEqual(w.closed, [`${REPO_URL}/pull/201`]);
  const failure = w.rows.at(-1);
  assert.equal(failure?.outcome, "refused");
  assert.match(String(failure?.reason), /git could not write the holding index/);
  assert.equal(w.reserved.length, 2);
  assert.equal(failure?.reserved_id, w.reserved[1]);
});
