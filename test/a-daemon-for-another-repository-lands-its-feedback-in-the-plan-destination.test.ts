/** W1-T16840 acceptance: a daemon whose target is another repository lands its queued feedback only in the named plan destination. */
import { confirmPrivateRepositories } from "#test/helpers/private-escalation-route.js";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { daemonCommand } from "#test/helpers/run-task-daemon.js";
import { stageFeedbackCapture } from "#src/lib/feedback.js";
import { LANDING_BRANCH, feedbackLandingSweepRungs, landFeedbackStatusContent, queuedFeedbackDir, queuedFeedbackLandings } from "#src/lib/feedback-landing.js";
import { ledgerPathFor } from "#src/lib/ledger-path.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { resolveOwnerRepoAt } from "#src/lib/owner-repo.js";
import { planDestinationPath } from "#src/lib/plan-destination.js";
import { GIT_REPO_FIXTURE_IDENTITY, originWithClone, type GitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const TARGET = "example/managed-project";
const DESTINATION = "example/ops-plan";
const PUBLIC = resolveOwnerRepoAt(REPO_ROOT);
confirmPrivateRepositories(DESTINATION, TARGET, `${PUBLIC.owner}/${PUBLIC.repo}`, "another-owner/managed-project");
const PUBLIC_ID = "fb-0000000000001-abcdef";
const PUBLIC_PATH = `plan/feedback/${PUBLIC_ID}.yaml`;
const PUBLIC_ENTRY = `id: ${PUBLIC_ID}\nts: 2026-12-01T00:00:00.000Z\nraw: original\norigin: cli\nstatus: new\nattachments: []\n`;

function host(t: TestContext) {
  const home = ownedFixtureDir(t, "foreign-feedback").dir;
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
  });
  const root = join(home, "instance");
  const stateDir = join(root, "state");
  const reposDir = join(root, "repos");
  const configDir = join(home, ".config", "remudero");
  for (const dir of [stateDir, reposDir, configDir]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(configDir, "config.json"), JSON.stringify({ root, claudeBin: "/bin/true" }));
  const plan = join(home, "tasks.yaml");
  writeFileSync(plan, "[]\n");
  const { owner, repo } = resolveOwnerRepoAt(REPO_ROOT);
  const publicSlug = `${owner}/${repo}`;
  const publicRepo = originWithClone(join(reposDir, repo), { scope: t, seed: { [PUBLIC_PATH]: PUBLIC_ENTRY } });
  const target = originWithClone(join(reposDir, "managed-project"), { scope: t });
  const destination = originWithClone(join(reposDir, "ops-plan"), { scope: t });
  for (const { clone } of [publicRepo, destination]) {
    clone.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
    clone.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  }
  const prs: string[] = [];
  async function poll(self = false, reconcile = () => {}) {
    const args = self ? ["--allow-self-target"] : ["--repo", TARGET];
    assert.equal(await daemonCommand([...args, "--plan", plan, "--max", "0"], {
      repoRoot: publicRepo.clone.dir,
      buildSweepHook: () => async () => { reconcile(); },
      feedbackLandingSweepRungs: (_root, opts) => feedbackLandingSweepRungs(publicRepo.clone.dir, {
        ...opts,
        gh: (args) => {
          if (args[0] === "pr" && args[1] === "list") return "[]";
          assert.deepEqual(args.slice(0, 2), ["pr", "create"]);
          const at = args.indexOf("--repo");
          const slug = at < 0 ? publicSlug : args[at + 1]!;
          prs.push(slug);
          return `https://github.com/${slug}/pull/77\n`;
        },
      }),
      reviewCommand: async () => 0,
      runDaemon: async (_opts, deps) => {
        await withLiveWritesAllowed(async () => {
          if (self) {
            assert.ok(deps.sweepFeedbackLanding);
            await deps.sweepFeedbackLanding();
          } else {
            assert.equal(deps.sweepFeedbackLanding, undefined);
            assert.ok(deps.sweep);
            await deps.sweep();
          }
        });
        return { attempted: [], merged: [], stopReason: "stopped", costUsd: 0, ticks: 0 };
      },
    }), 0);
  }
  return {
    root, publicRepo, target, destination, prs, publicSlug, poll,
    nameDestination(repository = DESTINATION, kinds: string[] = ["feedback"]) {
      writeFileSync(planDestinationPath(stateDir), JSON.stringify({ repository, kinds }));
    },
    queueOwnRed() {
      const staged = stageFeedbackCapture(publicRepo.clone.dir, root, {
        raw: "the dependency bump failed while main passed", origin: "repair#dep-review",
        submissionKey: `dep-review:own-red:${TARGET}:example@2.0.0`,
      });
      assert.equal(staged.queued, true);
      return `plan/feedback/${staged.entry.id}.yaml`;
    },
    sweepRows(step = "feedback.landing_sweep") {
      return readFileSync(ledgerPathFor({ root }), "utf8").trim().split("\n")
        .map((line) => JSON.parse(line)).filter((row) => row.step === step);
    },
  };
}

