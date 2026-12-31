import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const ID = "W1-T900099";
const BRANCH = `run-${ID}-1790000000000`;
const TARGET = "test/review/pushed-only.test.ts";
const NAMED = "pushed-only title resolves at the pushed tree";
const criteria = [
  { claim: "the pushed test exists", proof: `unit test: ${TARGET}`, kind: "guard" },
  { claim: "the pushed marker exists", proof: "grep: pushed-marker in src/target.ts" },
];

/** W1-T11763: a gate root without this lint holds a plan change, and these commits change plan/. Its own suite tests it. */
const PASSING_PLAN_LINT = "export const prePushPlanLint = async () => 0;\n";

function fixture(t: TestContext, markerOnMain = false) {
  const repo = gitRepo({ scope: t, kind: "pushed-proof" });
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  };
  const plan = (acceptance: object[]) => JSON.stringify([{ id: ID, title: "fixture", repo: "remudero",
    type: "implement", verify: "auto", files: [TARGET], acceptance }]);
  put("plan/tasks.yaml", plan(criteria));
  repo.git("add", "-A");
  repo.git("commit", "-qm", "test: seed criteria");
  repo.git("checkout", "-qb", BRANCH);
  put("plan/tasks.yaml", plan([...criteria, { claim: "the pushed title exists", proof: `unit test: ${NAMED}`, kind: "guard" }]));
  put(TARGET, `import { test } from "node:test";\ntest("${NAMED}", () => {});\n`);
  put("src/target.ts", "pushed-marker\n");
  repo.git("add", "-A");
  repo.git("commit", "-qm", `test: pushed evidence\n\nRemudero-Task: ${ID}`);
  const sha = repo.git("rev-parse", "HEAD");
  repo.git("checkout", "-q", "main");
  // Main advances after the pushed branch forks; its merge base with itself differs from the pushed commit's.
  put("src/main-only.ts", "main-only marker\n");
  if (markerOnMain) put("src/target.ts", "pushed-marker\n");
  repo.git("add", "-A");
  repo.git("commit", "-qm", "test: advance main");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  return {
    repo, sha, put,
    run: (...args: string[]) => spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"),
      join(REPO_ROOT, "scripts/proof-resolve-precheck.mjs"), "--base", "origin/main", ...args], {
      cwd: repo.dir, encoding: "utf8", timeout: 60_000,
      env: { ...process.env, NODE_V8_COVERAGE: "" },
    }),
  };
}

test("a pushed commit is judged at its own sha from a checkout on main", t => {
  const f = fixture(t);
  const before = f.repo.git("rev-parse", "HEAD");
  assert.equal(f.repo.git("branch", "--show-current"), "main");
  assert.equal(existsSync(join(f.repo.dir, TARGET)), false);
  assert.equal(existsSync(join(f.repo.dir, "src/target.ts")), false);
  // Judging the pushed tree must preserve unrelated checkout edits.
  f.put("src/main-only.ts", "checkout-only marker\n");
  f.put("src/target.ts", "checkout-only marker\n");
  const pushed = f.run("--head-sha", f.sha);
  assert.equal(pushed.status, 0, pushed.stderr);
  assert.equal(pushed.stdout, `proof-resolve-precheck: OK -- 3 ${ID} criteria, none the reviewer is certain to refuse\n`);
  assert.equal(pushed.stderr, "", "the grep is absent at the pushed commit's merge base, so it is not stale");
  const explicitRef = f.run("--head-ref", BRANCH, "--head-sha", f.sha);
  assert.equal(explicitRef.status, 0, explicitRef.stderr);
  assert.equal(explicitRef.stdout, pushed.stdout);
  const checkout = f.run("--head-ref", BRANCH);
  assert.equal(checkout.status, 1, checkout.stderr);
  assert.match(checkout.stderr, /the test file test\/review\/pushed-only\.test\.ts does not exist/);
  assert.match(checkout.stderr, /grep finds no match/);
  assert.equal(f.repo.git("rev-parse", "HEAD"), before);
  assert.match(f.repo.git("diff", "--", "src/main-only.ts"), /^\+checkout-only marker$/m);
  assert.equal(existsSync(join(f.repo.dir, TARGET)), false);
  assert.equal(f.repo.git("status", "--porcelain", "--", "src/target.ts"), "?? src/target.ts");
  assert.equal(f.repo.git("worktree", "list", "--porcelain").match(/^worktree /gm)?.length, 1);

  const unreadable = f.run("--head-ref", BRANCH, "--head-sha", "f".repeat(40));
  assert.equal(unreadable.status, 2);
  assert.match(unreadable.stderr, /could not read this head .*NOT reporting clean/s);

  f.repo.git("checkout", "-qb", "run-W1-T900098-1790000000000");
  const otherCheckout = f.run("--head-sha", f.sha);
  assert.equal(otherCheckout.status, 0, otherCheckout.stderr);
  assert.equal(otherCheckout.stdout, pushed.stdout, "an unrelated checkout branch cannot select the pushed task");

  const advanced = fixture(t, true);
  const diverged = advanced.run("--head-ref", BRANCH, "--head-sha", advanced.sha);
  assert.equal(diverged.status, 0, diverged.stderr);
  assert.equal(diverged.stdout, pushed.stdout);
  assert.equal(diverged.stderr, "", "a grep on newer main is not a hit at the pushed commit's merge base");
});

