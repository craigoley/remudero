import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { grepProofTargetKindAt } from "#src/lib/review.js";
import { gitRepo } from "#test/helpers/git-repo.js";
// @ts-expect-error The executable .mjs module has no declaration file.
import * as gate from "#scripts/proof-discrimination-gate.mjs";

const EVEN = { status: 0, stdout: "hits: 1\nverdict: pass\nbase hits: 1\nbase: pass\n" };
const FRESH = { status: 0, stdout: "hits: 1\nverdict: pass\nbase hits: 0\nbase: no-match\n" };

test("W1-T19551 criterion 1: an extensionless grep target at head reaches the shared stale rule", async (t) => {
  const repo = gitRepo({ scope: t, kind: "t19551-reader" });
  mkdirSync(join(repo.dir, "proofs"));
  writeFileSync(join(repo.dir, "proofs/NOTICE"), "kept-marker\n");
  const proof = "grep: kept-marker in proofs/NOTICE";
  const criteria = [{ claim: "kept", proof }];
  const readTargetKind = (path: string) => grepProofTargetKindAt(repo.dir, path);
  const asked: unknown[] = [];
  const options = {
    readTargetKind,
    classifyGreps: (given: typeof criteria, base: string) => {
      asked.push({ given, base });
      return [{ proof }];
    },
  };
  const sequential = gate.evaluateProofDiscrimination(criteria, "fork", () => EVEN, options);
  const concurrent = await gate.evaluateProofDiscriminationConcurrently(criteria, "fork", async () => EVEN, options);
  assert.deepEqual(asked, [{ given: criteria, base: "fork" }, { given: criteria, base: "fork" }]);
  assert.equal(sequential.executed, 1);
  assert.deepEqual(sequential.stale.map((row: { proof: string }) => row.proof), [proof]);
  assert.deepEqual(concurrent, sequential);
  assert.deepEqual(gate.discriminationProofs(criteria, readTargetKind), [proof]);
  assert.deepEqual(gate.discriminationProofs(criteria), [], "without a reader enumeration keeps its old behavior");
  assert.equal(gate.evaluateProofDiscrimination(criteria, "fork", () => EVEN).executed, 0);
  assert.equal((await gate.evaluateProofDiscriminationConcurrently(criteria, "fork", async () => EVEN)).executed, 0);
});

