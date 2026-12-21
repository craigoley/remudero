// W1-T17547: the author preflight passes its declared --head-ref to the static step as GITHUB_HEAD_REF, so
// worker-branch-shape (which reads $GITHUB_HEAD_REF before the current branch) checks a detached checkout of a
// run branch against that branch instead of a head ref of "undefined". With no --head-ref, the static step's
// environment is unchanged and an inherited GITHUB_HEAD_REF stands.
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

// @ts-ignore the executable .mjs module has no declaration file.
import * as author from "#scripts/preflight-author.mjs";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Env = Record<string, string | undefined>;
type Child = { file: string; args: string[]; env: Env };

const GiB = 1024 ** 3;
const BRANCH = "run-W1-T1-1797000000000";
const HEAD_SHA = "c".repeat(40);
const BASE_SHA = "d".repeat(40);

/** A tree main() can run over with every child scripted: no real git, no suite run. */
function fixtureRoot(t: TestContext): string {
  const root = ownedFixtureDir(t, "w1-t17547-author").dir;
  mkdirSync(join(root, "test"));
  mkdirSync(join(root, ".github/workflows"), { recursive: true });
  writeFileSync(join(root, ".nvmrc"), `${process.versions.node}\n`);
  writeFileSync(join(root, "test/leaf.test.ts"), "import { test } from 'node:test'; test('leaf', () => {});\n");
  symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"));
  for (const file of ["package-lock.json", ".github/workflows/ci.yml", ".github/workflows/ci-gate.yml"]) {
    copyFileSync(join(REPO_ROOT, file), join(root, file));
  }
  return root;
}

/** Git answers for a DETACHED checkout one commit ahead of its base; every other child passes. */
function scriptedDetachedGit(children: Child[]) {
  return (file: string, args: string[], opts: { env?: Env } = {}) => {
    children.push({ file, args: [...args], env: { ...(opts.env ?? {}) } });
    const out = (stdout = "") => ({ status: 0, signal: null, stdout, stderr: "" });
    if (file !== "git") return out();
    const call = args.join(" ");
    if (call === "rev-parse --is-inside-work-tree") return out("true\n");
    if (call.startsWith("config --local")) return { status: 1, signal: null, stdout: "", stderr: "" };
    if (call === "rev-parse HEAD") return out(`${HEAD_SHA}\n`);
    if (call === "rev-parse origin/main") return out(`${BASE_SHA}\n`);
    if (call === "rev-parse --abbrev-ref HEAD") return out("HEAD\n");
    if (call === "rev-parse --is-shallow-repository") return out("false\n");
    if (call.startsWith("log -1")) return out("fix: a hand fix\n\nRemudero-Task: W1-T1\n");
    if (call.startsWith("diff --name-only")) return out("src/leaf.ts\0");
    return out();
  };
}

/** main() with `argv`; the suite slot is never granted, so the run ends after the static step. */
function staticStepEnv(t: TestContext, argv: string[]): { env: Env | undefined; log: string } {
  const children: Child[] = [];
  const lines: string[] = [];
  const log = t.mock.method(console, "log", (...a: unknown[]) => void lines.push(a.join(" ")));
  const error = t.mock.method(console, "error", (...a: unknown[]) => void lines.push(a.join(" ")));
  try {
    author.main(argv, {
      root: fixtureRoot(t), spawn: scriptedDetachedGit(children),
      select: () => ({ fullRun: false, suites: ["test/leaf.test.ts"], reasons: ["fixture"] }),
      host: () => ({ cores: 8, load1: 0, headroomBytes: 8 * GiB }),
      testSlot: { dir: ownedFixtureDir(t, "w1-t17547-slots").dir, memoryHeadroom: () => 64 * GiB, log: () => {} },
      enqueueTestSlot: () => ({ ticketed: true, position: 1, note: "fixture ticket", setPrice() {}, cancel() {},
        admit: () => ({ refresh() {}, release() {}, outcome: "wait_bound_exceeded", concurrency: 1, executionAllowed: false,
          waitedMs: 0, note: "NOT_RUN: the fixture grants no suite slot" }) }),
      verdictLedger: { ledger: () => ({ reason: "the fixture keeps no ledger" }) },
    });
  } finally {
    log.mock.restore();
    error.mock.restore();
  }
  const step = children.find((c) => c.args.some((a) => a.endsWith("src/run-task.ts")) && c.args.includes("preflight"));
  return { env: step?.env, log: lines.join("\n") };
}

/** Run with `GITHUB_HEAD_REF` set to `inherited` (or unset) in this process, restoring it after. */
function withInherited<T>(inherited: string | undefined, fn: () => T): T {
  const before = process.env.GITHUB_HEAD_REF;
  if (inherited === undefined) delete process.env.GITHUB_HEAD_REF;
  else process.env.GITHUB_HEAD_REF = inherited;
  try {
    return fn();
  } finally {
    if (before === undefined) delete process.env.GITHUB_HEAD_REF;
    else process.env.GITHUB_HEAD_REF = before;
  }
}

for (const argv of [["--head-ref", BRANCH], [`--head-ref=refs/heads/${BRANCH}`]]) {
  test(`W1-T17547 criterion 1: ${argv.join(" ")} on a detached checkout puts GITHUB_HEAD_REF=${BRANCH} in the static step's environment`, (t) => {
    const run = withInherited(undefined, () => staticStepEnv(t, argv));
    assert.ok(run.env, `the static step started: ${run.log}`);
    assert.equal(run.env.GITHUB_HEAD_REF, BRANCH);
  });
}

test("W1-T17547 criterion 1: a declared head ref replaces an inherited GITHUB_HEAD_REF in the static step", (t) => {
  const run = withInherited("some-other-branch", () => staticStepEnv(t, ["--head-ref", BRANCH]));
  assert.ok(run.env, run.log);
  assert.equal(run.env.GITHUB_HEAD_REF, BRANCH);
});

test("W1-T17547 criterion 2: with no --head-ref the static step carries no GITHUB_HEAD_REF of its own", (t) => {
  const run = withInherited(undefined, () => staticStepEnv(t, []));
  assert.ok(run.env, `the static step started: ${run.log}`);
  assert.ok(!("GITHUB_HEAD_REF" in run.env) || run.env.GITHUB_HEAD_REF === undefined, JSON.stringify(run.env.GITHUB_HEAD_REF));
});

test("W1-T17547 criterion 2: with no --head-ref an inherited GITHUB_HEAD_REF reaches the static step unchanged", (t) => {
  const run = withInherited("pull-request-head", () => staticStepEnv(t, []));
  assert.ok(run.env, `the static step started: ${run.log}`);
  assert.equal(run.env.GITHUB_HEAD_REF, "pull-request-head");
});

test("W1-T17547 criterion 2: an undeclared head ref adds no environment entry", () => {
  const declared = (author as Record<string, unknown>).declaredHeadRefEnvironment as
    ((identity: unknown, declared?: string) => Env) | undefined;
  if (declared === undefined) return; // origin/main has no helper: its static step adds no head ref at all
  assert.deepEqual(declared({ headRef: null, state: "unknown-target" }, undefined), {});
  assert.deepEqual(declared(undefined, undefined), {});
  assert.deepEqual(declared({ headRef: BRANCH }, BRANCH), { GITHUB_HEAD_REF: BRANCH });
});
