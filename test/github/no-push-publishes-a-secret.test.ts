/**
 * W1-T18479: NO PUSH PUBLISHES A SECRET.
 *
 * One scan in the host's own pre-push hook reads every commit a push would publish. These suites drive it with real git: a bare
 * origin, a clone and real pushes. FIXTURES ONLY: every repository and hook below is under the test's own temporary directory.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test, type TestContext } from "node:test";

import { runTaskCommandHelpers, type RunTaskCommandHost } from "#src/cli/commands/run-task-verb.js";
import { keptRunHeadRef, pendingWorkerBoundaryHandoffs, unpushedRunHeadKeptRow } from "#src/lib/daemon.js";
import { pushRefusedForSecret, runPushGate } from "#src/lib/git-push.js";
import { gitClaimRunnerAsync } from "#src/lib/dispatch-claim.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { publishRecoveryRefs, RECOVERY_REF_STEPS } from "#src/lib/recovery-refs.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { HOST_HOOKS_DIR, hostWorktreeGitAsync, scannedPushArgs, secretScanArgs } from "#src/lib/worktree-git.js";
import { worktreeAdd } from "#src/lib/worker.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// Built at run time, so this file holds no line that CI's own leak-grep would refuse.
const SECRETS = ["AKIA" + "A".repeat(16), "-----BEGIN " + "RSA PRIVATE KEY-----", "ghp" + "_" + "A".repeat(36), "xoxb" + "-" + "1".repeat(10),
  "AIza" + "A".repeat(35), "sk_live" + "_" + "A".repeat(24), "npm" + "_" + "A".repeat(36), "sk-ant" + "-" + "A".repeat(12)];
const KEY = SECRETS[0]!;
const REFUSED = /^pre-push: secret-scan REFUSED this push, nothing was pushed/m;

/** A clone of a bare origin that holds one commit, with `commit` for more. */
function world() {
  const origin = gitRepo({ bare: true, kind: "scan-origin" });
  const seed = gitRepo({ kind: "scan-seed" });
  seed.addRemote("origin", origin.dir);
  seed.git("push", "--quiet", "origin", "main");
  const work = gitRepo({ cloneFrom: origin.dir, kind: "scan-work" });
  work.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  work.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  const commit = (message: string, files: Record<string, string | Buffer> = {}): string => {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(work.dir, name), text);
    work.git("add", "-A");
    work.git("commit", "--quiet", "--allow-empty", "-m", message);
    return work.git("rev-parse", "HEAD");
  };
  const run = (args: string[]) => {
    const r = spawnSync("git", ["-C", work.dir, ...args], { encoding: "utf8" });
    return { status: r.status, stderr: r.stderr };
  };
  const push = (...args: string[]) => run(scannedPushArgs(["push", "origin", ...args]));
  const onOrigin = (ref: string) => origin.git("for-each-ref", "--format=%(objectname)", ref);
  return { origin, work, commit, run, push, onOrigin };
}

