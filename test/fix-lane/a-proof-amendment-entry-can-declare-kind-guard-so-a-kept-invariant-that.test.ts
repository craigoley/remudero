import assert from "node:assert/strict";
import { mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { fileLineCount } from "#src/lib/file-state-proof.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import {
  parseProofAmendmentProposal, replaceProofScalar, requestProofAmendment, validateProofAmendmentProposal,
} from "#src/lib/proof-amendment.js";
import { parseAcceptanceBlock, parseWhitelistedProof } from "#src/lib/review.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const TASK = "W1-T1";
const CLAIM = "invariant: the kept behaviour holds";
const OLD_PROOF = "grep: kept in evidence.txt";
const NEW_PROOF = "grep: ^kept$ in evidence.txt";

function reportEntry(index: number, claim: string, guard = false): string[] {
  return [`${index}. claim: ${claim}`, `   old_proof: ${OLD_PROOF}`, `   new_proof: ${NEW_PROOF}`,
    ...(guard ? ["   kind: guard"] : [])];
}

function shard(proofScalar: string, fields: string[] = []): string {
  return [
    `- id: ${TASK}`, "  title: fixture", "  repo: remudero", "  type: implement", "  verify: auto", "  depends_on: []",
    "  acceptance:", `    - claim: "${CLAIM}"`, `      proof: ${proofScalar}`, ...fields,
    "    - claim: the other criterion stays", "      proof: other-proof", "      kind: guard",
    "    - claim: the change works", "      proof: change-proof", "",
  ].join("\n");
}

test("W1-T20761 criterion 1: a kind guard line under an amendment entry is read as a guard on that entry", () => {
  const ordinaryClaim = "the new behaviour works";
  const report = ["REPORT", "PROOF_AMENDMENT:", ...reportEntry(1, CLAIM, true), ...reportEntry(2, ordinaryClaim)].join("\r\n");
  assert.deepEqual(parseProofAmendmentProposal(report), [
    { claim: CLAIM, oldProof: OLD_PROOF, newProof: NEW_PROOF, guard: true },
    { claim: ordinaryClaim, oldProof: OLD_PROOF, newProof: NEW_PROOF },
  ]);
});

