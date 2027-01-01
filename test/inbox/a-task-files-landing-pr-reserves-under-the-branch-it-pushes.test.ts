import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileCiLearningInDestination } from "#src/lib/ci-learning-destination.js";
import { landTaskFilesAsync } from "#src/lib/feedback-landing.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { landOpsPlanTaskFiles, productionPlanGardenOps } from "#src/lib/plan-gardener.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

async function landFrom(t: TestContext, sourceRepo: string, reserveInTarget: boolean, publishInUnrelatedCheckout = false) {
  const target = { owner: "acme", repo: "remudero-console" };
  const seed = gitRepo({ scope: t });
  const origin = gitRepo({ scope: t, bare: true });
  seed.git("push", origin.dir, "main");
  const checkout = gitRepo({ scope: t, cloneFrom: origin.dir });
  const targetCwd = gitRepo({ scope: t });
  targetCwd.addRemote("origin", `https://github.com/${target.owner}/${target.repo}.git`);
  const source = gitRepo({ scope: t });
  source.addRemote("origin", `https://github.com/${target.owner}/${sourceRepo}.git`);
  const state = ownedFixtureDir(t, "task-files-landing");
  const content = (id: string) => `- id: ${id}\n  status: queued\n  attempts: 0\n`;
  const holders: string[] = [];
  const prHeads: string[] = [];
  const cwd = process.cwd();
  process.chdir(reserveInTarget ? targetCwd.dir : source.dir);
  try {
    const result = await withLiveWritesAllowed(() => fileCiLearningInDestination([{
      findingId: "ci-learning:1:ci-gate", title: "A fixture lesson", gate: "ci-gate", pr: 1, prs: [1],
      repairFiles: [], dominantRepairFiles: [], remedySurface: "", author_class: "machine", verify: "human",
    }], { ...target, checkoutDir: checkout.dir }, [], {
      repoRoot: source.dir, stateRoot: state.dir, log: () => {},
      mintTaskId: async branch => {
        holders.push(branch);
        process.chdir(publishInUnrelatedCheckout ? seed.dir : source.dir);
        return "W1-T14017";
      },
      releaseTaskId: async () => assert.fail("the landing should keep the reservation"),
      renderShard: (_draft, id) => content(id),
      recordVerdict: () => ({ ok: true, reason: "" }),
      land: (opts, at, inputs, pin) => landOpsPlanTaskFiles({
        ...opts,
        planPrPreflight: async () => ({ ok: true, failures: [], unreadable: [] }),
        landTaskFiles: (root, files, options) => landTaskFilesAsync(root, files, {
          ...options,
          gh: args => {
            if (args[1] !== "create") return "[]";
            prHeads.push(args[args.indexOf("--head") + 1]);
            return `https://github.com/${target.owner}/${target.repo}/pull/1`;
          },
        }),
      }, at, inputs, pin),
    }));
    assert.deepEqual(result.refused, []);
    assert.equal(result.filed.length, 1, result.error);
    assert.equal(holders.length, 1);
    assert.equal(prHeads.length, 1);
    const [prHead] = prHeads;
    const [filed] = result.filed;
    assert.equal(origin.git("show", `refs/heads/${prHead}:${filed!.relPath}`), content(filed!.taskId).trimEnd());
    return { holder: holders[0], prHead };
  } finally {
    process.chdir(cwd);
  }
}

test("W1-T14017 criterion 1: the holder and published head agree across working directories", async t => {
  const fromTarget = await landFrom(t, "remudero", true);
  const fromSource = await landFrom(t, "remudero", false);
  assert.deepEqual(fromTarget, fromSource);
  assert.equal(fromTarget.holder, fromTarget.prHead);
});

test("W1-T14017 criterion 2: a cross-repository landing reserves under the scoped branch it pushes", async t => {
  const { holder, prHead } = await landFrom(t, "remudero", true);
  assert.match(prHead!, /^task-files-landing-acme-remudero-console-default-[a-f0-9]{12}$/);
  assert.equal(holder, prHead);
});

test("W1-T14017 criterion 3: a same-repository landing with no owner keeps the bare holder and PR branch", async t => {
  const { holder, prHead } = await landFrom(t, "remudero-console", true, true);
  assert.deepEqual([holder, prHead], ["task-files-landing", "task-files-landing"]);
});

test("the plan gardener carries its reservation identity into the landing", async t => {
  const source = gitRepo({ scope: t });
  source.addRemote("origin", "https://github.com/acme/remudero.git");
  const state = ownedFixtureDir(t, "plan-garden-landing");
  writeFileSync(join(state.dir, "plan-destination.json"), JSON.stringify({
    repository: "acme/remudero", kinds: ["task"],
  }));
  const heads: Array<string | undefined> = [];
  const ops = productionPlanGardenOps({
    repoRoot: source.dir, stateDir: state.dir, stateRoot: state.dir, log: () => {},
    landTaskFiles: async (_root, _files, options) => {
      heads.push(options.identity?.prHead);
      return { landed: [], waiting: [], refused: [], setAside: [], pushed: false };
    },
  });
  const holder = ops.landingBranch?.();
  assert.equal(holder, "task-files-landing");
  source.git("remote", "set-url", "origin", "https://github.com/acme/other.git");
  ops.land([], "main");
  await ops.settled();
  assert.deepEqual(heads, [holder]);
  assert.match(ops.landingBranch?.() ?? "", /^task-files-landing-acme-remudero-default-[a-f0-9]{12}$/);
});
