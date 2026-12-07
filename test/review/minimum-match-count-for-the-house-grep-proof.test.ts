import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import * as review from "#src/lib/review.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

test("a house grep proof ending in a minimum match count parses to its pattern, path and minimum", () => {
  const proof = review.parseWhitelistedProof("grep: needle in a haystack in evidence.txt >= 3");
  assert.ok(proof);
  assert.equal(proof.kind, "grep");
  assert.equal(proof.command, "grep");
  assert.deepEqual(proof.args, ["-arn", "--", "needle in a haystack", "evidence.txt"]);
  assert.equal(proof.minMatches, 3);
  assert.equal(proof.label, "needle in a haystack in evidence.txt >= 3");
  assert.equal(review.explainGrepProofRefusal("grep: needle in evidence.txt >= 3"), undefined);
  assert.equal(review.GREP_MIN_MATCHES_RE.exec("needle in evidence.txt >= 3")?.[1], "3");
  assert.equal(review.GREP_MIN_MATCHES_RE.exec("needle in evidence.txt >= 3 extra"), null);
});

test("a minimum match count of zero or a clause with no path is refused", () => {
  const zero = "grep: needle in evidence.txt >= 0";
  assert.equal(review.parseWhitelistedProof(zero), null);
  assert.match(review.explainGrepProofRefusal(zero) ?? "", /positive integer/);
  assert.equal(review.parseWhitelistedProof("grep: needle >= 2"), null);
  assert.equal(review.parseWhitelistedProof("grep: needle in >= 2"), null);
  assert.equal(review.parseWhitelistedProof("grep: in evidence.txt >= 2"), null);
  const compound = "file state: line-count 0 b in evidence.txt and grep: needle in evidence.txt";
  assert.ok(review.parseWhitelistedProof(compound));
  assert.equal(review.parseWhitelistedProof(`${compound} >= 2`), null);
});

test("a counted grep proof passes only at N or more surviving matched lines", async (t) => {
  const { dir: head } = ownedFixtureDir(t, "grep-count-head");
  const { dir: base } = ownedFixtureDir(t, "grep-count-base");
  const ordinaryPath = "evidence.txt";
  const shardPath = "plan/tasks.d/fixture.yaml";
  const pattern = "evidence_token";
  const exact = `grep: ${pattern} in ${shardPath} >= 2`;
  const short = `grep: ${pattern} in ${shardPath} >= 3`;
  mkdirSync(join(head, "plan/tasks.d"), { recursive: true });
  mkdirSync(join(base, "plan/tasks.d"), { recursive: true });
  writeFileSync(join(head, shardPath), `proof: '${short}'\nfirst: ${pattern} ${pattern}\nsecond: ${pattern}\n`);
  writeFileSync(join(base, shardPath), "first: pending\n");
  writeFileSync(join(head, ordinaryPath), `${pattern} ${pattern}\n${pattern}\n`);
  writeFileSync(join(base, ordinaryPath), "pending\n");

  const cases = [
    [exact, "executed_pass"],
    [short, "executed_fail"],
    [`grep: ${pattern} in ${ordinaryPath} >= 1`, "executed_pass"],
    [`grep: ${pattern} in ${ordinaryPath} >= 3`, "executed_fail"],
    [`grep: absent_token in ${ordinaryPath} >= 1`, "executed_fail"],
  ];
  const body = ["## Acceptance", "", ...cases.map(([proof]) => `- claim: The required lines contain evidence\n  proof: ${proof}`)];
  const criteria = review.parseAcceptanceBlock(body.join("\n"));
  const evidence = { diff: "", report: "", headCheckoutDir: head, baseCheckoutDir: base };
  const expected = cases.map(([, verdict]) => verdict);
  assert.deepEqual(review.judgeReview(criteria, evidence).criteria.map((criterion) => criterion.proof_exec), expected);
  assert.deepEqual((await review.judgeReviewAsync(criteria, evidence)).criteria.map((criterion) => criterion.proof_exec), expected);
  for (const declaredFiles of [[], [shardPath]]) {
    const verdict = review.judgeCriterion(criteria[1], new Set(), undefined, {
      cwd: head,
      planOnlyDiff: true,
      diffFiles: new Set(["plan/filing.yaml"]),
      forwardReferenceFiles: new Set(declaredFiles),
    });
    assert.equal(verdict.proof_exec, "executed_fail");
  }
});

test("clause-free grep keeps its argv and >= N reads as N", (t) => {
  const { dir } = ownedFixtureDir(t, "grep-count-clause-free");
  writeFileSync(join(dir, "evidence.txt"), "needle\n");
  const plain = review.parseWhitelistedProof("grep: needle in evidence.txt");
  assert.ok(plain);
  assert.deepEqual(plain.args, ["-arn", "--", "needle", "evidence.txt"]);
  assert.equal(Object.hasOwn(plain, "minMatches"), false);
  assert.equal(plain.label, "needle in evidence.txt");
  assert.equal(review.execWhitelistedProof(plain, dir), "pass");

  const counted = review.parseWhitelistedProof("grep: needle in evidence.txt >=1");
  assert.ok(counted);
  assert.deepEqual(counted.args, plain.args);
  assert.equal(counted.minMatches, 1);
  assert.equal(review.execWhitelistedProof(counted, dir), "pass");
});
