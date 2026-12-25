// W1-T17377. An audit of a refused PR open (docs/audits/merge-base-proof-pass-finding.md) could not name the merge base
// the opener used, because the `pr.open_refused` row did not carry it. These cases drive the real opener over a real git
// history. Only the proof runner's answer is fake.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { EscalateDeps } from "#src/lib/escalate.js";
import {
  openPullRequestChecked, openPullRequestCheckedAsync, PrOpenRefusedError, recordRefusedPrOpen, type OpenPullRequestProofResult,
} from "#src/lib/pr-open.js";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";

type Row = Record<string, unknown>;

const TASK_ID = "W1-T9917377";
const BRANCH = `run-${TASK_ID}-1`;
const PROOF = "grep: marker in note.md";
const STALE: OpenPullRequestProofResult = { status: 5, stdout: "verdict:    executed_stale", stderr: "" };
const FAILED: OpenPullRequestProofResult = { status: 1, stdout: "verdict:    fail", stderr: "" };
const COLLECTED_NOTHING: OpenPullRequestProofResult = { status: 3, stdout: "verdict:    no_match\ncause:      collected-nothing", stderr: "" };

/** A run branch one commit ahead of `origin/main`, whose plan files PROOF. */
function filedBranch(t: TestContext, kind?: "guard"): GitRepo {
  const repo = gitRepo({ kind: "refused-merge-base", scope: t });
  mkdirSync(join(repo.dir, "plan"), { recursive: true });
  writeFileSync(join(repo.dir, "plan", "tasks.yaml"), [
    `- id: ${TASK_ID}`, "  title: fixture", "  repo: remudero", "  type: implement", "  acceptance:",
    "    - claim: the note holds the marker", ...(kind ? [`      kind: ${kind}`] : []), `      proof: "${PROOF}"`, "",
  ].join("\n"));
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "chore: seed");
  build(repo, "marker\n");
  return repo;
}

/** Moves `origin/main` to the current head, then commits one change on top, so the merge base is that head. */
function build(repo: GitRepo, note: string): void {
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  writeFileSync(join(repo.dir, "note.md"), note);
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "feat: change");
}

/** Opens `repo`'s branch with a runner that notes its base, moves `origin/main`, then gives `answer`. */
function refusedOpen(repo: GitRepo, answer: OpenPullRequestProofResult): { err: PrOpenRefusedError; bases: Array<string | undefined> } {
  const bases: Array<string | undefined> = [];
  try {
    openPullRequestChecked("## Summary\n\nfixture\n", BRANCH, repo.dir, "origin/main", (_proof, base) => {
      bases.push(base);
      repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
      return answer;
    });
  } catch (err) {
    assert.ok(err instanceof PrOpenRefusedError, String(err));
    return { err, bases };
  }
  return assert.fail("the open was not refused");
}

/** The `pr.open_refused` row for `err`, and the pages it raised. */
function recorded(err: PrOpenRefusedError, previousRefusal?: Row): { row: Row; pages: string[] } {
  const rows: Row[] = [];
  const pages: string[] = [];
  const issues = { create: (title: string) => (pages.push(title), "https://example.invalid/issues/1"), listOpen: () => [], ensureLabel: () => true };
  recordRefusedPrOpen(err, { taskId: TASK_ID, branch: BRANCH, headSha: "c", contractRevision: "r", previousRefusal },
    (step, extra) => { if (step === "pr.open_refused") rows.push(extra ?? {}); },
    { issues, ledgerPath: join(tmpdir(), "unused-ledger.ndjson"), runId: "r1" } as unknown as EscalateDeps);
  assert.equal(rows.length, 1);
  return { row: rows[0]!, pages };
}

test("W1-T17377 criterion 1: a stale-proof refusal row names the merge base the runner was given", async (t) => {
  const repo = filedBranch(t);
  const evaluated = repo.git("rev-parse", "HEAD~1").trim();
  const { err, bases } = refusedOpen(repo, STALE);
  assert.deepEqual(bases, [evaluated]);
  assert.notEqual(repo.git("merge-base", "HEAD", "origin/main").trim(), evaluated, "the base ref moved before the row is written");
  const { row } = recorded(err);
  assert.equal(row.refusal_class, "stale-proof");
  assert.equal(row.merge_base, evaluated);

  // The daemon's opener runs the proof first, off its loop, and then goes through the same checks.
  build(repo, "marker again\n");
  const daemonBases: Array<string | undefined> = [];
  await assert.rejects(
    openPullRequestCheckedAsync("## Summary\n\nfixture\n", BRANCH, repo.dir, "origin/main", async (_proof, base) => (daemonBases.push(base), STALE)),
    (daemonErr: unknown) => {
      assert.ok(daemonErr instanceof PrOpenRefusedError);
      assert.deepEqual(daemonBases, [repo.git("rev-parse", "HEAD~1").trim()]);
      assert.equal(recorded(daemonErr).row.merge_base, daemonBases[0]);
      return true;
    },
  );
});

test("W1-T17377 criterion 2: a collected-nothing refusal row names the evaluated merge base", (t) => {
  const { err, bases } = refusedOpen(filedBranch(t), COLLECTED_NOTHING);
  const { row } = recorded(err);
  assert.equal(row.refusal_class, "proof-collected-nothing");
  assert.ok(bases[0]);
  assert.equal(row.merge_base, bases[0]);
});

test("W1-T17377 criterion 3: a refused guard proof is head-only and records no merge base", (t) => {
  for (const answer of [FAILED, COLLECTED_NOTHING]) {
    const { err, bases } = refusedOpen(filedBranch(t, "guard"), answer);
    assert.deepEqual(bases, [undefined]);
    const { row } = recorded(err);
    assert.equal(row.proof, PROOF);
    assert.equal("merge_base" in row, false);
  }
});

test("W1-T17377 criterion 4: the refusal row keeps its earlier fields beside the merge base", (t) => {
  const { err } = refusedOpen(filedBranch(t), FAILED);
  const { merge_base: _mergeBase, ...earlier } = recorded(err).row;
  assert.deepEqual(earlier, {
    branch: BRANCH, head_sha: "c", refusal_class: "branch-gap", reason: err.message,
    proof: PROOF, proof_status: 1, proof_output: FAILED.stdout, pre_dispatch_contract_revision: "r",
  });
});

test("W1-T17377 a refusal repeated on a newer merge base still counts as the same refusal", (t) => {
  const repo = filedBranch(t);
  const first = recorded(refusedOpen(repo, FAILED).err);
  assert.deepEqual(first.pages, []);
  build(repo, "marker again\n");
  const second = recorded(refusedOpen(repo, FAILED).err, first.row);
  assert.notEqual(second.row.merge_base, first.row.merge_base);
  assert.equal(second.pages.length, 1, "the second refusal asks for the record's amendment");
});