test("the hook hands the precheck the sha it is pushing", t => {
  const f = fixture(t);
  const gate = ownedFixtureDir(t, "pushed-proof-hook").dir;
  for (const path of ["hooks", "scripts", "src/lib", "node_modules/tsx/dist"]) mkdirSync(join(gate, path), { recursive: true });
  writeFileSync(join(gate, "src/lib/git-push.ts"), PASSING_PLAN_LINT);
  copyFileSync(join(REPO_ROOT, "hooks/pre-push"), join(gate, "hooks/pre-push"));
  writeFileSync(join(gate, "node_modules/tsx/dist/loader.mjs"), "");
  writeFileSync(join(gate, "scripts/proof-resolve-precheck.mjs"), 'console.log(JSON.stringify(process.argv.slice(2)));\n');
  const bodyArgs = join(gate, "body-args.json");
  writeFileSync(join(gate, "scripts/open-pr-body-proof-precheck.mjs"),
    'import { writeFileSync } from "node:fs"; writeFileSync(process.env.BODY_ARGS, JSON.stringify(process.argv.slice(2)));\n');
  const invoke = (input: string) => {
    const run = spawnSync("sh", [join(gate, "hooks/pre-push"), "origin", "https://github.invalid/fixture/repo.git"], {
      cwd: f.repo.dir, encoding: "utf8", input, timeout: 60_000,
      env: { ...process.env, RMD_PREPUSH_GATES: "1", NODE_V8_COVERAGE: "", BODY_ARGS: bodyArgs },
    });
    assert.equal(run.status, 0, run.stderr);
    return JSON.parse(run.stdout.trim());
  };
  assert.deepEqual(invoke(`${f.sha} ${f.sha} refs/heads/${BRANCH} ${"0".repeat(40)}\n`),
    ["--base", "origin/main", "--head-ref", BRANCH, "--head-sha", f.sha]);
  assert.deepEqual(invoke(""), ["--base", "origin/main", "--head-ref", "main"], "the literal HEAD fallback adds no flag");
  const old = f.repo.git("rev-parse", "HEAD");
  invoke(`${f.sha} ${f.sha} refs/heads/${BRANCH} ${old}\n`);
  assert.deepEqual(JSON.parse(readFileSync(bodyArgs, "utf8")), ["--head-ref", BRANCH, "--old-sha", old,
    "--new-sha", f.sha, "--remote-url", "https://github.invalid/fixture/repo.git"]);
});

// A regular file where `.git/worktrees` belongs makes every `git worktree add` fail for any user, root included: the
// same outcome a sandboxed worker's read-only `.git/worktrees` gives, without depending on directory modes.
test("W1-T16099 criterion 3: the hook hands the precheck the sha it is pushing where .git/worktrees is read-only", t => {
  const f = fixture(t);
  const worktrees = join(f.repo.dir, ".git/worktrees");
  writeFileSync(worktrees, "");
  // The probe path sits INSIDE the fixture dir (W1-T5625): removing the fixture takes anything the probe could leave.
  const add = spawnSync("git", ["worktree", "add", "--detach", join(f.repo.dir, "ro-probe"), f.sha], {
    cwd: f.repo.dir, encoding: "utf8",
  });
  assert.notEqual(add.status, 0, "the setup is genuine: git worktree add really fails here");

  const pushed = f.run("--head-ref", BRANCH, "--head-sha", f.sha);
  assert.equal(pushed.status, 0, pushed.stderr);
  assert.equal(pushed.stdout, `proof-resolve-precheck: OK -- 3 ${ID} criteria, none the reviewer is certain to refuse\n`);
  assert.equal(pushed.stderr, "");
  assert.equal(readFileSync(worktrees, "utf8"), "", "judging the pushed commit wrote nothing into the shared .git");

  // A title miss at the pushed commit still blocks (exit 1, not the non-blocking exit 2).
  f.repo.git("checkout", "-q", BRANCH);
  f.repo.git("rm", "-q", TARGET);
  f.repo.git("commit", "-qm", `test: drop the pushed test\n\nRemudero-Task: ${ID}`);
  const missing = f.repo.git("rev-parse", "HEAD");
  f.repo.git("checkout", "-q", "main");
  const refused = f.run("--head-ref", BRANCH, "--head-sha", missing);
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /the test file test\/review\/pushed-only\.test\.ts does not exist/);
  assert.equal(readFileSync(worktrees, "utf8"), "");
});

