import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import * as inbox from "#src/lib/inbox.js";
import { buildBaseProofDir } from "#src/lib/check-proof.js";
import { execWhitelistedProof, explainGrepProofRefusal, judgeCriterion, judgeReviewAsync, parseWhitelistedProof } from "#src/lib/review.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const proposal = "P9";
const stamp = "- P9 (check Dockerfile file targets) — RATIFIED 2026-12-05 -> NEW-1.";
const proof = "grep: FROM in deploy/Dockerfile";
const trailingProse = "grep: FROM in context";
const facts = inbox.checkoutRepoFacts(REPO_ROOT);

function draft(grepProofs: readonly string[], files = "deploy/Dockerfile"): string {
  const criteria = grepProofs.map((grepProof) => `    - claim: the Dockerfile names a base image
      proof: ${JSON.stringify(grepProof)}`).join("\n");
  return `- id: NEW-1
  title: Adjust the Docker base image
  repo: remudero
  depends_on: []
  type: implement
  verify: auto
  risk: medium
  status: queued
  attempts: 0
  files: [${files}]
  design: 'NO-INVARIANTS: adjust the Docker base image.'
  acceptance:
${criteria}
  origin: architect
`;
}

function lintDraft(fragment: string) {
  return inbox.lintDraftedFragment(fragment, proposal, stamp, new Set(["remudero"]), facts.moduleExists,
    facts.readGrepProofFile, facts.pathIsDirectory, facts.pathExistsAtBase);
}

function lint(...grepProofs: string[]) {
  return lintDraft(draft(grepProofs));
}

test("W1-T16045 criterion 1: review and draft lint use the checkout and repair can aim at Dockerfile", async (t) => {
  await t.test("review runs the proof against the checkout", async () => {
    const verdict = await judgeReviewAsync([{ claim: "the Dockerfile names a base image", proof }], {
      diff: "",
      report: "",
      headCheckoutDir: REPO_ROOT,
      execProof: (command, cwd) => {
        assert.deepEqual(command.args, ["-arn", "--", "FROM", "deploy/Dockerfile"]);
        return execWhitelistedProof(command, cwd);
      },
    });
    assert.equal(verdict.criteria[0].proof_exec, "executed_pass");
  });
  await t.test("relative targets can be extensionless at any depth", () => {
    for (const [needle, path] of [["set -u", "hooks/pre-push"], ["Apache License", "LICENSE"]]) {
      const verdict = judgeCriterion({ claim: `the file holds ${needle}`, proof: `grep: ${needle} in ${path}` }, new Set(), undefined, {
        cwd: REPO_ROOT,
        exec: (command, cwd) => {
          assert.ok(execFileSync(command.command, command.args, { cwd, encoding: "utf8" }).includes(needle));
          return "pass";
        },
      });
      assert.equal(verdict.proof_exec, "executed_pass");
    }
  });
  await t.test("the draft lints clean with checkout facts", () => {
    assert.deepEqual(lint(proof), []);
  });
  await t.test("repair supplies the one declared file and relints", () => {
    const result = inbox.lintDraftedFragmentWithRepair(draft(["grep: FROM"]), proposal, stamp, facts);
    assert.deepEqual(result.repaired, ["grep-target:NEW-1"]);
    assert.equal(result.fragmentYaml, draft([proof]));
    assert.deepEqual(result.violations, []);
  });
});

