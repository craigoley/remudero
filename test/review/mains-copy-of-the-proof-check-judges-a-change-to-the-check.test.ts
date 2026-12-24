// W1-T18429: main's copy of GitHub's proof check judges a pull request's proofs, so a review can reuse the result also when
// the pull request changes the check's own code. FIXTURES ONLY: every repository below is a temporary one.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { parse as parseYaml } from "yaml";
import * as command from "#src/cli/commands/review.js";
// @ts-ignore the executable .mjs module has no declaration file.
import * as gate from "#scripts/proof-discrimination-gate.mjs";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const PROOF = "grep: marker in src/x.ts";
const PASSED = { status: 0, stdout: "hits:       1\nverdict:    pass\nbase hits:  0\nbase:       fail\n" };
const STALE = { status: 5, stdout: "hits:       1\nverdict:    pass\nbase hits:  1\nbase:       pass\n" };
const BODY = `## Acceptance\n- claim: it ships\n  proof: ${PROOF}\n`;
const CRITERIA = [{ claim: "it ships", proof: PROOF }];

/** Main at one commit and a head one commit later that writes `change`; the checkout is left at main. */
function pullRequest(t: TestContext, change: Record<string, string>) {
  const repo = gitRepo({ scope: t, kind: "t18429" });
  const commit = (files: Record<string, string>, message: string) => {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
      writeFileSync(join(repo.dir, path), content);
    }
    repo.git("add", ".");
    repo.git("commit", "-qm", message);
    return repo.git("rev-parse", "HEAD").trim();
  };
  const mainSha = commit({
    "scripts/proof-discrimination-gate.mjs": "import { run } from \"../src/lib/exec.ts\";\nexport const gate = run;\n",
    "src/lib/exec.ts": "export const run = 1;\n", "src/check-proof-main.ts": "export const main = 1;\n", "src/x.ts": "export const x = 0;\n",
    "package.json": "{}\n", "test/setup/tmp-hygiene.ts": "export {};\n", [gate.PROOF_DISCRIMINATION_WORKFLOW]: "name: Proof discrimination\n",
  }, "main");
  repo.git("update-ref", "refs/remotes/origin/main", mainSha);
  const headSha = commit({ "src/x.ts": "export const x = \"marker\";\n", "head.txt": "head\n", ...change }, "head");
  const diff = repo.git("diff", mainSha, headSha);
  repo.git("checkout", "-q", "--detach", mainSha);
  return { repo, mainSha, headSha, diff };
}
type Pull = ReturnType<typeof pullRequest>;

/** The workflow's first run: main's copy over the head, with each proof answered by `result`. */
async function judge({ repo, mainSha, headSha }: Pull, result: { status: number; stdout: string } = PASSED) {
  const out: string[] = [];
  let ran = 0;
  const code: number = await gate.mainConcurrent(["--event-path", "event.json"], {
    root: repo.dir, env: { [gate.SEPARATE_TREES_ENV]: "1", [gate.CHECK_COPY_ENV]: "main" }, probeSandbox: () => ({ mode: "bwrap", binary: "bwrap" }),
    readPayload: () => ({ readable: true, body: BODY, baseSha: mainSha, headSha }), mergeBase: () => ({ ok: true, mergeBase: mainSha }),
    resolveCriteria: () => ({ criteria: CRITERIA, source: "PR body Acceptance block" }), baseline: () => ({}),
    log: { log: (m: string) => out.push(m), error: (m: string) => out.push(m) },
    runInTree: async (_proof: string, _base: string, at: { root: string }) => {
      ran += 1;
      assert.ok(existsSync(join(at.root, "head.txt")), "the proof runs over the head's files");
      return result;
    },
  });
  const line = out.find((text) => text.startsWith(gate.RESULT_MARKER));
  return { code, ran, out: out.join("\n"), record: line === undefined ? undefined : JSON.parse(line.slice(gate.RESULT_MARKER.length)) };
}

/** What a review of the head makes of `record`. */
const reuse = ({ repo, headSha, diff }: Pull, record: Record<string, unknown>) => command.proofReuseShadowRow({ kind: "record", record, runId: 1, jobId: 2 },
  { prUrl: "https://github.com/acme/core/pull/1", headSha, diff, body: BODY, criteria: CRITERIA, headCheckoutDir: repo.dir, hostCriteria: [], hostProofMs: 5 });