test("W1-T20761 criterion 2: a guard amendment adds one kind line under the amended proof and never duplicates it", () => {
  const oldScalar = JSON.stringify(OLD_PROOF);
  const newScalar = JSON.stringify(NEW_PROOF);
  const guarded = shard(newScalar, ["      kind: guard"]);
  assert.equal(replaceProofScalar(shard(oldScalar), CLAIM, OLD_PROOF, NEW_PROOF, true), guarded);
  assert.equal(replaceProofScalar(shard(oldScalar), CLAIM, OLD_PROOF, OLD_PROOF, true), shard(oldScalar, ["      kind: guard"]));
  const crlf = (text: string) => text.replaceAll("\n", "\r\n");
  assert.equal(replaceProofScalar(crlf(shard(oldScalar)), CLAIM, OLD_PROOF, NEW_PROOF, true), crlf(guarded));

  for (const kindLine of ["      kind: guard", "      kind: other", '      "kind": guard']) {
    const fields = ["      # Keep the existing kind", "      holdout: true", kindLine];
    assert.equal(replaceProofScalar(shard(oldScalar, fields), CLAIM, OLD_PROOF, NEW_PROOF, true), shard(newScalar, fields));
  }
  const kindFirst = (scalar: string) => shard(scalar).replace(`    - claim: "${CLAIM}"`, `    - kind: guard\n      claim: "${CLAIM}"`);
  assert.equal(replaceProofScalar(kindFirst(oldScalar), CLAIM, OLD_PROOF, NEW_PROOF, true), kindFirst(newScalar));

  using checkout = mkdtempDisposableSync(join(tmpdir(), `${RMD_TMP_PREFIX}proof-amendment-guard-`));
  writeFileSync(join(checkout.path, "evidence.txt"), "kept\n");
  const proposal = parseProofAmendmentProposal(["PROOF_AMENDMENT:", ...reportEntry(1, CLAIM, true)].join("\n"));
  const prUrl = "https://github.com/acme/remudero/pull/1";
  const writes: string[] = [];
  const shardPath = "plan/tasks.d/fixture.yaml";
  let body = "";
  const outcome = requestProofAmendment({
    taskId: TASK, prNumber: 1, prUrl,
    pr: { isOpen: true, planOnly: false, taskId: TASK, criteria: [] },
    evidence: { source: "gate-log", proofs: [{ claim: CLAIM, proof: OLD_PROOF, proofExec: "executed_stale" }] },
    proposal, headSha: "head", currentHeadSha: "head", headCwd: checkout.path, baseCwd: checkout.path,
  }, {
    repoDir: checkout.path,
    findShard: () => ({ path: shardPath, text: shard(oldScalar) }),
    worktreeAdd: () => {}, worktreeRemove: () => {}, writeFile: (_path, text) => writes.push(text),
    gitAdd: () => {}, gitCommit: () => "commit", gitPush: () => {},
    probeExisting: () => undefined,
    createPr: (options) => {
      body = options.body;
      return { prUrl: "https://github.com/acme/remudero/pull/2", prNumber: 2 };
    },
    worktreePathFor: () => checkout.path, lookupIdentity: () => undefined, recordIdentity: () => {},
    updateBranch: () => assert.fail("a new plan amendment must be opened before updating the implementation branch"),
  });
  assert.equal(outcome.kind, "created", JSON.stringify(outcome));
  assert.deepEqual(writes, [guarded]);
  const planProof = parseWhitelistedProof(parseAcceptanceBlock(body)[0]?.proof ?? "")?.fileState;
  assert.ok(planProof?.kind === "line-count");
  assert.equal(planProof.path, shardPath);
  assert.equal(planProof.line, "      kind: guard");
  assert.equal(fileLineCount(writes[0]!, planProof.line), planProof.expected);
  assert.notEqual(fileLineCount(shard(oldScalar), planProof.line), planProof.expected);
});

test("W1-T20761 criterion 3: a guard on an amendment whose claim is not an invariant is refused", () => {
  const claim = "a new behaviour holds";
  const proposal = parseProofAmendmentProposal(["PROOF_AMENDMENT:", ...reportEntry(1, claim, true)].join("\n"));
  const result = validateProofAmendmentProposal(proposal, { proofs: [{ claim, proof: OLD_PROOF, proofExec: "executed_stale" }] }, {
    headCwd: ".", baseCwd: ".", pinnedHeadSha: "head", currentHeadSha: "head", planShardPaths: new Set(),
    execAtHead: () => "pass", execAtBase: () => "fail",
  });
  assert.ok(!result.ok);
  assert.match(result.refusal.detail, /invariant:/);
});

test("W1-T20761 criterion 4: an amendment entry with no kind line parses and writes as before", () => {
  const proposal = parseProofAmendmentProposal(["PROOF_AMENDMENT:", ...reportEntry(1, CLAIM)].join("\n"));
  assert.deepEqual(proposal, [{ claim: CLAIM, oldProof: OLD_PROOF, newProof: NEW_PROOF }]);
  for (const fields of [[], ["      kind: guard"]]) {
    const result = replaceProofScalar(shard(JSON.stringify(OLD_PROOF), fields), CLAIM, OLD_PROOF, NEW_PROOF);
    assert.equal(result, shard(JSON.stringify(NEW_PROOF), fields));
  }
});

test("W1-T20761 criterion 5: the amended proof scalar is written verbatim and quoted only where a plain scalar cannot hold it", () => {
  const plain = "a$& b$' c$` d$$ e$1 act$";
  for (const [proof, expectedScalar] of [[plain, plain], [`grep: ${plain} in evidence.txt`, JSON.stringify(`grep: ${plain} in evidence.txt`)]]) {
    const result = replaceProofScalar(shard("old-proof"), CLAIM, "old-proof", proof, true);
    assert.equal(result, shard(expectedScalar, ["      kind: guard"]));
    assert.equal(parseTasksFromYaml(result!, "fixture")[0]?.acceptance?.[0]?.proof, proof);
  }
});
