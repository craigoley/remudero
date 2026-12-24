import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parse } from "yaml";
import type { Config } from "#src/lib/config.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import type { GhApiFetcher } from "#src/lib/open-prs-rest.js";
import { requestScopeAmendment, SCOPE_AMENDMENT_RETRYABLE_REFUSALS, type ScopeAmendmentOutcome, type ScopeAmendmentRequest } from "#src/lib/proof-amendment.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { buildProofAmendmentGitOps, buildProofAmendmentWritePorts, fixCommandHost } from "#test/helpers/run-task-test.js";

const taskId = "W1-T990412";
const shardPath = `plan/tasks.d/${taskId}-fixture.yaml`;
const shard = `- id: ${taskId}
  title: A fix needs one more file
  repo: remudero
  type: implement
  verify: auto
  origin: fix-lane fixture
  risk: high
  files:
    - src/existing.ts
  acceptance:
    - claim: the file is changed
      proof: 'unit test: the file is changed'
`;
const amendedFiles = ["src/existing.ts", "src/new.ts"];

type Io = NonNullable<Parameters<typeof buildProofAmendmentWritePorts>[1]>;
type Pull = { number: number; branch: string; open: boolean; title: string; body: string };

/** A private bare origin, the clone the writer works from, and a pull-request API that keeps `refs/pull/<n>/head` as GitHub does. */
function world(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}scope-branch-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { origin, clone } = originWithClone(join(root, "clone"), { scope: t, seed: { [shardPath]: shard, "plan/tasks.yaml": "[]\n" } });
  clone.git("config", "user.email", "fixture@remudero.invalid");
  clone.git("config", "user.name", "remudero test fixture");
  const pulls: Pull[] = [];
  const api = { createFails: false, createLosesReply: false, listLags: false, posts: 0 };
  const ghJsonFn = ((args: string[]) => {
    const field = (name: string) => args.find((arg) => arg.startsWith(`${name}=`))!.slice(name.length + 1);
    if (!args.includes("POST")) {
      const branch = /head=acme:([^&]+)&state=open/.exec(args[1]!)![1]!;
      return api.listLags ? [] : pulls.filter((pull) => pull.open && pull.branch === branch).map(row);
    }
    api.posts++;
    if (api.createFails) throw new Error("HTTP 502 from the pulls API");
    const pull = { number: 70 + pulls.length, branch: field("head"), open: true, title: field("title"), body: field("body") };
    origin.git("update-ref", `refs/pull/${pull.number}/head`, `refs/heads/${pull.branch}`);
    pulls.push(pull);
    if (api.createLosesReply) throw new Error("socket hang up");
    return row(pull);
  }) as unknown as GhApiFetcher;
  const row = ({ number }: Pull) => ({ number, html_url: `https://github.com/acme/remudero/pull/${number}` });
  const rows: Record<string, unknown>[] = [];
  const params = {
    taskId, worktreePath: clone.dir, config: { root } as Config, owner: "acme", repo: "remudero", prNumber: 42,
    ledgerLinesNow: rows, log: (step: string, extra?: Record<string, unknown>) => { rows.push({ step, ...extra }); },
    gitOps: buildProofAmendmentGitOps(), amendmentKind: "scope_amendment" as const,
  };
  const request: ScopeAmendmentRequest = { taskId, prNumber: 42, prUrl: "https://github.com/acme/remudero/pull/42",
    headSha: clone.git("rev-parse", "HEAD"), trailerTaskId: taskId, paths: ["src/new.ts"], changedPaths: ["src/new.ts"] };
  const recorded = () => rows.filter((entry) => entry.step === "fix.scope_amendment").map((entry) => entry.amendment_number);
  /** Another checkout's commit on `branch`, made in the clone and pushed. */
  const commitTo = (branch: string, files: Record<string, string>, merge?: string) => {
    clone.git("fetch", "--quiet", "origin");
    clone.git("checkout", "--quiet", "--detach", `origin/${branch}`);
    if (merge) clone.git("merge", "--quiet", "--no-edit", merge);
    for (const [path, text] of Object.entries(files)) writeFileSync(join(clone.dir, path), text);
    if (Object.keys(files).length > 0) {
      clone.git("add", "-A");
      clone.git("commit", "--quiet", "-m", `test: edit ${branch}`);
    }
    clone.git("push", "--quiet", "origin", `HEAD:refs/heads/${branch}`);
    clone.git("checkout", "--quiet", "main");
  };
  const tip = (branch: string) => origin.git("for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`);
  /** Criterion 1 keeps the real worktree ports; the other tests cut a plain worktree, with no dependency linking. */
  const plainTrees: Io = {
    worktreeAddFn: (_repo, path, name) => {
      clone.git("fetch", "--quiet", "origin");
      clone.addWorktree(path, name, "origin/main");
    },
    worktreeRemoveFn: (_repo, path) => { clone.git("worktree", "remove", "--force", path); },
  };
  return { origin, clone, api, pulls, plainTrees, params, request, recorded, commitTo, tip, ghJsonFn };
}
type World = ReturnType<typeof world>;