test("W1-T16045 criterion 2: checkout wording distinguishes non-files and the checkout-free heuristic still applies", async (t) => {
  for (const [path, wording] of [["src/lib", /is a directory in this checkout/],
    ["plan/tasks.d", /is a directory in this checkout/],
    ["deploy/absent-Dockerfile", /does not exist in this checkout/]] as const) {
    await t.test(path, () => {
      const nonFileProof = `grep: FROM in ${path}`;
      let executions = 0;
      const verdict = judgeCriterion({ claim: "the target names a base image", proof: nonFileProof }, new Set(), undefined, {
        cwd: REPO_ROOT,
        exec: () => { executions++; return "pass"; },
      });
      assert.equal(executions, 0);
      assert.match(verdict.reason, wording);
      assert.ok(lint(nonFileProof).some((violation) => wording.test(violation.message)));
    });
  }
  await t.test("an absent dotted target is still the executor's to refuse, as before", () => {
    const absentProof = "grep: FROM in deploy/absent-Dockerfile.txt";
    let executions = 0;
    const verdict = judgeCriterion({ claim: "the target names a base image", proof: absentProof }, new Set(), undefined, {
      cwd: REPO_ROOT,
      exec: () => { executions++; return "fail"; },
    });
    assert.equal(executions, 1);
    assert.doesNotMatch(verdict.reason, /does not exist in this checkout/);
    assert.ok(!lint(absentProof).some((violation) => /does not exist in this checkout/.test(violation.message)));
  });
  assert.equal(parseWhitelistedProof(proof), null);
  assert.match(explainGrepProofRefusal(proof) ?? "", /names no file/);
  assert.equal(parseWhitelistedProof("grep: export in src/lib/review.ts")?.kind, "grep");
});

test("W1-T16045 follow-up: trailing prose after in is not an absent checkout target", () => {
  for (const candidate of [trailingProse, "grep: FROM in practice"]) {
    const violations = lint(candidate);
    assert.ok(violations.some(({ check, message }) =>
      check === "proof-resolvability" && message.includes("names no resolvable artifact")));
    assert.ok(violations.every(({ message }) => !message.includes("does not exist in this checkout")));
  }
});

test("checkout-confirmed grep targets retain their existing classification", () => {
  const violations = lint(trailingProse, proof, "grep: Apache License in LICENSE", "grep: export in src/lib/review.ts");
  const targetChecks = ["proof-dialect", "proof-resolvability", "proof-grep-safety"];
  const targetDiagnostics = violations.filter(({ check }) => targetChecks.includes(check));
  assert.deepEqual(targetDiagnostics.map(({ check }) => check).sort(), ["proof-dialect", "proof-resolvability"]);
  assert.ok(targetDiagnostics.every(({ message }) => message.includes(`proof "${trailingProse}"`)));
});

test("an absent extensionless grep target is reported as absent from the checkout", () => {
  const missing = ["deploy/absent-Dockerfile", "./absent-Dockerfile", "absent-Dockerfile"];
  const criteria = [trailingProse, ...missing.map((path) => `grep: FROM in ${path}`)];
  const violations = lintDraft(draft(criteria, "deploy/Dockerfile, absent-Dockerfile"));
  const targetDiagnostics = violations.filter(({ check }) => check === "proof-grep-safety");
  assert.equal(targetDiagnostics.length, missing.length);
  for (const path of missing) {
    assert.ok(targetDiagnostics.some(({ message }) => message.includes(`target \`${path}\` does not exist in this checkout`)));
  }
});

test("W1-T16045: a tracked extensionless grep match already at base is stale", () => {
  const repo = gitRepo({ seedCommit: false, kind: "t16045-base" });
  const { dir, git } = repo;
  mkdirSync(join(dir, "deploy"), { recursive: true });
  writeFileSync(join(dir, "deploy/Dockerfile"), "FROM alpine:3.20\n");
  git("add", "-A");
  git("commit", "--quiet", "-m", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  writeFileSync(join(dir, "change.txt"), "a separate change\n");
  git("add", "-A");
  git("commit", "--quiet", "-m", "head");

  const criterion = { claim: "the base image is alpine", proof };
  const base = buildBaseProofDir([criterion], dir);
  try {
    assert.equal(base.baseIsGrepTree, true);
    assert.equal(base.baseCheckoutDir && execFileSync("grep", ["-arn", "--", "FROM", "deploy/Dockerfile"], {
      cwd: base.baseCheckoutDir, encoding: "utf8",
    }).includes("FROM alpine:3.20"), true);
    const verdict = judgeCriterion(criterion, new Set(), undefined, {
      cwd: dir,
      baseCwd: base.baseCheckoutDir,
      baseIsCheckout: base.baseIsCheckout,
      exec: (command, cwd) => execWhitelistedProof(command, cwd),
    });
    assert.equal(verdict.proof_exec, "executed_stale");
  } finally {
    if (base.baseCheckoutDir) rmSync(base.baseCheckoutDir, { recursive: true, force: true });
    repo.cleanup();
  }
});
