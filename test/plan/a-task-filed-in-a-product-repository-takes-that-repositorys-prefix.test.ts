import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { unreservedFiledIds } from "#src/lib/plan-architect.js";
import { planDestinationPath } from "#src/lib/plan-destination.js";
import { writeDaemonTargetRecord } from "#src/lib/repo-location.js";
import { reservePlanRepairTaskId, type PlanRepairIdTarget } from "#src/lib/sweep.js";
import { mintProductTaskId, mintProductTaskIdAsync, taskIdNamespace, type ProductTaskIdNamespace } from "#src/lib/task-id-namespace.js";
import { ghShim, type GhShimRoute } from "#test/helpers/gh-shim.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { approveCommand } from "#test/helpers/run-task-test.js";
import { UNFILED_PROOF_TITLE } from "#test/helpers/unfiled-proof.js";

// W1-T18017. On 2026-12-22 remudero-site's approve counted the site plan's own W1 ids and reserved W1-T17774 on the
// site's origin. Core had reserved the same id on its own origin, so one id named two tasks.
const PRODUCT = { owner: "fixture-owner", repo: "remudero-site" };
const OWN = { owner: "craigoley", repo: "remudero" };

const task = (id: string, title: string): string =>
  `- id: ${id}\n  title: ${title}\n  repo: remudero-site\n  depends_on: []\n  type: implement\n  verify: human\n  status: queued\n  attempts: 0\n`;
/** The product's plan holds two ids under its own prefix and one stray W1 id, as remudero-site's did. */
const PRODUCT_PLAN = task("SHOP-T1", "the first product task") + task("SHOP-T2", "the second product task") + task("W1-T900", "a stray core id");

const TITLES: Record<string, string> = {
  "P-NEW": "rotate the nightly backup key", "P-A": "rename the cache sweep timer", "P-B": "count stale lane leases hourly",
};
const draft = (id: string) => ({
  proposalId: id, stampLine: `- ${id} (plan) — RATIFIED -> NEW-1.`, anchorFingerprint: "",
  fragmentYaml: `- id: NEW-1\n  title: ${TITLES[id]}\n  repo: remudero-site\n  type: implement\n  verify: auto\n  origin: architect\n` +
    '  files: [src/lib/plan.ts]\n  design: "NO-INVARIANTS: a fixture task."\n  acceptance:\n    - claim: the approval files its task\n' +
    `      proof: "unit test: ${UNFILED_PROOF_TITLE}"\n`,
});

const idRefs = (origin: GitRepo): string[] =>
  origin.git("for-each-ref", "--format=%(refname)", "refs/rmd-id/").split("\n").filter(Boolean).map((ref) => ref.slice("refs/rmd-id/".length));

/** A bare origin whose main holds `plan`, and a checkout of it. */
function repository(t: TestContext, plan: string): { origin: GitRepo; checkout: GitRepo } {
  const origin = gitRepo({ bare: true, scope: t });
  const seed = gitRepo({ scope: t });
  mkdirSync(join(seed.dir, "plan", "tasks.d"), { recursive: true });
  mkdirSync(join(seed.dir, "src", "lib"), { recursive: true });
  writeFileSync(join(seed.dir, "plan", "tasks.yaml"), plan);
  writeFileSync(join(seed.dir, "MASTER-PLAN.md"), "# MASTER PLAN\n\nfixture\n");
  writeFileSync(join(seed.dir, "src", "lib", "plan.ts"), "");
  seed.git("add", "-A"); seed.git("commit", "--quiet", "-m", "chore: seed the plan");
  seed.addRemote("origin", origin.dir); seed.git("push", "--quiet", "origin", "main");
  const checkout = gitRepo({ cloneFrom: origin.dir, scope: t });
  checkout.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  checkout.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  return { origin, checkout };
}

