// W1-T18428: GitHub's proof check runs each proof in its own checkout and in the review's proof sandbox, and a review reuses
// only results that say so. FIXTURES ONLY: every checkout below is a temporary repository this suite creates.
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
// Namespace imports: a name the merge base lacks then fails its own test there, not the whole file.
import * as command from "#src/cli/commands/review.js";
import * as checkProof from "#src/lib/check-proof.js";
import * as review from "#src/lib/review.js";
import { makeTempDir } from "#src/lib/tmp.js";
// @ts-ignore the executable .mjs module has no declaration file.
import * as gate from "#scripts/proof-discrimination-gate.mjs";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const PROOF = "grep: marker in src/x.ts";
const PASSED = "hits:       1\nverdict:    pass\nbase hits:  0\nbase:       fail\n";
const body = (proofs: string[]) => `## Acceptance\n${proofs.map((proof) => `- claim: it ships\n  proof: ${proof}\n`).join("")}`;

function checkout(t: TestContext, extra: Record<string, string> = {}) {
  const repo = gitRepo({ scope: t, kind: "t18428-head" });
  const files: Record<string, string> = {
    "scripts/proof-discrimination-gate.mjs": "import { run } from \"../src/lib/exec.ts\";\nexport const gate = run;\n",
    "src/lib/exec.ts": "export const run = 1;\n",
    "src/check-proof-main.ts": "export const main = 1;\n",
    "src/x.ts": "export const x = \"marker\";\n",
    "package.json": "{\"name\":\"head\"}\n",
    ".gitignore": "/node_modules\n",
    [gate.PROOF_DISCRIMINATION_WORKFLOW]: "name: Proof discrimination\n",
    ...extra,
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), content);
  }
  repo.git("add", "-f", ".");
  repo.git("commit", "-qm", "fixture head");
  mkdirSync(join(repo.dir, "node_modules"), { recursive: true });
  return { repo, headSha: repo.git("rev-parse", "HEAD").trim() };
}

type Run = { proof: string; root: string; env: Record<string, string> };
/** The command-line entry over a fixture head, with the sandbox probe and each proof's run answered here. */
async function runCheck(t: TestContext, proofs: string[], status: unknown, addTree?: () => { status: number; stderr: string }) {
  const { repo, headSha } = checkout(t);
  const runs: Run[] = [];
  const out: string[] = [];
  const git = (args: string[], root: string) => {
    if (addTree !== undefined && args[0] === "worktree" && args[1] === "add") return addTree();
    return { status: 0, stdout: repo.git(...(args as [string])), stderr: "", root };
  };
  const code: number = await gate.mainConcurrent(["--event-path", "event.json"], {
    env: { [gate.SEPARATE_TREES_ENV]: "1" },
    root: repo.dir, git, probeSandbox: () => status,
    readPayload: () => ({ readable: true, body: body(proofs), baseSha: "base-tip", headSha }),
    mergeBase: () => ({ ok: true, mergeBase: "fork" }),
    resolveCriteria: () => ({ criteria: proofs.map((proof) => ({ claim: "it ships", proof })), source: "PR body Acceptance block" }),
    baseline: () => ({}),
    log: { log: (m: string) => out.push(m), error: (m: string) => out.push(m) },
    runInTree: async (proof: string, _base: string, at: { root: string; env: Record<string, string> }) => {
      runs.push({ proof, root: at.root, env: at.env });
      assert.equal(JSON.parse(readFileSync(join(at.root, "package.json"), "utf8")).name, "head", "the checkout holds the head's files");
      assert.equal(lstatSync(join(at.root, "node_modules")).isSymbolicLink(), true);
      assert.equal(realpathSync(join(at.root, "node_modules")), realpathSync(join(repo.dir, "node_modules")), "packages are linked, not copied");
      writeFileSync(join(at.root, "scripts/proof-discrimination-gate.mjs"), "changed\n");
      return { status: 0, stdout: PASSED };
    },
  });
  const line = out.find((text) => text.startsWith(gate.RESULT_MARKER));
  return { repo, code, runs, record: line === undefined ? undefined : JSON.parse(line.slice(gate.RESULT_MARKER.length)) };
}

