/**
 * W1-T16562 — a tree whose commits are all on origin, but whose `plan/` record never reached
 * origin/main, is kept. Every case runs the real git ports over a fixture origin, operator clone and
 * worktrees; GitHub's open-PR read is the one port with no local stand-in.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { fixedClock } from "#src/lib/clock.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { reportRetirableWorktrees } from "#src/lib/worktree-retire.js";
import { gitRepo, GIT_REPO_FIXTURE_IDENTITY } from "#test/helpers/git-repo.js";

const DAY = 24 * 60 * 60 * 1000;
const ID = GIT_REPO_FIXTURE_IDENTITY;

function git(dir: string, args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_AUTHOR_NAME: ID.name, GIT_AUTHOR_EMAIL: ID.email, GIT_COMMITTER_NAME: ID.name, GIT_COMMITTER_EMAIL: ID.email },
  }).trim();
}

function commit(dir: string, file: string, body: string): void {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), body);
  git(dir, ["add", "--", file]);
  git(dir, ["commit", "--quiet", "-m", `chore: write ${file}`]);
}

describe("retirement and unlanded plan records", () => {
  const dirs: string[] = [];
  let root: string;
  let checkout: string;
  let cuts = 0;

  before(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t16562-retire-`)));
    const origin = gitRepo({ bare: true, kind: "t16562-origin" }).dir;
    checkout = realpathSync(gitRepo({ cloneFrom: origin, kind: "t16562-operator" }).dir);
    dirs.push(root, origin, checkout);
    commit(checkout, "plan/tasks.d/seed.yaml", "status: queued\n");
    git(checkout, ["push", "--quiet", "origin", "main"]);
  });
  after(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  /** A worktree on its own branch off origin/main, holding `files` as commits that are pushed to that branch. */
  const cut = (files: Record<string, string>): string => {
    const branch = `hand-${++cuts}`;
    const tree = join(root, branch);
    git(checkout, ["worktree", "add", "--quiet", "-b", branch, tree, "origin/main"]);
    for (const [file, body] of Object.entries(files)) commit(tree, file, body);
    git(tree, ["push", "--quiet", "origin", branch]);
    return tree;
  };
  const landOnMain = (file: string, body: string): void => {
    commit(checkout, file, body);
    git(checkout, ["push", "--quiet", "origin", "main"]);
  };
  const classify = async (tree: string) => {
    const summary = await reportRetirableWorktrees({
      operatorCheckout: checkout, clock: fixedClock(Date.now() + 2 * DAY), openPrHeads: async () => new Set<string>(),
      containerHomePrefix: "/no-container-home-in-this-fixture/",
    }, () => {});
    const found = [...summary!.wouldRetire, ...summary!.kept].find((o) => o.path === tree)!;
    return [found.verdict, found.reason, found.detail.unlanded_plan_records ?? found.detail.what];
  };

  it("a tree whose plan record never reached origin/main is kept, not retired as fully-pushed", async () => {
    const added = cut({ "plan/feedback/never-landed.yaml": "id: never-landed\n", "plan/tasks.d/[odd] name.yaml": "id: odd\n" });
    assert.deepEqual(await classify(added), ["kept", "unlanded-plan-record", 2]);
    const edited = cut({ "plan/tasks.d/seed.yaml": "status: queued\nnote: only on this branch\n" });
    assert.deepEqual(await classify(edited), ["kept", "unlanded-plan-record", 1]);
  });

  it("a dirty tree is still kept as dirty", async () => {
    const untracked = cut({});
    writeFileSync(join(untracked, "plan", "tasks.d", "untracked.yaml"), "id: untracked\n");
    const modified = cut({ "plan/feedback/committed.yaml": "id: committed\n" });
    writeFileSync(join(modified, "plan", "tasks.d", "seed.yaml"), "status: edited\n");
    for (const tree of [untracked, modified]) assert.deepEqual((await classify(tree)).slice(0, 2), ["kept", "dirty"]);
  });

  it("a fully pushed tree with no unlanded plan record still retires as fully-pushed", async () => {
    const stale = cut({ "src/only-code.ts": "export {};\n" });
    const landed = cut({ "plan/feedback/landed.yaml": "status: open\n" });
    // origin/main takes the same content as its own commit (a squash), then rewrites it and moves on.
    landOnMain("plan/feedback/landed.yaml", "status: open\n");
    landOnMain("plan/feedback/landed.yaml", "status: answered\n");
    landOnMain("plan/tasks.d/later.yaml", "id: later\n");
    for (const tree of [stale, landed]) assert.deepEqual(await classify(tree), ["would-retire", "fully-pushed", undefined]);
  });

  it("an origin/main that cannot be read keeps the tree rather than answering zero records", async () => {
    const tree = cut({ "plan/feedback/unreadable.yaml": "id: unreadable\n" });
    git(checkout, ["update-ref", "-d", "refs/remotes/origin/main"]);
    try {
      assert.deepEqual(await classify(tree), ["kept", "unreadable", "plan-records"]);
    } finally {
      git(checkout, ["fetch", "--quiet", "origin"]);
    }
  });
});