test("W1-T19551 criterion 2: a stale grep over an extensionless target at head fails the gate", async (t) => {
  const repo = gitRepo({ scope: t, kind: "t19551-head" });
  mkdirSync(join(repo.dir, "proofs"));
  writeFileSync(join(repo.dir, "proofs/NOTICE"), "kept-marker\n");
  repo.git("add", ".");
  repo.git("commit", "-qm", "base with extensionless target");
  const base = repo.git("rev-parse", "HEAD");
  writeFileSync(join(repo.dir, "proofs/ADDED"), "new-marker\n");
  repo.git("add", ".");
  repo.git("commit", "-qm", "head adds extensionless target");
  const head = repo.git("rev-parse", "HEAD");
  repo.git("checkout", "--detach", base);
  assert.equal(existsSync(join(repo.dir, "proofs/ADDED")), false, "the check's checkout lacks the head-only target");

  const stale = "grep: kept-marker in proofs/NOTICE";
  const fresh = "grep: new-marker in proofs/ADDED";
  const body = `## Acceptance\n- claim: kept\n  proof: ${stale}\n- claim: new\n  proof: ${fresh}\n`;
  const out: string[] = [];
  const ran: string[] = [];
  const roots: string[] = [];
  let written = "";
  let proofsStarted = false;
  const code = await gate.mainConcurrent(["--event-path", "event.json", "--result-path", "result.json"], {
    root: repo.dir,
    git: (args: string[]) => {
      if (args[0] === "worktree" && args[1] === "add") {
        assert.equal(proofsStarted, false, "all proof checkouts are prepared before execution starts");
      }
      return { status: 0, stdout: repo.git(...args), stderr: "" };
    },
    env: { [gate.SEPARATE_TREES_ENV]: "1" },
    sharedStaleRule: true,
    readPayload: () => ({ readable: true, body, baseSha: base, headSha: head }),
    probeSandbox: () => ({ mode: "unsandboxed", reason: "fixture" }),
    baseline: () => ({}),
    executorDigests: () => ({ files: [], executor_digest: "fixture", workflow_digest: null }),
    log: { log: (line: string) => out.push(line), error: (line: string) => out.push(line) },
    writeResult: (_path: string, text: string) => { written = text; },
    runInTree: async (proof: string, mergeBase: string, { root }: { root: string }) => {
      proofsStarted = true;
      assert.equal(mergeBase, base);
      assert.equal(readFileSync(join(root, "proofs/ADDED"), "utf8"), "new-marker\n");
      roots.push(root);
      ran.push(proof);
      // Exit zero for both: only the real shared stale rule can refuse the stale proof.
      return proof === stale ? EVEN : FRESH;
    },
  });
  assert.equal(code, 1);
  assert.deepEqual(ran, [stale, fresh], "head facts admit both proofs even though the check's checkout lacks one");
  assert.equal(new Set(roots).size, 2, "each proof has its own prepared checkout");
  assert.ok(roots.every((root) => !existsSync(root)), "the gate removes its disposable checkouts");
  assert.ok(out.some((line) => line.includes("FAIL — 1 proof(s) pass at both PR head and merge base")));
  assert.ok(out.includes(`  proof: ${stale}`));
  assert.equal(out.includes(`  proof: ${fresh}`), false, "the new head-only proof is not stale");
  assert.deepEqual(JSON.parse(written).proofs.map((row: { proof: string }) => row.proof), [stale, fresh]);

  // The ordinary command-line path supplies the reader too, using its own head checkout.
  repo.git("checkout", "--detach", head);
  const normalRuns: string[] = [];
  const normalCode = await gate.mainConcurrent(["--event-path", "event.json"], {
    root: repo.dir, env: {}, sharedStaleRule: true,
    readPayload: () => ({ readable: true, body, baseSha: base, headSha: head }),
    baseline: () => ({}),
    executorDigests: () => ({ files: [], executor_digest: "fixture", workflow_digest: null }),
    log: { log: () => {}, error: () => {} },
    runProof: async (proof: string) => { normalRuns.push(proof); return proof === stale ? EVEN : FRESH; },
  });
  assert.equal(normalCode, 1);
  assert.deepEqual(normalRuns, [stale, fresh]);
});

test("W1-T19551 criterion 3: a grep over a target with a file extension is judged as before", async (t) => {
  const repo = gitRepo({ scope: t, kind: "t19551-dotted" });
  mkdirSync(join(repo.dir, "proofs"));
  writeFileSync(join(repo.dir, "proofs/kept.txt"), "kept-marker\n");
  // A dotted directory was already parseable without head facts; preserve that admission too.
  mkdirSync(join(repo.dir, "proofs/directory.txt"));
  const criteria = ["proofs/kept.txt", "proofs/missing.txt", "proofs/directory.txt"].map((path) => ({ proof: `grep: kept-marker in ${path}` }));
  const classifyGreps = (given: typeof criteria) => given.map(({ proof }) => ({ proof }));
  const legacy = gate.evaluateProofDiscrimination(criteria, "fork", () => EVEN, { classifyGreps });
  const options = { classifyGreps, readTargetKind: (path: string) => grepProofTargetKindAt(repo.dir, path) };
  const withReader = gate.evaluateProofDiscrimination(criteria, "fork", () => EVEN, options);
  assert.equal(legacy.executed, 3);
  assert.equal(legacy.stale.length, 3);
  assert.deepEqual(withReader, legacy);
  assert.deepEqual(await gate.evaluateProofDiscriminationConcurrently(criteria, "fork", async () => EVEN, options), legacy);
  assert.deepEqual(gate.discriminationProofs(criteria, options.readTargetKind), gate.discriminationProofs(criteria));
});