/** The two production callers, each on the real worktree, commit, push and pull-request ports; only the GitHub API is a stand-in. */
const callers = {
  "fix lane": {
    branch: `scope-amendment/${taskId}-42`,
    ask: async (w: World, io: Io = {}, request = w.request): Promise<ScopeAmendmentOutcome> =>
      await withLiveWritesAllowed(async () => await fixCommandHost().requestFixScopeAmendment(request, w.params, { ghJsonFn: w.ghJsonFn, ...w.plainTrees, ...io })),
  },
  build: {
    branch: `scope-amendment/${taskId}-build-`,
    ask: async (w: World, io: Io = {}): Promise<ScopeAmendmentOutcome> => withLiveWritesAllowed(() => requestScopeAmendment(
      { taskId, kind: "build", prNumber: 0, prUrl: "", headSha: w.request.headSha, headRef: `run-${taskId}-1700000000000`,
        paths: ["src/new.ts"], changedPaths: ["src/new.ts"] },
      buildProofAmendmentWritePorts({ ...w.params, prNumber: 0 }, { ghJsonFn: w.ghJsonFn, ...w.plainTrees, ...io }))),
  },
};
const { ask, branch } = callers["fix lane"];
const noPush: Io = { gitPushFn: () => assert.fail("the branch is already pushed") };

/** A pass whose push landed and whose pull request was never opened. */
async function stranded(t: TestContext, caller = callers["fix lane"]) {
  const w = world(t);
  w.api.createFails = true;
  // Both callers read a throw as this refusal.
  const first = await caller.ask(w).catch((error: unknown) => ({ kind: "refused" as const, reason: "scope-amendment-error", detail: String(error) }));
  w.api.createFails = false;
  const pushed = w.origin.git("for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads/scope-amendment/");
  assert.ok(pushed.startsWith(caller.branch), pushed);
  return { w, first, pushed, at: w.tip(pushed) };
}