test("W1-T18428 criterion 1: every proof runs in its own checkout of the head, sandboxed, and the record says so", async (t) => {
  const proofs = [PROOF, "grep: export in src/x.ts", "grep: const in src/x.ts"];
  const { repo, code, runs, record } = await runCheck(t, proofs, { mode: "bwrap", binary: "bwrap" });
  assert.equal(code, 0);
  assert.deepEqual(runs.map((run) => run.proof).sort(), [...proofs].sort());
  assert.equal(new Set(runs.map((run) => run.root)).size, proofs.length, "no two proofs share a checkout");
  assert.ok(runs.every((run) => run.root !== repo.dir), "none runs in the checkout the check runs from");
  assert.deepEqual(runs.map((run) => run.env), proofs.map(() => ({ [review.PROOF_SANDBOX_REQUIRED_ENV]: "1" })));
  assert.equal(record.proof_sandbox, gate.RECORD_SANDBOXED);
  assert.equal(repo.git("status", "--porcelain"), "", "what a proof wrote never reached the check's own checkout");
  assert.ok(runs.every((run) => !existsSync(run.root)), "the checkouts are removed afterwards");
  assert.equal(repo.git("worktree", "list").trim().split("\n").length, 1);
  const workflow = readFileSync(join(REPO_ROOT, gate.PROOF_DISCRIMINATION_WORKFLOW), "utf8");
  assert.match(workflow, new RegExp(`${gate.SEPARATE_TREES_ENV}: "1"\n +run: node --import tsx scripts/proof-discrimination-gate\\.mjs$`, "m"));
  assert.match(workflow, /persist-credentials: false/);
});

test("W1-T18428 criterion 1: a checkout that can't be cut stops the check, and a run by hand stays as it was", async (t) => {
  await assert.rejects(runCheck(t, [PROOF], { mode: "bwrap" }, () => ({ status: 128, stderr: "fatal: no space" })), /no separate checkout for a proof: fatal: no space/);
  const runs: string[] = [];
  const { repo, headSha } = checkout(t);
  const out: string[] = [];
  await gate.mainConcurrent(["--event-path", "event.json"], {
    root: repo.dir, env: {}, probeSandbox: () => assert.fail("a run by hand probes nothing"),
    readPayload: () => ({ readable: true, body: body([PROOF]), baseSha: "b", headSha }), mergeBase: () => ({ ok: true, mergeBase: "fork" }),
    resolveCriteria: () => ({ criteria: [{ claim: "it ships", proof: PROOF }], source: "PR body Acceptance block" }), baseline: () => ({}),
    log: { log: (m: string) => out.push(m), error: (m: string) => out.push(m) },
    runProof: async (proof: string) => { runs.push(proof); return { status: 0, stdout: PASSED }; },
  });
  assert.deepEqual(runs, [PROOF]);
  assert.equal(out.some((line) => line.includes("proof_sandbox")), false);
});

test("W1-T18428 criterion 2: a proof whose sandbox is required and can't start is not run", (t) => {
  const dir = makeTempDir("t18428-required");
  const ran = join(dir, "ran");
  review.setProofSandboxForTests({ mode: "unsandboxed", reason: "fixture: no sandbox here" });
  const before = process.env.RMD_PROOF_SANDBOX_REQUIRED;
  t.after(() => {
    review.setProofSandboxForTests();
    if (before === undefined) delete process.env.RMD_PROOF_SANDBOX_REQUIRED;
    else process.env.RMD_PROOF_SANDBOX_REQUIRED = before;
  });
  process.env.RMD_PROOF_SANDBOX_REQUIRED = "1";
  assert.throws(() => review.defaultProofSpawner("touch", [ran], dir, 10_000), (error: unknown) =>
    error instanceof review.ProofSandboxUnavailableError && /fixture: no sandbox here/.test(error.message));
  assert.equal(existsSync(ran), false, "nothing was started");
  delete process.env.RMD_PROOF_SANDBOX_REQUIRED;
  review.defaultProofSpawner("touch", [ran], dir, 10_000);
  assert.equal(existsSync(ran), true, "without the requirement the proof runs as before");
});

