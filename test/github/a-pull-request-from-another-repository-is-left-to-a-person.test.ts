import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { test } from "node:test";
import { runStepsAsync } from "#src/lib/git-push.js";
import { ghJson, ghJsonAsync, withHeadRepositoriesStated } from "#src/lib/github-transport.js";
import { leftToPersonRecorder } from "#src/lib/left-to-person.js";
import { fetchOpenPrsRest, headRepositoryRefusal } from "#src/lib/open-prs-rest.js";
import { listReviewCandidates } from "#src/lib/remote-review-runner.js";
import { sharedCommitsGuardSteps } from "#src/lib/shared-commits-guard.js";
import { HEAD, home, listing, OTHER_REPO, OWN, review, row, VIEW_DEPS } from "#test/helpers/pull-request-pick-up.js";
import { buildOpenPrViews, buildOpenPrViewsAsync, depReviewCommand, fixCommand } from "#test/helpers/run-task-test.js";

test("the open pull request list leaves out a head in another repository and records it once", async (t) => {
  const { ledgerPath, left } = home(t);
  const { fetch } = listing([row({ number: 41 }), row({ repo: OTHER_REPO })]);
  for (let pass = 0; pass < 2; pass++) {
    assert.deepEqual(buildOpenPrViews("acme", "core", ledgerPath, { ...VIEW_DEPS, fetch }).map((view) => view.prNumber), [41]);
    const views = await buildOpenPrViewsAsync("acme", "core", ledgerPath, { ...VIEW_DEPS, readRequiredContextsAsync: async () => ({ kind: "none" }),
      fetchAsync: async (args) => fetch(args) });
    assert.deepEqual(views.map((view) => view.prNumber), [41]);
  }
  assert.deepEqual(left().map(({ pr_number, pr_url, head_sha, reason, at }) => ({ pr_number, pr_url, head_sha, reason, at })), [
    { pr_number: 42, pr_url: `https://github.com/${OWN}/pull/42`, head_sha: HEAD, reason: "head-in-another-repository", at: "listing" }]);
  const alone = listing([row({ repo: OTHER_REPO })]);
  assert.deepEqual(buildOpenPrViews("acme", "core", ledgerPath, { ...VIEW_DEPS, fetch: alone.fetch }), []);
  assert.deepEqual(alone.reads, [`repos/${OWN}/pulls?state=open&per_page=100`], "its checks and status are not read");
  assert.equal(left().length, 1, "a later pass adds no second row");
  rmSync(ledgerPath);
  buildOpenPrViews("acme", "core", ledgerPath, { ...VIEW_DEPS, fetch });
  assert.equal(left().length, 0, "nor does a pass after the ledger rotated");
});

test("a head whose row could not be written is recorded by the next pass", (t) => {
  const { ledgerPath, left } = home(t);
  const pr = { number: 42, url: `https://github.com/${OWN}/pull/42`, headSha: HEAD };
  mkdirSync(ledgerPath, { recursive: true });
  assert.throws(() => leftToPersonRecorder(ledgerPath, "listing")(pr, "head-in-another-repository"), { code: "EISDIR" });
  rmSync(ledgerPath, { recursive: true });
  leftToPersonRecorder(ledgerPath, "listing")(pr, "head-in-another-repository");
  assert.equal(left().length, 1);
});

test("a head repository that GitHub leaves out of its answer is unreadable and refused", async () => {
  const { head: { ref, sha }, ...rest } = row();
  const answers = [{ ...rest, head: { ref, sha } }, { ...rest, head: { ref, sha, repo: null } }, { ...rest, head: { ref, sha, repo: { id: 3 } } }, { ...rest, head: undefined }];
  for (const answer of answers) {
    const list = JSON.stringify([answer]);
    const refused: string[] = [];
    const steps = fetchOpenPrsRest("acme", "core", (args) => ghJson(args, undefined, () => `HTTP/2.0 200 OK\n\n${list}`));
    assert.deepEqual(steps, [], list);
    const single = await ghJsonAsync(["api", `repos/${OWN}/pulls/42`], (async () => ({ stdout: JSON.stringify(answer), stderr: "" })) as never);
    refused.push(String(headRepositoryRefusal(single as object, "acme", "core")));
    const pages = withHeadRepositoriesStated(["api", `repos/${OWN}/pulls?state=open&per_page=100`, "--paginate", "--slurp"], [[structuredClone(answer)]]) as object[][];
    refused.push(String(headRepositoryRefusal(pages[0]![0], "acme", "core")));
    const branch = withHeadRepositoriesStated(["pr", "view", "topic", "--json", "number,isCrossRepository"], { number: 42 });
    refused.push(String(headRepositoryRefusal(branch as object, "acme", "core")));
    assert.deepEqual(refused, Array(3).fill("head-repository-unreadable"));
  }
  const own = [structuredClone(row())];
  assert.deepEqual(withHeadRepositoriesStated(["api", `repos/${OWN}/pulls?state=open`], own), [row()], "control: a stated repository is kept");
});

