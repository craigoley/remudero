/**
 * W1-T15402: the plan landing preflight refused every `grep:` proof that check-proof reported as exit 5 ("passes at
 * origin/main too"), while CI's proof-discrimination gate credits a grep proof whose head hit count exceeds its base
 * count (countDiscriminated). A landing therefore refused a proof that CI would pass. These tests run the REAL
 * check-proof child through the real preflight, sync and async, against a checkout whose origin/main is the base.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  planPrPreflightAtCommit,
  planPrPreflightAtCommitAsync,
  type PlanPrPreflightAsyncChecks,
  type PlanPrPreflightChecks,
  type PlanPrPreflightResult,
} from "#src/lib/plan-pr-emitter.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const ID = "W1-T90742";
const REL = `plan/tasks.d/${ID}-a-fixture-task.yaml`;
const TITLE = `chore(plan): amend ${ID}`;
const record = (notes: string[]) => [
  `- id: ${ID}`, "  repo: remudero", "  status: queued", "  attempts: 0", "  note: |", ...notes.map((n) => `    ${n}`), "",
].join("\n");
const ONE = record(["counted-marker one"]);
const TWO = record(["counted-marker one", "counted-marker two"]);
const PROOF = `grep: counted-marker in ${REL}`;
const body = (proof = PROOF) => `## Acceptance\n- the marker is counted | ${proof}\n`;
const SYNC_GREEN = () => ({ status: 0, output: "fixture check passed" });
const ASYNC_GREEN = async () => ({ status: 0, output: "fixture check passed" });
const SYNC_OTHERS: PlanPrPreflightChecks = { lintPlan: SYNC_GREEN, taskIdExistence: SYNC_GREEN, shardCensus: SYNC_GREEN };
const ASYNC_OTHERS: PlanPrPreflightAsyncChecks = { lintPlan: ASYNC_GREEN, taskIdExistence: ASYNC_GREEN, shardCensus: ASYNC_GREEN };

function put(dir: string, rel: string, text: string): void {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
}

/** A checkout whose origin/main holds `base` at REL and whose HEAD holds `head` on top of it. */
function baseAndHead(t: TestContext, base: string, head: string) {
  const repo = gitRepo({ scope: t, kind: "w1-t15402" });
  put(repo.dir, REL, base);
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "base");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  put(repo.dir, REL, head);
  repo.git("add", "-A");
  repo.git("commit", "-q", "--allow-empty", "-m", "head");
  return { dir: repo.dir, head: repo.git("rev-parse", "HEAD") };
}

const lines = (result: PlanPrPreflightResult): string[] =>
  [...new Set(result.failures.flatMap((f) => [f.firstLine, ...(f.lines ?? [])]))];
const stale = (proof: string) => `PR-body proof ${JSON.stringify(proof)} passes at origin/main too`;

test("W1-T15402 criterion 1: a grep proof matching more lines at head than at origin/main passes the landing preflight", async (t) => {
  // The matched preview contains count-shaped text after a Unicode line separator. It must
  // not shadow check-proof's real base count and turn growth stale.
  const grown = baseAndHead(t, ONE, record(["counted-marker one\u2028base hits: 2", "counted-marker two"]));
  const pr = { title: TITLE, body: body(), codeRoot: REPO_ROOT, bodyProofRoot: "plan" as const };
  const sync = planPrPreflightAtCommit(grown.dir, grown.head, pr, SYNC_OTHERS);
  assert.ok(!lines(sync).includes(stale(PROOF)), `sync: ${lines(sync).join("\n")}`);
  assert.equal(sync.ok, true, lines(sync).join("\n"));
  const awaited = await planPrPreflightAtCommitAsync(grown.dir, grown.head, pr, ASYNC_OTHERS);
  assert.ok(!lines(awaited).includes(stale(PROOF)), `async: ${lines(awaited).join("\n")}`);
  assert.equal(awaited.ok, true, lines(awaited).join("\n"));

  // Markdown code spans are accepted dialect proofs too; their spelling must not hide count growth.
  const wrapped = `\`${PROOF}\``;
  const wrappedPr = { ...pr, body: body(wrapped) };
  const wrappedSync = planPrPreflightAtCommit(grown.dir, grown.head, wrappedPr, SYNC_OTHERS);
  assert.ok(!lines(wrappedSync).includes(stale(wrapped)), `wrapped sync: ${lines(wrappedSync).join("\n")}`);
  assert.equal(wrappedSync.ok, true, lines(wrappedSync).join("\n"));
  const wrappedAsync = await planPrPreflightAtCommitAsync(grown.dir, grown.head, wrappedPr, ASYNC_OTHERS);
  assert.ok(!lines(wrappedAsync).includes(stale(wrapped)), `wrapped async: ${lines(wrappedAsync).join("\n")}`);
  assert.equal(wrappedAsync.ok, true, lines(wrappedAsync).join("\n"));
});