for (const [name, caller] of Object.entries(callers)) {
  test(`W1-T14012 criterion 1: the ${name} opens the pull request from its pushed branch with no second push`, async (t) => {
    const { w, pushed, at } = await stranded(t, caller);
    const second = await caller.ask(w, { ...noPush, worktreeAddFn: undefined, worktreeRemoveFn: undefined });
    assert.deepEqual(second, { kind: "created", amendmentUrl: "https://github.com/acme/remudero/pull/70", amendmentNumber: 70 });
    assert.equal(w.tip(pushed), at);
    assert.deepEqual(w.pulls.map((pull) => pull.branch), [pushed]);
    assert.match(w.pulls[0]!.title, /^fix\(plan\): extend w1-t990412's files for /);
    assert.match(w.pulls[0]!.body, /files includes src\/new\.ts/);
    assert.deepEqual(w.recorded(), [70]);
    assert.deepEqual(parse(w.origin.git("show", `${at}:${shardPath}`))[0].files, amendedFiles);
  });

  test(`W1-T14012 criterion 2: the ${name} reads a failed createPr after its push as refused, naming the branch`, async (t) => {
    const { w, first, pushed } = await stranded(t, caller);
    assert.equal(first.kind, "refused", JSON.stringify(first));
    assert.equal(first.reason, "scope-pr-create-failed");
    assert.ok(first.detail.includes(pushed) && first.detail.includes("HTTP 502"), first.detail);
    assert.ok(SCOPE_AMENDMENT_RETRYABLE_REFUSALS.has(first.reason), "the fix lane asks once more in the same round");
    assert.deepEqual(w.recorded(), []);
  });
}

test("W1-T14012 criterion 3: a branch whose pull request is open is resumed before any worktree is cut", async (t) => {
  const w = world(t);
  assert.equal((await ask(w)).kind, "created");
  w.params.ledgerLinesNow.length = 0; // the ledger lost the identity, so only the open pull request can answer
  const resumed = await ask(w, { ...noPush, worktreeAddFn: () => assert.fail("an open pull request needs no worktree") });
  assert.deepEqual(resumed, { kind: "resumed", amendmentUrl: "https://github.com/acme/remudero/pull/70", amendmentNumber: 70 });
  assert.equal(w.pulls.length, 1);
});

test("a create that failed only on the client side opens no second pull request", async (t) => {
  const w = world(t);
  w.api.createLosesReply = true;
  const first = await ask(w);
  assert.equal(first.kind === "refused" && first.reason, "scope-pr-create-failed");
  w.api.listLags = true; // GitHub does not list the new pull request yet, but its head ref exists
  const second = await ask(w, noPush);
  assert.equal(second.kind === "refused" && second.reason, "scope-branch-had-pr", JSON.stringify(second));
  w.api.listLags = false;
  assert.equal((await ask(w, noPush)).kind, "resumed");
  assert.deepEqual([w.api.posts, w.pulls.length], [1, 1]);
});

test("a branch whose pull request was closed on purpose is not opened again, even after a later commit on it", async (t) => {
  const w = world(t);
  w.api.createLosesReply = true;
  await ask(w);
  w.api.createLosesReply = false;
  w.pulls[0]!.open = false;
  for (const later of [false, true]) {
    if (later) {
      w.commitTo("main", { "README.md": "main moved\n" });
      w.commitTo(branch, {}, "origin/main");
    }
    const refused = await ask(w, noPush);
    assert.equal(refused.kind === "refused" && refused.reason, "scope-branch-had-pr", JSON.stringify(refused));
    assert.match(refused.kind === "refused" ? refused.detail : "", /pull request #70.*reopen it, or delete the branch/);
  }
  assert.equal(w.api.posts, 1);
  // The refusal ends either way a person settles it.
  w.pulls[0]!.open = true;
  assert.equal((await ask(w, noPush)).kind, "resumed");
  w.params.ledgerLinesNow.length = 0;
  w.pulls[0]!.open = false;
  w.origin.git("update-ref", "-d", `refs/heads/${branch}`);
  assert.equal((await ask(w)).kind, "created");
});

test("a pushed branch that main has moved past, or that has main merged in, still gets its pull request", async (t) => {
  for (const merged of [false, true]) {
    const { w } = await stranded(t);
    w.commitTo("main", { "README.md": "main moved\n" });
    if (merged) w.commitTo(branch, {}, "origin/main");
    const at = w.tip(branch);
    assert.equal((await ask(w, noPush)).kind, "created");
    assert.equal(w.tip(branch), at);
  }
});

test("a pushed branch that would not leave this amendment on main is refused and left as it is", async (t) => {
  const cases: [string, (w: World) => void][] = [
    ["an extra path", (w) => w.commitTo(branch, { "extra.txt": "another writer\n" })],
    ["another edit to the record", (w) => w.commitTo(branch, { [shardPath]: shard.replace("- src/existing.ts", "- src/existing.ts\n    - src/other.ts") })],
    ["a conflict with main", (w) => w.commitTo("main", { [shardPath]: shard.replace("- src/existing.ts", "- src/existing.ts\n    - src/granted.ts") })],
  ];
  for (const [name, edit] of cases) {
    const { w } = await stranded(t);
    edit(w);
    const at = w.tip(branch), posts = w.api.posts;
    await assert.rejects(ask(w, noPush), /scope-amendment\/W1-T990412-42 .*does not carry this amendment.*open its pull request by hand or delete the branch/, name);
    assert.deepEqual([w.tip(branch), w.api.posts], [at, posts], name);
  }
});

test("a leftover branch that the new commit fast-forwards is pushed as before", async (t) => {
  const w = world(t);
  w.origin.git("update-ref", `refs/heads/${branch}`, "refs/heads/main");
  assert.equal((await ask(w)).kind, "created");
  assert.deepEqual(parse(w.origin.git("show", `${w.tip(branch)}:${shardPath}`))[0].files, amendedFiles);
});

test("an unreadable origin leaves the answer to the push", async (t) => {
  const w = world(t);
  const pushes: string[] = [];
  const outcome = await ask(w, {
    worktreeAddFn: (repo, path, name) => {
      w.plainTrees.worktreeAddFn!(repo, path, name);
      w.clone.git("remote", "set-url", "origin", join(w.clone.dir, "no-such-origin"));
    },
    gitPushFn: (path, name) => {
      assert.ok(existsSync(path));
      pushes.push(name);
      w.origin.git("fetch", "--quiet", path, `HEAD:refs/heads/${name}`);
    },
  });
  assert.equal(outcome.kind, "created");
  assert.deepEqual(pushes, [branch]);
});

for (const [name, caller] of Object.entries(callers)) {
  test(`the ${name}'s failed push after an unread branch names both causes`, async (t) => {
    const w = world(t);
    const failed = await caller.ask(w, {
      worktreeAddFn: (repo, path, branchName) => {
        w.plainTrees.worktreeAddFn!(repo, path, branchName);
        w.clone.git("remote", "set-url", "origin", join(w.clone.dir, "no-such-origin"));
      },
      gitPushFn: () => { throw new Error("push refused: the branch exists"); },
    }).then((outcome) => JSON.stringify(outcome), String);
    assert.match(failed, /push refused: the branch exists.*could not be read before the push: .*no-such-origin/s);
    assert.equal(w.api.posts, 0);
  });
}