/** An instance whose daemon drains the product, with drafts waiting for an approval. Git and the reservations are real. */
function productInstance(t: TestContext, ids: string[]) {
  const root = ownedFixtureDir(t, "product-approve").dir;
  const home = join(root, "home");
  const { origin, checkout } = repository(t, PRODUCT_PLAN);
  const productRoot = join(root, "repos", PRODUCT.repo);
  mkdirSync(join(root, "repos"), { recursive: true });
  checkout.git("worktree", "add", "--quiet", "--detach", productRoot, "main");
  const config = { claudeBin: "/usr/bin/true", root, installRoot: REPO_ROOT };
  mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify(config));
  const state = join(root, "state");
  assert.equal(writeDaemonTargetRecord(state, { ...PRODUCT, isSelf: false, checkoutRoot: productRoot }).written, true);
  const drafts = ids.map(draft);
  writeFileSync(join(state, "inbox-proposals.json"),
    JSON.stringify({ proposals: drafts.map((d) => ({ id: d.proposalId, summary: `approve ${d.proposalId}`, evidenceAnchors: [] })) }));
  writeFileSync(join(state, "inbox-drafts.json"), JSON.stringify(Object.fromEntries(drafts.map((d) => [d.proposalId, d]))));
  const ledger = join(state, "ledger.ndjson");
  writeFileSync(ledger, "");
  const slug = `${PRODUCT.owner}/${PRODUCT.repo}`;
  const info = join(root, "pr.json");
  const view = join(root, "head.json");
  const q = (path: string) => "'" + path.replaceAll("'", "'\"'\"'") + "'";
  writeFileSync(join(origin.dir, "hooks", "post-receive"), ["#!/bin/sh", "while read old new ref; do",
    'case "$ref" in refs/heads/run-*)', 'b="${ref#refs/heads/}"',
    `printf '{"number":1,"state":"open","merged_at":null,"head":{"sha":"%s","ref":"%s"},"base":{"ref":"main"}}\\n' "$new" "$b" > ${q(info)}`,
    `printf '{"headRefName":"%s"}\\n' "$b" > ${q(view)} ;;`, "esac", "done", ""].join("\n"), { mode: 0o700 });
  const routes: GhShimRoute[] = [
    { when: `api --method POST repos/${slug}/pulls`, stdout: JSON.stringify({ html_url: `https://github.com/${slug}/pull/1`, number: 1 }) },
    { when: `${slug}/pull/1 --json headRefName`, stdoutFile: view },
    { when: `repos/${slug}/pulls/1`, stdoutFile: info },
    { when: "pulls?state=open", stdout: "[]" }, { when: "pulls?head=", stdout: "[]" },
    // A terminal-red CI answer stops the command before any review or merge.
    { when: "/check-runs", stdout: JSON.stringify({ check_runs: [{ name: "ci", status: "completed", conclusion: "failure" }] }) },
    { when: "/status", stdout: JSON.stringify({ statuses: [] }) },
  ];
  const shim = ghShim(routes, { kind: "product-approve-gh" });
  const saved = { HOME: process.env.HOME, PATH: process.env.PATH };
  return {
    origin,
    async approve(): Promise<number | string> {
      process.env.HOME = home;
      process.env.PATH = `${shim.dir}:${saved.PATH}`;
      try {
        return await withLiveWritesAllowed(() => approveCommand(ids, { config: config as never, planPath: join(productRoot, "plan", "tasks.yaml") }))
          .catch((error: unknown) => String(error));
      } finally {
        process.env.HOME = saved.HOME;
        process.env.PATH = saved.PATH;
      }
    },
    filed(): string[] {
      const [branch] = origin.git("for-each-ref", "--format=%(refname:short)", "refs/heads/run-*").split("\n").filter(Boolean);
      return branch === undefined ? [] : origin.git("diff", "--name-only", "main", branch, "--", "plan/tasks.d").split("\n").filter(Boolean);
    },
    errors: () => readFileSync(ledger, "utf8").split("\n").filter((line) => /error|failed/.test(line)).join("\n"),
  };
}

test("W1-T18017 criterion 1: an approval in a product repository files the product's own next id, reserved on its origin", async (t) => {
  const f = productInstance(t, ["P-NEW"]);
  assert.equal(await f.approve(), 1, `the fixture's red CI stops the command\n${f.errors()}`);
  assert.deepEqual(f.filed(), ["plan/tasks.d/SHOP-T3-rotate-the-nightly-backup-key.yaml"], f.errors());
  assert.deepEqual(idRefs(f.origin), ["SHOP-T3"], "no W1 id is counted from the product's plan or reserved on its origin");
});

test("W1-T18017 criterion 2: a batch approval in a product repository gives each member its own next product id", async (t) => {
  const f = productInstance(t, ["P-A", "P-B"]);
  assert.equal(await f.approve(), 1, `the fixture's red CI stops the command\n${f.errors()}`);
  assert.deepEqual(f.filed(), ["plan/tasks.d/SHOP-T3-rename-the-cache-sweep-timer.yaml", "plan/tasks.d/SHOP-T4-count-stale-lane-leases-hourly.yaml"], f.errors());
  assert.deepEqual(idRefs(f.origin), ["SHOP-T3", "SHOP-T4"]);
});