test("W1-T18429 criterion 1: main's copy judges a head that changes the check's own code, and a review reuses the result", async (t) => {
  const pull = pullRequest(t, { "src/lib/exec.ts": "export const run = 2;\n" });
  const { code, ran, record } = await judge(pull);
  assert.deepEqual([code, ran, record.check_sha], [0, 1, pull.mainSha]);
  const row = await reuse(pull, record);
  assert.equal(row.eligible, true, String(row.reason));
  assert.equal(row.hosted_check_sha, pull.mainSha, "the row names the copy that judged");
  const own = await reuse(pull, { ...record, check_sha: undefined });
  assert.match(String(own.reason), /^diff touches the executor: src\/lib\/exec\.ts/, "a result of the head's own copy keeps the old rule");
});

test("W1-T18429 criterion 2: a head that changes the packages, the test setup or the workflow is judged by its own copy and never reused by the new rule", async (t) => {
  for (const path of ["package.json", "test/setup/tmp-hygiene.ts", gate.PROOF_DISCRIMINATION_WORKFLOW, "tsconfig.json"]) {
    const pull = pullRequest(t, { [path]: "{\"changed\":true}\n" });
    const { code, ran, record, out } = await judge(pull);
    assert.deepEqual([code, ran, record], [gate.OWN_COPY_EXIT, 0, undefined], path);
    assert.ok(out.includes(path), out);
    const row = await reuse(pull, { format: gate.RESULT_FORMAT, head_sha: pull.headSha, check_sha: pull.mainSha, proof_sandbox: "bwrap",
      body_digest: gate.bodyDigest(BODY), proofs: [{ proof: PROOF, head: "pass", base: "fail", verdict: "pass" }] });
    assert.equal(row.reason, `diff touches the proof setup: ${path}`);
  }
});

test("W1-T18429 criterion 3: a result counts only when main holds the copy that judged it", async (t) => {
  const pull = pullRequest(t, { "src/lib/exec.ts": "export const run = 2;\n" });
  const { record } = await judge(pull);
  const side = pull.repo.git("commit-tree", "-m", "elsewhere", `${pull.mainSha}^{tree}`).trim();
  for (const sha of [side, "f".repeat(40), "--help"]) {
    assert.equal((await reuse(pull, { ...record, check_sha: sha })).reason, "the check's copy is not a commit of main", sha);
  }
});

test("W1-T18429 criterion 4: when main's copy refuses a head that changes the check, the head's own copy decides; any other refusal stands", async (t) => {
  const changed = await judge(pullRequest(t, { "src/lib/exec.ts": "export const run = 2;\n" }), STALE);
  assert.equal(changed.code, gate.OWN_COPY_EXIT);
  const plain = await judge(pullRequest(t, { "src/other.ts": "export {};\n" }), STALE);
  assert.equal(plain.code, 1);
  type Step = { id?: string; if?: string; run?: string; name?: string; env?: Record<string, string> };
  const steps = (parseYaml(readFileSync(join(REPO_ROOT, gate.PROOF_DISCRIMINATION_WORKFLOW), "utf8")) as { jobs: Record<string, { steps: Step[] }> })
    .jobs[gate.PROOF_DISCRIMINATION_JOB]!.steps;
  const first = steps.findIndex((step) => step.id === "main_copy");
  assert.equal(steps[first]!.env?.[gate.CHECK_COPY_ENV], "main");
  assert.ok(steps[first]!.run!.includes(`"$code" = ${gate.OWN_COPY_EXIT} ]`), "the workflow reads the same exit code");
  const own = steps.slice(first + 1);
  assert.ok(own.length > 0 && own.every((step) => step.if === "steps.main_copy.outputs.own_copy == 'true'"), "the head's own copy runs only then");
  assert.equal(own.at(-1)!.env?.[gate.CHECK_COPY_ENV], undefined);
  assert.ok(steps.findIndex((step) => step.run?.includes("checkout --quiet --detach \"$BASE_SHA\"")) < steps.findIndex((step) => step.run === "npm ci"));
});

test("W1-T18429 criterion 4: a copy whose repository can't be read stops the check", async (t) => {
  const pull = pullRequest(t, {});
  await assert.rejects(judge({ ...pull, headSha: "f".repeat(40) }), /git diff failed: /);
});