test("a review started by hand stops before it fetches a head in another repository", async (t) => {
  const { config, left } = home(t);
  const views: Array<[string, unknown, string]> = [
    ["42", row({ repo: OTHER_REPO }), "head-in-another-repository"],
    ["42", row({ repo: null }), "head-repository-unreadable"],
    ["topic", { number: 43, url: `https://github.com/${OWN}/pull/43`, headRefOid: HEAD, headRefName: "topic", body: "", isCrossRepository: true }, "head-in-another-repository"],
  ];
  for (const [prArg, view] of views) assert.deepEqual(await review(config, view, prArg), { code: 2, reached: [] });
  assert.deepEqual(left().map((line) => line.reason), views.map(([, , reason]) => reason));
  assert.ok(left().every((line) => line.at === "review"));
});

test("a fix and a dependency review stop at a head in another repository", async (t) => {
  const { config, left } = home(t);
  const reads: string[] = [];
  assert.equal(await fixCommand(["42"], { config, self: { owner: "acme", repo: "core" }, contributorAdmission: async () => {},
    fetch: (args) => { reads.push(args[1]!); return row({ repo: OTHER_REPO }); } }), 2);
  assert.deepEqual(reads, [`repos/${OWN}/pulls/42`], "nothing is read past the pull request itself");
  assert.equal(await depReviewCommand("43", ["--repo", OWN], { config, contributorAdmission: async () => assert.fail("admission ran"),
    gh: () => ({ number: 43, url: `https://github.com/${OWN}/pull/43`, headRefOid: HEAD, isCrossRepository: true }),
    prDiff: () => assert.fail("the diff was read") }), 2);
  assert.deepEqual(left().map((line) => line.at), ["fix", "dep-review"]);
});

test("a head in the same repository is recognised after the repository is renamed", () => {
  assert.equal(headRepositoryRefusal(row(), "acme", "old-name"), undefined);
  assert.equal(headRepositoryRefusal(row({ repo: { id: 9, full_name: "ACME/Core" } }), "acme", "core"), undefined);
  assert.equal(headRepositoryRefusal(row({ repo: { id: 9, full_name: "someone/old-name" } }), "acme", "old-name"), "head-in-another-repository");
});

test("the shared commits check and the second review machine leave out heads in another repository", async () => {
  const fetched: string[][] = [];
  await runStepsAsync(sharedCommitsGuardSteps(`https://github.com/${OWN}/pull/41`, {
    rest: async (args: string[]) => args[1]!.includes("/pulls?") ? [row({ number: 41 }), row({ number: 40 }), row({ repo: OTHER_REPO })] : { statuses: [] },
    git: async (args: string[]) => { fetched.push(args); return { status: 1, stdout: "", stderr: "stub" }; }, record: () => {},
  } as never));
  const refs = fetched.find((args) => args[0] === "fetch")!.filter((arg) => arg.startsWith("refs/pull/"));
  assert.deepEqual(refs, ["refs/pull/41/head", "refs/pull/40/head"]);
  const lines = [row({ number: 41 }), row({ repo: OTHER_REPO }), row({ number: 43, repo: { id: null, full_name: null } })];
  const candidates = await listReviewCandidates({ owner: "acme", repo: "core" }, new Set(), async (_file, args) =>
    ({ code: 0, stdout: args.includes("--paginate") ? lines.map((line) => JSON.stringify(line)).join("\n") : "", stderr: "" }));
  assert.deepEqual(candidates.map((candidate) => candidate.number), [41]);
});
