import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { parseProposalRegistry } from "#src/lib/inbox.js";
import {
  inboxMechanicalProposalDigest,
  inboxMechanicalTaskDigest,
  inboxSemanticDigest,
  proofDebtPopulationPermit,
  type InboxGardenerTaskFact,
} from "#src/lib/inbox-retirement.js";
import {
  buildMeasurementCadenceRow,
  mintProofDebtProposals,
  runMeasurementCadenceReport,
} from "#src/lib/measurement-cadence.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import type { ProofQueueAuditOffender } from "#src/lib/proof-queue-audit.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const claim = "the symbol exists";
const proof = "grep: missing in src/missing.ts";
const shardPathFor = (taskId: string) => `plan/tasks.d/${taskId}.yaml`;
const offender = (taskId: string): ProofQueueAuditOffender =>
  ({ taskId, criterionIndex: 0, cause: "grep-path-absent", claim, proof });
const taskFact = (id: string): InboxGardenerTaskFact =>
  ({ id, title: `task ${id}`, repo: "remudero", verify: "auto", depends_on: [], acceptance: [{ claim, proof }] });

test("W1-T15025 criterion 1: an unstampable offender is set aside while the valid one mints", (t) => {
  const { dir } = ownedFixtureDir(t, "proof-debt-set-aside");
  const registryPath = join(dir, "proposals.json");
  const taskIds = ["NEW-1a", "W1-T9"];
  const sourcePermit = proofDebtPopulationPermit(taskIds.map(taskFact));

  const result = mintProofDebtProposals(taskIds.map(offender), shardPathFor, registryPath, { sourcePermit });

  assert.deepEqual(result, {
    status: "backlog",
    mintedProposalIds: ["proof-debt:W1-T9"],
    excludedOffenders: ["NEW-1a: task id rejected by mechanicalAskPurpose"],
  });
  const proposals = parseProposalRegistry(readFileSync(registryPath, "utf8"));
  assert.deepEqual(proposals.map((proposal) => proposal.id), result.mintedProposalIds);
});

test("W1-T15025 criterion 2: valid proposals keep their contents, stamps, and ceiling exclusions", (t) => {
  const { dir } = ownedFixtureDir(t, "proof-debt-valid-mint");
  const registryPath = join(dir, "proposals.json");
  const taskIds = ["W1-T20", "W1-T11", "W1-T9a", "W1-T10"];
  const sourcePermit = proofDebtPopulationPermit(taskIds.map(taskFact));
  const orderedMintIds = ["W1-T9a", "W1-T10", "W1-T11"];

  assert.deepEqual(mintProofDebtProposals(taskIds.map(offender), shardPathFor, registryPath, { sourcePermit }), {
    status: "backlog",
    mintedProposalIds: orderedMintIds.map((id) => `proof-debt:${id}`),
    excludedOffenders: ["W1-T20"],
  });
  const proposals = parseProposalRegistry(readFileSync(registryPath, "utf8"));
  assert.deepEqual(proposals, orderedMintIds.map((id) => {
    const proposal = {
      id: `proof-debt:${id}`,
      summary: `proof-debt: ${id} has 1 criterion(s) whose proof cannot resolve against the checkout ` +
        `(rmd proof-queue-audit): criterion 0 (grep-path-absent) — "${claim}".`,
      evidenceAnchors: [{
        description: `${id} criterion 0 (grep-path-absent) still cannot resolve its own proof`,
        pattern: proof,
        path: shardPathFor(id),
      }],
    };
    return {
      ...proposal,
      automaticRetirement: {
        producer: "proof-queue-audit-v1",
        kind: "mechanical-task",
        taskId: id,
        criteriaDigest: inboxSemanticDigest(proposal.evidenceAnchors),
        proposalDigest: inboxMechanicalProposalDigest(proposal),
        taskDigest: inboxMechanicalTaskDigest(taskFact(id)),
      },
    };
  }));
});

test("a proof-debt failure appears on the cadence row and plan reconciliation still lands", (t) => {
  const { dir } = ownedFixtureDir(t, "proof-debt-cadence-error");
  const id = "W1-T9";
  const { tasks } = loadPlanFromYaml(JSON.stringify([{ ...taskFact(id), type: "implement", status: "queued" }]), "fixture");
  const landed: string[] = [];

  const result = runMeasurementCadenceReport({
    cwd: dir,
    stateDir: dir,
    registryPath: join(dir, "proposals.json"),
    gitLog: () => ({ dump: "", ref: "test" }),
    escalate: true,
    proofDebt: {
      tasks,
      pathExists: () => false,
      shardPathFor: () => { throw new Error("proof-debt shard lookup failed"); },
    },
    planReconcile: {
      shards: [{ taskId: id, text: `- id: ${id}\n  title: t\n  status: queued\n` }],
      isCreditedMerged: () => true,
      threshold: 1,
      land: (writes) => { landed.push(...writes.map((write) => write.taskId)); },
    },
  });

  assert.deepEqual(result.proofDebtReport?.offenders, [offender(id)]);
  assert.equal(result.proofDebtMint, undefined);
  assert.equal(buildMeasurementCadenceRow(result).proof_debt_error, "proof-debt shard lookup failed");
  assert.deepEqual(landed, [id]);
});