test("W1-T16099 criterion 3: a plain push of the checked-out commit gets no --head-sha", t => {
  const f = fixture(t);
  const gate = ownedFixtureDir(t, "pushed-proof-plain-hook").dir;
  for (const path of ["hooks", "scripts", "src/lib", "node_modules/tsx/dist"]) mkdirSync(join(gate, path), { recursive: true });
  writeFileSync(join(gate, "src/lib/git-push.ts"), PASSING_PLAN_LINT);
  copyFileSync(join(REPO_ROOT, "hooks/pre-push"), join(gate, "hooks/pre-push"));
  writeFileSync(join(gate, "node_modules/tsx/dist/loader.mjs"), "");
  writeFileSync(join(gate, "scripts/proof-resolve-precheck.mjs"), 'console.log(JSON.stringify(process.argv.slice(2)));\n');
  const invoke = (sha: string, ref: string) => {
    const run = spawnSync("sh", [join(gate, "hooks/pre-push"), "origin", "https://github.invalid/fixture/repo.git"], {
      cwd: f.repo.dir, encoding: "utf8", input: `${sha} ${sha} refs/heads/${ref} ${"0".repeat(40)}\n`, timeout: 60_000,
      env: { ...process.env, RMD_PREPUSH_GATES: "1", NODE_V8_COVERAGE: "" },
    });
    assert.equal(run.status, 0, run.stderr);
    return JSON.parse(run.stdout.trim());
  };
  const checkedOut = f.repo.git("rev-parse", "HEAD");
  assert.deepEqual(invoke(checkedOut, "main"), ["--base", "origin/main", "--head-ref", "main"]);
  assert.deepEqual(invoke(f.sha, BRANCH), ["--base", "origin/main", "--head-ref", BRANCH, "--head-sha", f.sha]);
});

test("W1-T16099 criterion 3: no head-sha preserves the HEAD verdict lines", t => {
  const f = fixture(t);
  f.put("src/main-only.ts", "checkout-only marker\n");
  f.put("src/target.ts", "checkout-only marker\n");
  const head = f.run("--head-ref", BRANCH);
  assert.equal(head.status, 1, head.stderr);
  assert.equal(head.stdout, "");
  assert.equal(head.stderr, [
    `proof-resolve-precheck: remudero-review WILL REFUSE 2 of ${ID}'s proofs on this head:`,
    `  - unit test: ${TARGET}`,
    `      why: the test file ${TARGET} does not exist, and no test under test/ carries its basename`,
    "      claim: the pushed test exists",
    "  - grep: pushed-marker in src/target.ts",
    "      why: grep finds no match: the reviewer runs grep -arn -- 'pushed-marker' src/target.ts",
    "      claim: the pushed marker exists",
    '  TO FIX: a `unit test:` proof is matched as a LITERAL substring of a test NAME (test("...") / it("...")),',
    "  never of a comment or a file name. Rename or add the test so its title contains the proof text exactly.",
    '  A `grep: test("<title>"` proof ends at the closing quote: the test\'s title must end exactly there, or the',
    "  operator must re-anchor the proof (a builder may not edit a criterion). Report the pattern defect, do not push.",
    "  Doing it now costs one edit; after the push it costs a CI cycle, a review and a fix round.", "",
  ].join("\n"));
  f.put("src/main-only.ts", "main-only marker\n");
  rmSync(join(f.repo.dir, "src/target.ts"));
  f.repo.git("checkout", "-q", BRANCH);
  const plain = f.run();
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(plain.stdout, `proof-resolve-precheck: OK -- 3 ${ID} criteria, none the reviewer is certain to refuse\n`);
  assert.equal(plain.stderr, "");
  f.repo.git("update-ref", "-d", "refs/remotes/origin/main");
  const missingBase = f.run();
  assert.equal(missingBase.status, 2);
  assert.match(missingBase.stderr, /git diff origin\/main\.\.\.HEAD failed/);
});