test("W1-T18017 criterion 4: a plan repair in a product repository reserves the product's own prefix", (t) => {
  const product = repository(t, PRODUCT_PLAN);
  const stateDir = join(ownedFixtureDir(t, "product-repair").dir, "state");
  const target: PlanRepairIdTarget = { ...PRODUCT, stateDir, ownRepository: () => OWN };
  const branch = "run-SHOP-T2-1700000000000";
  const reserve = (to: PlanRepairIdTarget) => withLiveWritesAllowed(() => reservePlanRepairTaskId(product.checkout.dir, branch, undefined, undefined, to));
  assert.equal(reserve(target), "SHOP-T3");
  assert.equal(reserve(target), "SHOP-T4", "an id its origin already holds is not handed out twice");
  assert.deepEqual(idRefs(product.origin), ["SHOP-T3", "SHOP-T4"]);
  // The instance's own repository, named in another case, keeps W1 ids.
  assert.equal(reserve({ owner: "Craigoley", repo: "Remudero", stateDir, ownRepository: () => OWN }), "W1-T901");
  // A repository that cannot be told from core, or from the plan destination, gets no id at all.
  assert.throws(() => reserve({ ...target, ownRepository: () => { throw new Error("/secret/path"); } }),
    (error: Error) => /own repository cannot be read/.test(error.message) && !error.message.includes("/secret/path"));
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(planDestinationPath(stateDir), "{");
  assert.throws(() => reserve(target), /plan destination cannot be read/);
  assert.deepEqual(idRefs(product.origin), ["SHOP-T3", "SHOP-T4", "W1-T901"], "a refusal reserves nothing");
});

test("W1-T18017 criterion 5: a plan repair in the plan destination reserves its W1 id in the instance's own repository", (t) => {
  const own = repository(t, task("W1-T40", "a core task"));
  const ops = repository(t, task("W1-T57", "a task filed in the destination"));
  own.origin.git("update-ref", "refs/rmd-id/W1-T58", own.origin.git("rev-parse", "main").trim());
  const stateDir = join(ownedFixtureDir(t, "destination-repair").dir, "state");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(planDestinationPath(stateDir), JSON.stringify({ repository: "fixture-owner/fixture-ops", kinds: ["task"] }));
  const id = withLiveWritesAllowed(() => reservePlanRepairTaskId(ops.checkout.dir, "run-W1-T57-1700000000000", undefined, undefined,
    { owner: "fixture-owner", repo: "fixture-ops", stateDir, ownRepository: () => OWN, ownCheckout: own.checkout.dir }));
  assert.equal(id, "W1-T59", "above the destination's plan and the id another writer holds");
  assert.deepEqual(idRefs(own.origin), ["W1-T58", "W1-T59"]);
  assert.deepEqual(idRefs(ops.origin), [], "a W1 id reserved in the destination is one no other W1 writer reads");
});

test("W1-T18017 criterion 6: an unread origin refuses the product mint, and an unread open pull request list is named", async () => {
  const namespace: ProductTaskIdNamespace = { kind: "product", prefix: "SHOP", planTexts: [PRODUCT_PLAN] };
  const answer = (stdout: string, status = 0) => ({ status, stdout, stderr: status === 0 ? "" : "fixture: unreachable" });
  // Each surface raises the start on its own: a run branch, a reservation ref, an open pull request.
  const run = (args: string[]) => answer(args.includes("--heads") ? "x\trefs/heads/run-SHOP-T7-1\n" : "x\trefs/rmd-id/SHOP-T9\n");
  assert.deepEqual(mintProductTaskId(namespace, run, () => ["Remudero-Task: SHOP-T12"]), { n: 13, degraded: [] });
  assert.deepEqual(await mintProductTaskIdAsync(namespace, async (args) => run(args), () => []), { n: 10, degraded: [] });
  assert.deepEqual(mintProductTaskId(namespace, () => answer(""), () => { throw new Error("no answer"); }),
    { n: 3, degraded: [{ source: "open-prs", reason: "no answer" }] });
  assert.throws(() => mintProductTaskId(namespace, () => answer("", 128), () => []), { name: "TaskIdReservationError", outcome: "unreachable" });
  await assert.rejects(mintProductTaskIdAsync(namespace, async () => answer("", 128), () => []), { name: "TaskIdReservationError" });
  // The default own repository is the one this checkout's origin names.
  assert.deepEqual(taskIdNamespace(REPO_ROOT, OWN), { kind: "core" });
  // The report of an id nobody reserved reads a product's ids too.
  const diff = "+- id: SHOP-T3\n+- id: SHOP-T8\n+- id: W1-T9\n";
  assert.deepEqual(unreservedFiledIds(diff, ["SHOP-T3"]), ["SHOP-T8", "W1-T9"]);
});