function branches(origin: GitRepo): string {
  return origin.git("for-each-ref", "--format=%(refname:short)", "refs/heads");
}

test("W1-T16840 criterion 1: a foreign daemon lands a queued own-red proposal in the named plan destination", async (t) => {
  const h = host(t);
  h.nameDestination(DESTINATION, []);
  await h.poll(false, h.queueOwnRed);
  const [path] = queuedFeedbackLandings(h.root);
  assert.ok(path);
  assert.ok(branches(h.destination.origin).split("\n").includes(LANDING_BRANCH));
  assert.match(h.destination.origin.git("show", `${LANDING_BRANCH}:${path}`), /origin: repair#dep-review/);
  assert.deepEqual(h.prs, [DESTINATION]);

  h.destination.origin.git("update-ref", "refs/heads/main", LANDING_BRANCH);
  await h.poll();
  assert.deepEqual(queuedFeedbackLandings(h.root), []);
  assert.equal(h.destination.clone.git("rev-parse", "HEAD"), h.destination.origin.git("rev-parse", "main"));
  assert.deepEqual(h.prs, [DESTINATION]);
});

test("W1-T16840 criterion 2: a foreign daemon only opens a pull request in the plan destination", async (t) => {
  const h = host(t);
  h.nameDestination();
  const path = h.queueOwnRed();
  const change = PUBLIC_ENTRY.replace("status: new", "status: proposed");
  assert.deepEqual(landFeedbackStatusContent(h.publicRepo.clone.dir, PUBLIC_PATH, change, { stateRoot: h.root }).queued, [PUBLIC_PATH]);
  await h.poll();
  assert.deepEqual(h.prs, [DESTINATION]);
  assert.equal(h.destination.origin.git("diff", "--name-only", "main", LANDING_BRANCH), path);
  assert.equal(branches(h.target.origin), "main");
  assert.equal(branches(h.publicRepo.origin), "main");
  assert.ok(queuedFeedbackLandings(h.root).includes(PUBLIC_PATH));
});

test("W1-T16840 criterion 2: naming the target or public repository holds the queue", async (t) => {
  const h = host(t);
  const path = h.queueOwnRed();
  const conflicts = [TARGET.replace("example/", "EXAMPLE/"), h.publicSlug, "another-owner/managed-project"];
  for (const repository of conflicts) {
    h.nameDestination(repository);
    await h.poll();
  }
  assert.deepEqual(h.prs, []);
  assert.deepEqual(queuedFeedbackLandings(h.root), [path]);
  assert.deepEqual(h.sweepRows().map((row) => row.plan_destination_reason),
    conflicts.map(() => "the plan destination names the target or public repository"));
});

test("W1-T16840 criterion 3: a self daemon still lands public updates and routes new records to the destination", async (t) => {
  const h = host(t);
  h.nameDestination();
  const path = h.queueOwnRed();
  const change = PUBLIC_ENTRY.replace("status: new", "status: proposed");
  assert.deepEqual(landFeedbackStatusContent(h.publicRepo.clone.dir, PUBLIC_PATH, change, { stateRoot: h.root }).queued, [PUBLIC_PATH]);
  await h.poll(true);
  assert.deepEqual(h.prs, [h.publicSlug, DESTINATION]);
  assert.equal(h.publicRepo.origin.git("diff", "--name-only", "main", LANDING_BRANCH), PUBLIC_PATH);
  assert.equal(h.destination.origin.git("diff", "--name-only", "main", LANDING_BRANCH), path);
});

test("W1-T16840 criterion 3: a foreign daemon with no destination reports the waiting queue without landing", async (t) => {
  const h = host(t);
  const path = h.queueOwnRed();
  await h.poll();
  assert.deepEqual(h.prs, []);
  assert.deepEqual(queuedFeedbackLandings(h.root), [path]);
  assert.deepEqual(h.sweepRows().map((row) => [row.queue_waiting, row.plan_destination_reason]), [[1, "no plan destination is named"]]);
});

test("foreign reconciliation reports a feedback queue read failure and completes the pass", async (t) => {
  const h = host(t);
  h.nameDestination();
  const queue = queuedFeedbackDir(h.root);
  mkdirSync(dirname(queue), { recursive: true });
  writeFileSync(queue, "an instance file occupies the queue directory");

  await h.poll();
  assert.deepEqual(h.prs, []);
  const failures = h.sweepRows("daemon.feedback_landing_sweep.failed");
  assert.equal(failures.length, 1);
  assert.match(failures[0].error, /ENOTDIR/);
});