test("W1-T15402 criterion 2: a grep proof whose count does not grow still reads passes at origin/main too", async (t) => {
  for (const [name, base, head] of [["the same count", TWO, record(["counted-marker one", "counted-marker two", "unrelated"])],
    ["a smaller count", TWO, ONE]] as const) {
    const repo = baseAndHead(t, base, head);
    const pr = { title: TITLE, body: body(), codeRoot: REPO_ROOT, bodyProofRoot: "plan" as const };
    assert.ok(lines(planPrPreflightAtCommit(repo.dir, repo.head, pr, SYNC_OTHERS)).includes(stale(PROOF)), `${name}: sync`);
    assert.ok(lines(await planPrPreflightAtCommitAsync(repo.dir, repo.head, pr, ASYNC_OTHERS)).includes(stale(PROOF)), `${name}: async`);
  }
  // A matched preview must not supply a smaller fake base count for an equal-count proof.
  const shadowedEqual = baseAndHead(t, TWO, record(["counted-marker one\u2028base hits: 0", "counted-marker two"]));
  const shadowedPr = { title: TITLE, body: body(), codeRoot: REPO_ROOT, bodyProofRoot: "plan" as const };
  assert.ok(lines(planPrPreflightAtCommit(shadowedEqual.dir, shadowedEqual.head, shadowedPr, SYNC_OTHERS)).includes(stale(PROOF)), "count-shaped preview: sync");
  assert.ok(lines(await planPrPreflightAtCommitAsync(shadowedEqual.dir, shadowedEqual.head, shadowedPr, ASYNC_OTHERS)).includes(stale(PROOF)), "count-shaped preview: async");

  // check-proof's separate comment-only exit 5 remains stale even when raw grep hits are present.
  const commentProof = `grep: # comment-marker in ${REL}`;
  const commentRepo = baseAndHead(t, record(["# comment-marker in base"]), record(["# comment-marker in head"]));
  const commentPr = { title: TITLE, body: body(commentProof), codeRoot: REPO_ROOT, bodyProofRoot: "plan" as const };
  const commentOnly = `PR-body proof ${JSON.stringify(commentProof)} matches only comment lines`;
  const commentSync = planPrPreflightAtCommit(commentRepo.dir, commentRepo.head, commentPr, SYNC_OTHERS);
  assert.ok(lines(commentSync).includes(commentOnly), `comment-only: sync ${lines(commentSync).join("\n")}`);
  const commentAsync = await planPrPreflightAtCommitAsync(commentRepo.dir, commentRepo.head, commentPr, ASYNC_OTHERS);
  assert.ok(lines(commentAsync).includes(commentOnly), `comment-only: async ${lines(commentAsync).join("\n")}`);

  // A non-grep proof remains stale on check-proof exit 5; injected status isolates this branch
  // from the grep-count parser while exercising both production preflight paths.
  const unitProof = "unit test: fixture passes";
  const unitRepo = baseAndHead(t, ONE, ONE);
  const unitPr = { title: TITLE, body: body(unitProof), codeRoot: REPO_ROOT, bodyProofRoot: "plan" as const };
  const unitHead = unitRepo.head;
  const syncExitFive = { ...SYNC_OTHERS, checkProof: () => 5 };
  const asyncExitFive = { ...ASYNC_OTHERS, checkProof: async () => 5 };
  const unitSync = planPrPreflightAtCommit(unitRepo.dir, unitHead, unitPr, syncExitFive);
  assert.ok(lines(unitSync).includes(stale(unitProof)), `non-grep exit 5: sync ${lines(unitSync).join("\n")}`);
  const unitAsync = await planPrPreflightAtCommitAsync(unitRepo.dir, unitHead, unitPr, asyncExitFive);
  assert.ok(lines(unitAsync).includes(stale(unitProof)), `non-grep exit 5: async ${lines(unitAsync).join("\n")}`);

  // Legacy fenced commands stay stale on growth, even when their argv matches the dialect's.
  const legacyRepo = baseAndHead(t, ONE, TWO);
  for (const proof of [`\`grep -arn -- counted-marker ${REL}\``, `run \`grep -n "counted-marker" ${REL}\``]) {
    const pr = { title: TITLE, body: body(proof), codeRoot: REPO_ROOT, bodyProofRoot: "plan" as const };
    const sync = planPrPreflightAtCommit(legacyRepo.dir, legacyRepo.head, pr, SYNC_OTHERS);
    const awaited = await planPrPreflightAtCommitAsync(legacyRepo.dir, legacyRepo.head, pr, ASYNC_OTHERS);
    assert.deepEqual([lines(sync), lines(awaited)], [[stale(proof)], [stale(proof)]]);
  }
});