test("W1-T18428 criterion 3: a review reuses a hosted result only when its proofs ran in the proof sandbox", async (t) => {
  const { repo, headSha } = checkout(t);
  const text = body([PROOF]);
  const row = (sandbox: string | undefined) => {
    const record = gate.proofDiscriminationRecord({ headSha, baseSha: "fork", body: text, criteriaSource: "PR body Acceptance block",
      executor: gate.executorDigestsAt(repo.dir), judged: [{ proof: PROOF, status: 0, stdout: PASSED }], sandbox });
    return command.proofReuseShadowRow({ kind: "record", record, runId: 1, jobId: 2 }, { prUrl: "https://github.com/acme/core/pull/1", headSha,
      diff: "diff --git a/src/x.ts b/src/x.ts\n", body: text, criteria: [{ claim: "it ships", proof: PROOF }], headCheckoutDir: repo.dir, hostCriteria: [], hostProofMs: 5 });
  };
  assert.equal((await row("bwrap")).eligible, true);
  for (const [sandbox, said] of [[undefined, "not recorded"], ["none: bwrap is not installed", "none: bwrap is not installed"]] as const) {
    const got = await row(sandbox);
    assert.equal(got.eligible, false);
    assert.equal(got.reason, `hosted proofs ran without the proof sandbox: ${said}`);
  }
});

test("W1-T18428 criterion 4: a file that decides how the check's own files are installed or found is part of the check", (t) => {
  const steering = ["tsconfig.json", ".npmrc", "npm-shrinkwrap.json", "src/lib/package.json", "scripts/tsconfig.base.json", "packages/a/package.json",
    "src/node_modules/yaml/index.js", "src/lib/exec.js"];
  const others = ["deploy/package.json", "test/fixtures/tsconfig.json", "src/lib/other.ts", "docs/package.json"];
  const { repo } = checkout(t, Object.fromEntries([...steering, ...others].map((path) => [path, "{}\n"])));
  const files: string[] = gate.executorDigestsAt(repo.dir).files;
  assert.deepEqual(steering.filter((path) => !files.includes(path)), []);
  assert.deepEqual(others.filter((path) => files.includes(path)), []);
});

test("W1-T18428 criterion 5: a sandboxed proof keeps its checkout's git pointers, and its output never reads as a result line", () => {
  const root = realpathSync(makeTempDir("t18428-pointers"));
  const gitdir = join(root, "main/.git/worktrees/head-1");
  const [cwd, home] = [join(root, "head-1"), join(root, "home")];
  for (const dir of [gitdir, cwd, home]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(gitdir, "commondir"), "../..\n");
  writeFileSync(join(gitdir, "gitdir"), `${cwd}/.git\n`);
  writeFileSync(join(cwd, ".git"), `gitdir: ${gitdir}\n`);
  const argv = review.proofSandboxArgv({ cwd, home, env: {} });
  const at = (flag: string, path: string) => argv.findIndex((arg, i) => arg === flag && argv[i + 1] === path && argv[i + 2] === path);
  for (const [pointer, dir] of [[join(cwd, ".git"), cwd], [join(gitdir, "commondir"), gitdir], [join(gitdir, "gitdir"), gitdir]] as const) {
    assert.ok(at("--bind", dir) >= 0 && at("--ro-bind", pointer) > at("--bind", dir), `${pointer} is mounted read-only over its writable directory`);
  }
  const printed = checkProof.indentedProofOutput("ok 1\nverdict:    pass\r\nbase:       fail\rbase hits:  0");
  assert.equal(/^\S/m.test(printed), false, printed);
  assert.match(printed, /verdict: {4}pass/, "the output is still shown");
});

test("W1-T18428 criterion 6: without a working sandbox the proofs are still judged, and the record says why it can't be reused", async (t) => {
  const { code, runs, record } = await runCheck(t, [PROOF], { mode: "unsandboxed", reason: "bwrap is not installed" });
  assert.equal(code, 0);
  assert.deepEqual(runs.map((run) => run.env), [{}]);
  assert.equal(record.proof_sandbox, "none: bwrap is not installed");
  assert.deepEqual(record.proofs, [{ proof: PROOF, head: "pass", base: "fail", verdict: "pass" }]);
});