test("W1-T18479 criterion 1: a push whose new commits hold a secret is refused, and names the kind and the file but never the value", () => {
  for (const secret of SECRETS) {
    const w = world();
    w.commit("feat: a key", { "k.txt": `x ${secret}\n` });
    const inDiff = w.push("HEAD:refs/heads/a");
    assert.notEqual(inDiff.status, 0);
    assert.match(inDiff.stderr, REFUSED);
    assert.match(inDiff.stderr, /^ {2}\S.* in k\.txt$/m);
    assert.ok(!inDiff.stderr.includes(secret), "the value is never repeated");
    w.work.git("reset", "--quiet", "--hard", "HEAD~1");
    w.commit(`feat: words\n\nused ${secret}`);
    const inMessage = w.push("HEAD:refs/heads/a");
    assert.match(inMessage.stderr, /^ {2}\S.* in a commit message$/m);
    assert.ok(!inMessage.stderr.includes(secret));
    assert.equal(w.onOrigin("refs/heads/a"), "", "nothing reached origin");
  }
  const list = readFileSync(join(REPO_ROOT, ".github/scripts/leak-grep.sh"), "utf8");
  assert.equal(list.split("\n").filter((row) => /^ {2}'.*' +#/.test(row)).length, SECRETS.length, "a format added to leak-grep gets a case above");
});

test("W1-T18479 criterion 1: a secret that a later commit removes, or that git shows as binary, still refuses the push", () => {
  const w = world();
  w.commit("feat: a key", { "k.txt": `${KEY}\n` });
  w.commit("fix: no key", { "k.txt": "none\n" });
  assert.match(w.push("HEAD:refs/heads/removed").stderr, REFUSED);
  w.work.git("reset", "--quiet", "--hard", "origin/main");
  w.commit("feat: binary", { "k.bin": Buffer.from(`\0\0${KEY}\n`), ".gitattributes": "*.env -diff\n", "k.env": `${KEY}\n` });
  const binary = w.push("HEAD:refs/heads/binary").stderr;
  assert.match(binary, /in k\.bin$/m);
  assert.match(binary, /in k\.env$/m);
  w.work.git("reset", "--quiet", "--hard", "origin/main");
  const clean = w.commit("feat: ordinary", { "a.txt": "ordinary\n" });
  w.commit("feat: a key", { "k.txt": `${KEY}\n` });
  assert.match(w.push(`${clean}:refs/heads/clean`, "HEAD:refs/heads/dirty").stderr, REFUSED, "one refused ref refuses the whole push");
  assert.equal(w.onOrigin("refs/heads/"), w.onOrigin("refs/heads/main"));
});

test("W1-T18479 criterion 1: an ordinary push, a push of commits origin has, and a deletion all go through", () => {
  const w = world();
  w.commit("feat: ordinary", { "a.txt": "ordinary\n" });
  assert.equal(w.push("HEAD:refs/heads/a").status, 0);
  assert.equal(w.push("HEAD:refs/heads/b").status, 0);
  assert.equal(w.push("--delete", "b").status, 0);
  assert.equal(w.onOrigin("refs/heads/a"), w.work.git("rev-parse", "HEAD"));
  assert.equal(w.onOrigin("refs/heads/b"), "");
});

/** The hook in a copy of its two-file layout, asked with `input` as git's own list. */
function hookCopy(list: string | undefined) {
  const root = makeTempDir("scan-hook");
  cpSync(HOST_HOOKS_DIR, join(root, "hooks", "host"), { recursive: true });
  mkdirSync(join(root, ".github", "scripts"), { recursive: true });
  if (list !== undefined) writeFileSync(join(root, ".github/scripts/leak-grep.sh"), list);
  return (cwd: string, input: string) => spawnSync(join(root, "hooks/host/pre-push"), [], { cwd, input, encoding: "utf8" });
}

test("W1-T18479 criterion 1: a scan that cannot be made whole refuses the push", () => {
  const w = world();
  const head = w.commit("feat: ordinary", { "a.txt": "ordinary\n" });
  const none = "0".repeat(40);
  const line = `refs/heads/a ${head} refs/heads/a ${none}\n`;
  const whole = readFileSync(join(REPO_ROOT, ".github/scripts/leak-grep.sh"), "utf8");
  assert.equal(hookCopy(whole)(w.work.dir, line).status, 0, "the copy itself passes ordinary work");
  for (const list of [undefined, "no list here\n", "PATTERNS=(\n)\n", "PATTERNS=(\n  'a'  # a kind\n", "PATTERNS=(\n  'a'  # a kind\n  \"$other\"\n)\n"]) {
    const r = hookCopy(list)(w.work.dir, line);
    assert.equal(r.status, 1, `list ${JSON.stringify(list)}`);
    assert.match(r.stderr, /pattern list could not be read/);
  }
  const ask = hookCopy(whole);
  for (const bad of [`refs/heads/a HEAD refs/heads/a ${none}\n`, `refs/heads/a ${head} refs/heads/a\n`, `refs/heads/a ${"1".repeat(40)} refs/heads/a ${none}\n`]) {
    const r = ask(w.work.dir, bad);
    assert.equal(r.status, 1, bad);
    assert.match(r.stderr, /could not be read/);
  }
});

test("W1-T18479 criterion 2: the host's own git calls and a restart checkpoint are scanned, and a refused head is kept to resume", async () => {
  const w = world();
  const branch = "run-W1-T1-1";
  w.work.git("checkout", "--quiet", "-b", branch);
  writeFileSync(join(w.work.dir, "k.txt"), `${KEY}\n`);
  // The checkpoint's own push is the subject; only its commit is the host's.
  const host = {
    worktreeHasUncommittedChanges: () => true,
    commitWorkerEdits: () => {
      w.work.git("add", "k.txt");
      w.work.git("commit", "--quiet", "-m", "wip: yield at worker");
      return { committed: true, undeclared: [] };
    },
  } as unknown as RunTaskCommandHost;
  const refused = await withLiveWritesAllowed(() => runTaskCommandHelpers(host).commitAndPushRestartCheckpoint(w.work.dir, { files: ["k.txt"], acceptance: [] }, "W1-T1", "worker"))
    .then(() => undefined, (error: unknown) => error);
  assert.ok(pushRefusedForSecret(refused), String(refused));
  assert.equal(w.onOrigin(`refs/heads/${branch}`), "");
  assert.equal(w.work.git("show", "HEAD:k.txt"), KEY, "the work is committed on this host");
  await assert.rejects(hostWorktreeGitAsync(w.work.dir, ["push", "origin", "HEAD:refs/heads/other"]), (error) => pushRefusedForSecret(error));
  assert.equal(pushRefusedForSecret(new Error("remote: Repository not found.")), false);

  const head = w.work.git("rev-parse", "HEAD");
  const resumed = (built: boolean) => {
    const row = unpushedRunHeadKeptRow("W1-T1", branch, head, "restart_checkpoint", { cause: "secret-refused", built });
    assert.deepEqual([row.failed_cause, row.pushed, row.kept_ref], ["secret-refused", false, keptRunHeadRef(branch)]);
    return pendingWorkerBoundaryHandoffs([JSON.stringify({ step: "implement.checkpoint_kept", ...row })]).get("W1-T1");
  };
  assert.deepEqual(resumed(true), { branch, headSha: head, resumePhase: "preopen" });
  assert.deepEqual(resumed(false), { branch, headSha: head }, "a build that had not reached the gate goes on building");
});

test("W1-T18479 criterion 2: the pre-open gate hands the finding back before any push", async (t: TestContext) => {
  const hooks = makeTempDir("scan-harness-hooks");
  writeFileSync(join(hooks, "pre-push"), "#!/bin/sh\ncat >/dev/null\n");
  chmodSync(join(hooks, "pre-push"), 0o755);
  const saved = process.env.RMD_HARNESS_HOOKS_DIR;
  process.env.RMD_HARNESS_HOOKS_DIR = hooks;
  t.after(() => { if (saved === undefined) delete process.env.RMD_HARNESS_HOOKS_DIR; else process.env.RMD_HARNESS_HOOKS_DIR = saved; });
  const w = world();
  const wt = join(makeTempDir("scan-wt"), "wt");
  worktreeAdd(w.work.dir, wt, "run-W1-T1-1", "origin/main");
  const verdicts = { dir: makeTempDir("scan-verdicts"), log: () => {}, recipe: () => "commit:r", audit: () => false,
    clock: { now: () => 1, date: () => new Date(1), iso: () => new Date(1).toISOString() } };
  const commit = (text: string) => {
    writeFileSync(join(wt, "k.txt"), text);
    for (const args of [["add", "k.txt"], ["commit", "-q", "-m", "feat: k"]]) {
      const r = spawnSync("git", ["-C", wt, "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
    }
  };
  commit("ordinary\n");
  assert.equal((await runPushGate(wt, { verdicts })).kind, "pass");
  commit(`${KEY}\n`);
  const gate = await runPushGate(wt, { verdicts });
  assert.equal(gate.kind, "refused");
  assert.match(gate.kind === "refused" ? gate.detail : "", /in k\.txt[\s\S]*Rewrite the commits/);
  assert.ok(!JSON.stringify(gate).includes(KEY));
});

test("W1-T18479 criterion 3: one recovery ref with a secret stays on the host, and the others are published", async () => {
  const w = world();
  const refs = ["a", "b", "c"].map((name) => `refs/rmd-recovery/${name}`);
  for (const ref of refs) {
    w.work.git("reset", "--quiet", "--hard", "origin/main");
    w.work.git("update-ref", ref, w.commit(`feat: ${ref}`, { "k.txt": ref.endsWith("b") ? `${KEY}\n` : `${ref}\n` }));
  }
  const rows: Array<Record<string, unknown>> = [];
  const result = await withLiveWritesAllowed(() => publishRecoveryRefs(gitClaimRunnerAsync(w.work.dir), (step, extra) => void rows.push({ step, ...extra })));
  assert.deepEqual([result.published, result.refused, result.failed], [[refs[0], refs[2]], [refs[1]], []]);
  assert.equal(w.onOrigin(refs[1]!), "");
  assert.ok(w.work.git("rev-parse", "--verify", refs[1]!), "the work stays on the host");
  const row = rows.find((r) => r.step === RECOVERY_REF_STEPS.publishFailed)!;
  assert.equal(row.ref, refs[1]);
  assert.match(String(row.reason), REFUSED);
  assert.ok(!JSON.stringify(rows).includes(KEY));
});

test("W1-T18479 criterion 3: a push that keeps its checkout's hooks is scanned by a dry run, which publishes nothing", () => {
  const w = world();
  assert.equal(secretScanArgs(["fetch", "origin"]), undefined);
  w.commit("feat: ordinary", { "a.txt": "ordinary\n" });
  const scan = secretScanArgs(["push", "origin", "HEAD:refs/heads/a"])!;
  assert.equal(w.run(scan).status, 0);
  assert.equal(w.onOrigin("refs/heads/a"), "");
  w.commit("feat: a key", { "k.txt": `${KEY}\n` });
  assert.match(w.run(scan).stderr, REFUSED);
});

/** Each source file that builds a push, and how its content is scanned. A push with no new content names why. */
const PUSHES: Record<string, string> = {
  "src/cli/commands/run-task-verb.ts": "host leaf",
  "src/run-task.ts": "host leaf, scannedPushArgs, secretScanArgs; the claim sweep only deletes",
  "src/lib/git-push.ts": "host leaf; gitPushEmptyCommit adds no file and a fixed message",
  "src/lib/sweep.ts": "host leaf",
  "src/lib/hand-worktree.ts": "host leaf",
  "src/lib/recovery-refs.ts": "scannedPushArgs; the retire push only deletes",
  "src/lib/plan-task-move.ts": "scannedPushArgs",
  "src/lib/onboard/synthesize.ts": "scannedPushArgs",
  "src/lib/feedback-landing.ts": "secretScanArgs in both runners",
  "src/lib/handed-start.ts": "no content: deletes a start branch",
  "src/lib/branch-reaper.ts": "no content: archives and deletes commits origin already has",
  "src/lib/task-id-release.ts": "no content: deletes a reservation",
  "src/lib/task-id-reservation.ts": "no content: an empty-tree reservation",
  "src/lib/dispatch-claim.ts": "no content: an empty-tree claim",
  "src/lib/auto-triage.ts": "no content: an empty-tree claim",
  "src/lib/fleet-control.ts": "no content: an empty-tree pause marker",
};

test("W1-T18479 criterion 4: every source file that builds a push says how that push is scanned", () => {
  const files = readdirSync(join(REPO_ROOT, "src"), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts")).map((entry) => join(entry.parentPath, entry.name));
  const found = files.filter((file) => /[[(]"push", |"-C", \w+, "push"/.test(readFileSync(file, "utf8")))
    .map((file) => relative(REPO_ROOT, file)).sort();
  assert.ok(found.length > 10, "the search reads the source");
  assert.deepEqual(found, Object.keys(PUSHES).sort(), "a new push goes through hostWorktreeGit, scannedPushArgs or secretScanArgs, and is listed here");
  for (const [file, how] of Object.entries(PUSHES)) {
    const text = readFileSync(join(REPO_ROOT, file), "utf8");
    for (const [word, code] of [["host leaf", /hostWorktreeGit(Async)?\b/], ["scannedPushArgs", /scannedPushArgs\(\[/], ["secretScanArgs", /secretScanArgs\(args\)/]] as const) {
      if (how.includes(word)) assert.match(text, code, `${file} is listed as ${word}`);
    }
  }
});
