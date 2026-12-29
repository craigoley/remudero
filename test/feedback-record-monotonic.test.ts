// test/feedback-record-monotonic.test.ts — W1-T3561.
//
// THE DEFECT. `landPending`'s `localUnlanded()` staged a record by blob INEQUALITY alone
// (`remoteSha !== localSha`) — "mine differs, therefore mine wins", with no notion of which copy
// was further along the §7B status lifecycle. Measured, not guessed: PR #5382 merged
// `fb-1789282068794-2f0b7d` at `status: grilling`; feedback-landing PR #5383 then landed a STALE
// local copy back over it, resetting the entry to `status: new` and breaking `POST /v1/feedback`'s
// `replyTo` route (it requires the target sit at `grilling`). `landContent`'s sibling check
// (`remoteSha === blobSha`) has the exact same hole.
//
// THIS FILE proves the fix two ways: (1) `mergeFeedbackRecord` (feedback-record-merge.ts) is
// exhaustively tested as a pure table over the six §7B statuses — no git, no fixture, just two
// byte strings; (2) both real writers (`landPending`'s disk scan, `landContent`'s console-decision
// sibling `landFeedbackStatusContent`) are driven end to end against a real local git remote (no
// network anywhere, only `gh` faked) to prove the predicate is actually WIRED, not just correct in
// isolation.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { pathToFileURL } from "node:url";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { queuedFeedbackDir } from "#src/lib/feedback-landing.js";
import { prepareEvidenceRecordContext } from "#src/lib/evidence-coverage-record-context.js";
import { buildEvidenceRevision } from "#src/lib/feedback-evidence-revision.js";
import { FEEDBACK_STATUSES, type FeedbackStatus } from "../src/lib/feedback.js";
import { mergeFeedbackRecord } from "../src/lib/feedback-record-merge.js";
import { LANDING_BRANCH, landFeedback, landFeedbackStatusContent, sweepFeedbackLanding } from "../src/lib/feedback-landing.js";
import { withLiveWritesAllowed } from "../src/lib/live-write-guard.js";
import { gitRepo } from "./helpers/git-repo.js";

// ── Section 1: mergeFeedbackRecord — a pure table over the six §7B statuses ─────────────────

/** A minimal, schema-shaped `plan/feedback/<id>.yaml` entry, serialized exactly the way
 *  `feedback.ts`'s `stringifyYaml(entry)` would. Extra fields are OPTIONAL history metadata. */
function entryYaml(fields: { status: FeedbackStatus; id?: string; raw?: string } & Record<string, unknown>): string {
  const { status, id = "fb-test", raw = "fixture text", ...rest } = fields;
  return stringifyYaml({
    id,
    ts: "2026-01-01T00:00:00.000Z",
    raw,
    attachments: [],
    origin: "cli",
    status,
    proposal_pr: null,
    ...rest,
  });
}

test("mergeFeedbackRecord: over all 36 (upstream, local) status pairs, a local rank EARLIER than upstream's is refused, never anything else", () => {
  for (const upstreamStatus of FEEDBACK_STATUSES) {
    for (const localStatus of FEEDBACK_STATUSES) {
      const upstreamRank = FEEDBACK_STATUSES.indexOf(upstreamStatus);
      const localRank = FEEDBACK_STATUSES.indexOf(localStatus);
      const decision = mergeFeedbackRecord(entryYaml({ status: upstreamStatus }), entryYaml({ status: localStatus }));
      if (localRank < upstreamRank) {
        assert.equal(
          decision.kind,
          "refuse",
          `upstream=${upstreamStatus} local=${localStatus}: a local status earlier in the §7B lifecycle must be refused, got ${decision.kind}`,
        );
        assert.match(decision.kind === "refuse" ? decision.reason : "", /earlier/i);
      } else {
        assert.notEqual(
          decision.kind,
          "refuse",
          `upstream=${upstreamStatus} local=${localStatus}: a local status AT or AFTER upstream's must never be refused, got refuse`,
        );
      }
    }
  }
});

test("W1-T19950 criterion 1: a recapture after retirement #n over upstream's retirement #n is take-local", () => {
  const upstream = entryYaml({ status: "rejected", settled_reason: "below the capture floor (retirement #12)", thread_id: "thread-1" });
  const local = entryYaml({ status: "new", settled_reason: "alert rose into the capture floor (after retirement #12)" });
  const decision = mergeFeedbackRecord(upstream, local);
  assert.ok(decision.kind === "take-local", JSON.stringify(decision));
  assert.ok(decision.content);
  assert.deepEqual(parseYaml(decision.content), { ...parseYaml(local), thread_id: "thread-1" });
});

test("W1-T19950 criterion 2: a recapture after retirement #n over a different retirement number is refused", () => {
  const upstream = entryYaml({ status: "rejected", settled_reason: "below the capture floor (retirement #13)" });
  const local = entryYaml({ status: "new", settled_reason: "alert rose into the capture floor (after retirement #12)" });
  assert.equal(mergeFeedbackRecord(upstream, local).kind, "refuse");
});

test("W1-T19950 criterion 3: a backward pair without retirement numbers is refused for every status pair", () => {
  for (const [upstreamRank, upstreamStatus] of FEEDBACK_STATUSES.entries()) {
    for (const [localRank, localStatus] of FEEDBACK_STATUSES.entries()) {
      const upstream = entryYaml({ status: upstreamStatus });
      const local = entryYaml({ status: localStatus, raw: "local text" });
      assert.equal(mergeFeedbackRecord(upstream, local).kind === "refuse", localRank < upstreamRank,
        `upstream=${upstreamStatus} local=${localStatus}`);
    }
  }
});

test("W1-T19950 criterion 4: a human rejection with no below-floor reason is refused against a new copy", () => {
  const upstream = entryYaml({ status: "rejected" });
  const local = entryYaml({ status: "new", settled_reason: "alert rose into the capture floor (after retirement #12)" });
  assert.equal(mergeFeedbackRecord(upstream, local).kind, "refuse");
});

test("W1-T19950 criterion 5: an unnumbered legacy below-floor rejection is refused against a numbered recapture", () => {
  const upstream = entryYaml({ status: "rejected", settled_reason: "below the capture floor" });
  const local = entryYaml({ status: "new", settled_reason: "alert rose into the capture floor (after retirement #12)" });
  assert.equal(mergeFeedbackRecord(upstream, local).kind, "refuse");
});

test("W1-T19950 criterion 6: the numbered reason helpers render the strings the carve-out matches", async () => {
  const { belowFloorRetirementReason, recaptureReason } = await import("../src/lib/feedback-record-merge.js");
  assert.equal(belowFloorRetirementReason(12), "below the capture floor (retirement #12)");
  assert.equal(recaptureReason(12), "alert rose into the capture floor (after retirement #12)");
});

test("mergeFeedbackRecord: a strictly later local status (new -> grilling) is take-local, exactly as before this task", () => {
  const decision = mergeFeedbackRecord(entryYaml({ status: "new" }), entryYaml({ status: "grilling" }));
  assert.deepEqual(decision, { kind: "take-local" });
});

test("mergeFeedbackRecord: no upstream record at all is take-local trivially — a brand-new capture", () => {
  const decision = mergeFeedbackRecord(undefined, entryYaml({ status: "new" }));
  assert.deepEqual(decision, { kind: "take-local" });
});

test("mergeFeedbackRecord: byte-identical copies are keep-upstream — nothing to gain by re-staging", () => {
  const bytes = entryYaml({ status: "proposed" });
  const decision = mergeFeedbackRecord(bytes, bytes);
  assert.deepEqual(decision, { kind: "keep-upstream" });
});

test("mergeFeedbackRecord: same rank, upstream carries transition metadata the local copy lacks -> refused, naming the field", () => {
  const upstream = entryYaml({ status: "answered", answered_by: "fb-reply-1", reply_to: null });
  const local = entryYaml({ status: "answered" }); // no answered_by at all
  const decision = mergeFeedbackRecord(upstream, local);
  assert.equal(decision.kind, "refuse");
  assert.match(decision.kind === "refuse" ? decision.reason : "", /answered_by/);
});

test("mergeFeedbackRecord: same rank, LOCAL carries metadata upstream lacks -> take-local (the tie-break is explicit, not \"whichever ran last\")", () => {
  const upstream = entryYaml({ status: "proposed" });
  const local = entryYaml({ status: "proposed", summary: { headline: "h", what_happened: "w", decision: "d", options: [] } });
  const decision = mergeFeedbackRecord(upstream, local);
  assert.deepEqual(decision, { kind: "take-local" });
});

test("mergeFeedbackRecord: same rank, neither side ahead on history fields -> keep-upstream (stable, not left to caller order)", () => {
  const upstream = entryYaml({ status: "proposed", raw: "upstream's own raw text" });
  const local = entryYaml({ status: "proposed", raw: "a locally-edited raw text" });
  const decision = mergeFeedbackRecord(upstream, local);
  assert.deepEqual(decision, { kind: "keep-upstream" });
});

test("mergeFeedbackRecord: unparseable YAML on either side refuses rather than guessing a winner", () => {
  const valid = entryYaml({ status: "new" });
  assert.equal(mergeFeedbackRecord(valid, "not: [valid yaml").kind, "refuse");
  assert.equal(mergeFeedbackRecord("not: [valid yaml", valid).kind, "refuse");
});

test("mergeFeedbackRecord: a missing/unrecognised status on either side refuses — never orders against ts (the falsifier's own trap)", () => {
  // The falsifier explicitly forbids ordering off `ts` (capture time, never moves on a status
  // transition) — an entry with no recognisable status must refuse, not silently fall back to it.
  const decision = mergeFeedbackRecord("id: fb-x\nts: '2020-01-01T00:00:00.000Z'\n", "id: fb-x\nts: '2026-01-01T00:00:00.000Z'\n");
  assert.equal(decision.kind, "refuse");
});

// ── Section 2: the real writers, end to end — no stub over either mergeFeedbackRecord OR the ──
// ── git/gh plumbing; only `gh` is faked, exactly like every other feedback-landing*.test.ts. ──

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
};

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env: GIT_ENV });
}

/** A fake `gh` — no real GitHub call anywhere; tracks every invocation for assertions. */
function fakeGh(prUrl: string) {
  const calls: string[][] = [];
  let createCount = 0;
  const gh = (args: string[]): string => {
    calls.push(args);
    if (args[0] === "pr" && args[1] === "list") {
      return createCount > 0 ? JSON.stringify([{ url: prUrl }]) : JSON.stringify([]);
    }
    if (args[0] === "pr" && args[1] === "create") {
      createCount++;
      return `Creating pull request for ${LANDING_BRANCH} into main in o/r\n${prUrl}\n`;
    }
    if (args[0] === "pr" && args[1] === "merge") return "";
    throw new Error(`unexpected gh call in test fixture: ${JSON.stringify(args)}`);
  };
  return { gh, calls, createCount: () => createCount };
}

/** Fast-forward the bare origin's `main` to the landing branch's current tip — the same
 *  `simulateMerge` shape test/feedback-landing.test.ts already established, standing in for the
 *  gate actually merging the landing PR. */
function simulateMerge(bareOrigin: string): void {
  execFileSync("git", ["--git-dir", bareOrigin, "update-ref", "refs/heads/main", `refs/heads/${LANDING_BRANCH}`]);
}

function writeEntry(root: string, id: string, fields: Parameters<typeof entryYaml>[0]): void {
  mkdirSync(join(root, "plan", "feedback"), { recursive: true });
  writeFileSync(join(root, "plan", "feedback", `${id}.yaml`), entryYaml({ id, ...fields }));
}

function readOnBranch(bareOrigin: string, branch: string, relPath: string): string {
  return execFileSync("git", ["--git-dir", bareOrigin, "show", `${branch}:${relPath}`], { encoding: "utf8" });
}

// ── Acceptance criterion 2 (and 1, 3, 4): source A at new, source B advances to grilling and ──
// ── lands, A's later attempt is refused, origin keeps grilling + its metadata, nothing arms. ──

test("W1-T3561: source A stuck at `new` cannot overwrite origin/main once source B has landed it at `grilling` with reply metadata — refused, reported, never armed", () => {
  const bareOrigin = gitRepo({ bare: true, kind: "monotonic-origin" });
  const seed = gitRepo({ kind: "monotonic-seed" });
  writeFileSync(join(seed.dir, "README.md"), "seed\n");
  seed.git("add", "-A");
  seed.git("commit", "--quiet", "-m", "chore: seed");
  seed.addRemote("origin", bareOrigin.dir);
  seed.git("push", "--quiet", "origin", "main");

  const id = "fb-1789300000000-regress";
  const rootA = gitRepo({ cloneFrom: bareOrigin.dir, kind: "monotonic-root-a" });
  writeEntry(rootA.dir, id, { status: "new" });

  // A lands its brand-new capture first — nothing upstream yet, take-local trivially.
  const { gh: ghA } = fakeGh("https://github.com/o/r/pull/601");
  const a1 = withLiveWritesAllowed(() => landFeedback(rootA.dir, { gh: ghA }));
  assert.equal(a1.landed, true, "sanity: A's own fresh capture lands normally");
  simulateMerge(bareOrigin.dir); // the gate merges — origin/main now really holds `status: new`

  // B clones the now-advanced origin/main (so its local copy of the SAME record starts at `new`,
  // matching upstream) and advances it to `grilling` with reply-thread metadata attached — the
  // exact shape PR #5382/#5383 lost.
  const rootB = gitRepo({ cloneFrom: bareOrigin.dir, kind: "monotonic-root-b" });
  writeEntry(rootB.dir, id, { status: "grilling", thread_id: "thread-42" });
  const { gh: ghB } = fakeGh("https://github.com/o/r/pull/602");
  const b1 = withLiveWritesAllowed(() => landFeedback(rootB.dir, { gh: ghB }));
  assert.equal(b1.landed, true, "sanity: B's genuine advance lands normally");
  simulateMerge(bareOrigin.dir); // origin/main now really holds `status: grilling` + thread_id

  assert.match(readOnBranch(bareOrigin.dir, "main", `plan/feedback/${id}.yaml`), /status: grilling/);

  // A NEVER updated its own local copy — it is still sitting at `new` on disk, exactly the
  // "stale local copy" the rationale measures. A later poll/capture on A's host attempts to land
  // that same stale file again.
  const branchTipBeforeA2 = execFileSync("git", ["--git-dir", bareOrigin.dir, "rev-parse", `refs/heads/${LANDING_BRANCH}`], {
    encoding: "utf8",
  }).trim();
  const { gh: ghA2, calls: ghA2Calls } = fakeGh("https://github.com/o/r/pull/603");
  const a2 = withLiveWritesAllowed(() => landFeedback(rootA.dir, { gh: ghA2 }));

  // Criterion 1 & 2: refused, not merged — origin/main still holds `grilling` and its metadata.
  assert.equal(a2.landed, false, "A's stale, backward-moving landing must not be reported as landed");
  const onMain = readOnBranch(bareOrigin.dir, "main", `plan/feedback/${id}.yaml`);
  assert.match(onMain, /status: grilling/, "origin/main must still hold `grilling` after A's refused attempt");
  assert.match(onMain, /thread_id: thread-42/, "the reply-thread metadata B's landing attached must survive A's refused attempt");

  // Criterion 3: the refusal is reported on the RESULT, never swallowed.
  assert.ok(a2.refused && a2.refused.length === 1, `expected exactly one refused record, got: ${JSON.stringify(a2.refused)}`);
  assert.equal(a2.refused![0].path, `plan/feedback/${id}.yaml`);
  assert.match(a2.refused![0].reason, /earlier/i);

  // Criterion 4: nothing about A's refused attempt ever reached `gh` at all — no `pr create`, no
  // `pr merge`, and the landing branch's tip did not move (it can never be re-armed on this tree).
  assert.equal(ghA2Calls.length, 0, "a wholly-refused landing must never even ask gh anything");
  const branchTipAfterA2 = execFileSync("git", ["--git-dir", bareOrigin.dir, "rev-parse", `refs/heads/${LANDING_BRANCH}`], {
    encoding: "utf8",
  }).trim();
  assert.equal(branchTipAfterA2, branchTipBeforeA2, "the landing branch must not move on a wholly-refused attempt");
});

// ── Acceptance criterion 5: a genuinely newer local record still lands exactly as before ─────

test("W1-T3561: a genuinely newer local record (new -> grilling, same root) still lands exactly as it did before this task", () => {
  const bareOrigin = gitRepo({ bare: true, kind: "monotonic-fwd-origin" });
  const seed = gitRepo({ kind: "monotonic-fwd-seed" });
  writeFileSync(join(seed.dir, "README.md"), "seed\n");
  seed.git("add", "-A");
  seed.git("commit", "--quiet", "-m", "chore: seed");
  seed.addRemote("origin", bareOrigin.dir);
  seed.git("push", "--quiet", "origin", "main");

  const id = "fb-1789300000001-advance";
  const root = gitRepo({ cloneFrom: bareOrigin.dir, kind: "monotonic-fwd-root" });
  writeEntry(root.dir, id, { status: "new" });

  const { gh: gh1 } = fakeGh("https://github.com/o/r/pull/604");
  const first = withLiveWritesAllowed(() => landFeedback(root.dir, { gh: gh1 }));
  assert.equal(first.landed, true);
  simulateMerge(bareOrigin.dir);

  // The SAME root now genuinely advances its own record.
  writeEntry(root.dir, id, { status: "grilling" });
  const { gh: gh2, createCount } = fakeGh("https://github.com/o/r/pull/605");
  const second = withLiveWritesAllowed(() => landFeedback(root.dir, { gh: gh2 }));

  assert.equal(second.landed, true, "a genuine advance must still land");
  assert.equal(second.refused, undefined, "a genuine advance is never reported as refused");
  assert.equal(createCount(), 1, "the advance opened its own landing PR normally");
  simulateMerge(bareOrigin.dir);
  assert.match(readOnBranch(bareOrigin.dir, "main", `plan/feedback/${id}.yaml`), /status: grilling/);
});

// ── Acceptance criterion 6: the console decision write path (landFeedbackStatusContent) obeys ──
// ── the SAME predicate as the disk-scanning path, not a separate, unguarded inequality check. ──

test("W1-T3561: landFeedbackStatusContent (the console POST /v1/feedback/decision path) refuses a regressing write the same way landPending does", () => {
  const bareOrigin = gitRepo({ bare: true, kind: "monotonic-console-origin" });
  const seed = gitRepo({ kind: "monotonic-console-seed" });
  const id = "fb-1789300000002-console";
  mkdirSync(join(seed.dir, "plan", "feedback"), { recursive: true });
  writeFileSync(join(seed.dir, "plan", "feedback", `${id}.yaml`), entryYaml({ id, status: "grilling" }));
  seed.git("add", "-A");
  seed.git("commit", "--quiet", "-m", "chore: seed a grilling entry");
  seed.addRemote("origin", bareOrigin.dir);
  seed.git("push", "--quiet", "origin", "main");

  const root = gitRepo({ cloneFrom: bareOrigin.dir, kind: "monotonic-console-root" });

  // The console attempts to write this SAME record back at `new` — the exact regression shape
  // `landContent`'s old `remoteSha === blobSha` check could not see (the blobs plainly differ).
  const { gh, calls } = fakeGh("https://github.com/o/r/pull/606");
  const relPath = `plan/feedback/${id}.yaml`;
  const result = withLiveWritesAllowed(() =>
    landFeedbackStatusContent(root.dir, relPath, entryYaml({ id, status: "new" }), { gh }),
  );

  assert.equal(result.landed, false, "a regressing console write must not be reported as landed");
  assert.ok(result.refused && result.refused.length === 1, `expected one refused record, got: ${JSON.stringify(result.refused)}`);
  assert.equal(result.refused![0].path, relPath);
  assert.equal(calls.length, 0, "a wholly-refused console write must never reach gh");
  assert.match(readOnBranch(bareOrigin.dir, "main", relPath), /status: grilling/, "origin/main is untouched by the refused write");

  // The FORWARD case through the exact same call still works — proposed -> accepted, same as
  // test/feedback-landing.test.ts's own W1-T191 acceptance 5 coverage, pinned here too so this
  // file's own regression lock does not accidentally block every console write.
  const id2 = "fb-1789300000003-console-fwd";
  const seed2 = gitRepo({ kind: "monotonic-console-seed-fwd" });
  const bareOrigin2 = gitRepo({ bare: true, kind: "monotonic-console-origin-fwd" });
  mkdirSync(join(seed2.dir, "plan", "feedback"), { recursive: true });
  writeFileSync(join(seed2.dir, "plan", "feedback", `${id2}.yaml`), entryYaml({ id: id2, status: "proposed" }));
  seed2.git("add", "-A");
  seed2.git("commit", "--quiet", "-m", "chore: seed a proposed entry");
  seed2.addRemote("origin", bareOrigin2.dir);
  seed2.git("push", "--quiet", "origin", "main");
  const root2 = gitRepo({ cloneFrom: bareOrigin2.dir, kind: "monotonic-console-root-fwd" });
  const { gh: gh2 } = fakeGh("https://github.com/o/r/pull/607");
  const relPath2 = `plan/feedback/${id2}.yaml`;
  const forward = withLiveWritesAllowed(() =>
    landFeedbackStatusContent(root2.dir, relPath2, entryYaml({ id: id2, status: "accepted" }), { gh: gh2 }),
  );
  assert.equal(forward.landed, true, "a forward console write must still land normally");
  assert.equal(forward.refused, undefined);
  assert.match(readOnBranch(bareOrigin2.dir, LANDING_BRANCH, relPath2), /status: accepted/);
});

// ── Acceptance criterion 3, the OTHER half: the LEDGER line names the refusal too ────────────

test("W1-T3561: sweepFeedbackLanding's own ledger line (feedback.landing_sweep) names a refused record, never just a quiet zero", () => {
  const bareOrigin = gitRepo({ bare: true, kind: "monotonic-ledger-origin" });
  const seed = gitRepo({ kind: "monotonic-ledger-seed" });
  const id = "fb-1789300000004-ledger";
  mkdirSync(join(seed.dir, "plan", "feedback"), { recursive: true });
  writeFileSync(join(seed.dir, "plan", "feedback", `${id}.yaml`), entryYaml({ id, status: "proposed" }));
  seed.git("add", "-A");
  seed.git("commit", "--quiet", "-m", "chore: seed a proposed entry");
  seed.addRemote("origin", bareOrigin.dir);
  seed.git("push", "--quiet", "origin", "main");

  const root = gitRepo({ cloneFrom: bareOrigin.dir, kind: "monotonic-ledger-root" });
  writeEntry(root.dir, id, { status: "new" }); // stale local copy, behind upstream's `proposed`

  const lines: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const { gh, calls } = fakeGh("https://github.com/o/r/pull/608");
  const result = withLiveWritesAllowed(() =>
    sweepFeedbackLanding(root.dir, { gh, log: (step, extra) => lines.push({ step, extra }) }),
  );

  assert.equal(result.landed, false);
  assert.equal(calls.length, 0, "a wholly-refused sweep pass must never reach gh");
  const line = lines.find((l) => l.step === "feedback.landing_sweep");
  assert.ok(line, "the sweep must still ledger a line even when nothing landed");
  assert.equal(line?.extra?.pushed, false);
  const refused = line?.extra?.refused as Array<{ path: string; reason: string }> | undefined;
  assert.ok(refused && refused.length === 1, `expected the ledger line to name the refused record, got: ${JSON.stringify(line?.extra)}`);
  assert.equal(refused![0].path, `plan/feedback/${id}.yaml`);
  assert.match(refused![0].reason, /earlier/i);
});

// ── decideFeedbackStage's own defensive arm: an upstream blob that resolves at `rev-parse` but ──
// ── fails to read at `cat-file -p` (race, corrupt object, shallow clone) refuses rather than ──
// ── guessing a winner — the same posture as unparseable YAML, never a thrown exception. ─────────

/** Wraps a real `git` (same shape as `defaultGit`, feedback-landing.ts) but forces the ONE
 *  `cat-file -p <sha>` call {@link decideFeedbackStage} makes to fail, standing in for a transient
 *  read failure on an upstream blob that `rev-parse` itself already resolved successfully. */
function gitWithUnreadableUpstreamBlob(root: string): (args: string[], opts?: { env?: NodeJS.ProcessEnv }) => string {
  return (args, opts) => {
    if (args[0] === "cat-file" && args[1] === "-p") {
      throw new Error(`simulated: object ${args[2]} unreadable`);
    }
    return execFileSync("git", ["-C", root, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: opts?.env ?? process.env,
    });
  };
}

test("W1-T3561: an upstream blob that fails to read (not merely absent) refuses rather than guessing a winner", () => {
  const bareOrigin = gitRepo({ bare: true, kind: "monotonic-unreadable-origin" });
  const seed = gitRepo({ kind: "monotonic-unreadable-seed" });
  const id = "fb-1789300000005-unreadable";
  mkdirSync(join(seed.dir, "plan", "feedback"), { recursive: true });
  writeFileSync(join(seed.dir, "plan", "feedback", `${id}.yaml`), entryYaml({ id, status: "proposed" }));
  seed.git("add", "-A");
  seed.git("commit", "--quiet", "-m", "chore: seed a proposed entry");
  seed.addRemote("origin", bareOrigin.dir);
  seed.git("push", "--quiet", "origin", "main");

  const root = gitRepo({ cloneFrom: bareOrigin.dir, kind: "monotonic-unreadable-root" });
  writeEntry(root.dir, id, { status: "new" }); // differs from upstream's bytes either way

  const { gh, calls } = fakeGh("https://github.com/o/r/pull/609");
  const result = withLiveWritesAllowed(() => landFeedback(root.dir, { gh, git: gitWithUnreadableUpstreamBlob(root.dir) }));

  assert.equal(result.landed, false, "an unreadable upstream blob must never be reported as landed");
  assert.ok(result.refused && result.refused.length === 1, `expected one refused record, got: ${JSON.stringify(result.refused)}`);
  assert.equal(result.refused![0].path, `plan/feedback/${id}.yaml`);
  assert.match(result.refused![0].reason, /unreadable/i);
  assert.equal(calls.length, 0, "a read failure must never reach gh either");
  assert.match(readOnBranch(bareOrigin.dir, "main", `plan/feedback/${id}.yaml`), /status: proposed/, "origin/main is untouched");
});

function coverageSource(t: TestContext) {
  const origin = gitRepo({ bare: true, scope: t });
  const seed = gitRepo({ scope: t });
  const id = "evidence-coverage-containment-served-model", rel = `plan/feedback/${id}.yaml`;
  mkdirSync(join(seed.dir, "plan", "tasks.d"), { recursive: true });
  writeFileSync(join(seed.dir, "plan", "tasks.yaml"), "[]\n");
  writeFileSync(join(seed.dir, "plan", "tasks.d", ".gitkeep"), "");
  writeEntry(seed.dir, id, { status: "rejected", raw: "human context\nCoverage: 49/61 joined worker calls (80.3%)\nhuman closing rationale",
    proposal_pr: "https://github.com/o/r/pull/10976", summary: { decision: "preserve" } });
  seed.git("add", "plan");
  seed.git("commit", "-qm", "chore: seed complete coverage source");
  seed.addRemote("origin", origin.dir);
  seed.git("push", "-q", "origin", "main");
  const root = gitRepo({ cloneFrom: origin.dir, scope: t });
  const ctx = prepareEvidenceRecordContext(root.dir);
  const now = Date.now(), at = new Date(now).toISOString(), since = new Date(now - 7 * 86_400_000).toISOString();
  const revision = buildEvidenceRevision({ version: 1, mainSha: ctx.mainSha, expectedPlan: ctx.expectedPlan,
    expectedRecord: ctx.records.get(rel)!, closure: ctx.closure(id, "rejected", "https://github.com/o/r/pull/10976"),
    measurement: { lane: "containment", field: "servedModel", observed: 51, denominator: 100, floor: 0.9,
      at, since, line: "Coverage: 51/100 joined worker calls (51.0%) in the trailing 7-day window; below floor." } });
  const publish = () => { seed.git("add", "plan"); seed.git("commit", "-qm", "chore: concurrent source change"); seed.git("push", "-q", "origin", "main"); };
  return { origin, seed, root, id, rel, revision, publish, at };
}

test("private coverage production: the registered pass joins the real ledger to exact-main reopening and queues its evidence", async (t) => {
  const f = coverageSource(t);
  const inbox = join(f.root.dir, "inbox"), state = join(inbox, "state");
  mkdirSync(state, { recursive: true });
  const rows = Array.from({ length: 100 }, (_, i) => [
    { ts: f.at, step: "worker.assignment", lane: "containment", worker_assignment: { id: `call-${i}`, selected: { provider: "anthropic", model: "claude" } } },
    { ts: f.at, step: "worker.attempt", selection_assignment_id: `call-${i}`, success: true, served_model: i < 51 ? "claude" : null,
      tokens: { input: 1, output: 1 }, billing_mode: "api", total_cost_usd: 0.01 },
  ]).flat();
  writeFileSync(join(state, "ledger.ndjson"), rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  writeEntry(f.root.dir, f.id, { status: "grilling", raw: "stale served checkout" });
  const ctx = { config: { root: inbox, claudeBin: "/bin/true" }, repoRoot: f.root.dir, owner: "o", repo: "r" };
  const output = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
    `const { buildRegisteredGarden } = await import(process.argv[1]);
     const ctx = JSON.parse(process.argv[2]);
     ctx.log = (step, extra) => console.log(JSON.stringify({step, extra}));
     ctx.raiseDuplicate = () => "";
     const pass = await buildRegisteredGarden("evidence-coverage", ctx);
     await pass();`, pathToFileURL(join(REPO_ROOT, "src", "run-task.ts")).href, JSON.stringify(ctx)],
    { cwd: REPO_ROOT, encoding: "utf8" });
  const pending = join(queuedFeedbackDir(inbox), `${f.id}.yaml`);
  assert.ok(existsSync(pending), `the pass queued nothing; it logged: ${output}`);
  const queued = parseYaml(readFileSync(pending, "utf8"));
  assert.equal(queued.status, "new", output);
  assert.match(queued.raw, /Coverage: 51\/100 joined worker calls \(51.0%\)/);
  assert.match(queued.raw, /overrides rejected closed by .*10976/);
  assert.match(queued.raw, /human closing rationale/);
  assert.deepEqual(queued.summary, { decision: "preserve" });
  assert.equal(queued.evidence_coverage_revision.mainSha, f.root.git("rev-parse", "origin/main"));
  assert.equal(parseYaml(readFileSync(join(f.root.dir, f.rel), "utf8")).raw, "stale served checkout");
  const { gh: api, calls } = fakeGh("https://github.com/o/r/pull/6080");
  const landed = withLiveWritesAllowed(() => sweepFeedbackLanding(f.root.dir, { stateRoot: inbox, gh: api }));
  assert.equal(landed.landed, true, JSON.stringify(landed));
  assert.ok(calls.some((args) => args[1] === "create"));
  assert.ok(!calls.some((args) => args[1] === "merge"));
  const record = parseYaml(readOnBranch(f.origin.dir, LANDING_BRANCH, f.rel));
  assert.equal(record.status, "new");
  assert.match(record.raw, /51.0%/);
  assert.equal(record.evidence_coverage_last_reopened, "51.0");
});

test("private coverage landing: either plan source moving or concurrent record edits refuses both actual writers", (t) => {
  for (const change of ["monolith", "shards", "human", "deletion"] as const) {
    for (const writer of ["disk", "content"] as const) {
      const f = coverageSource(t);
      if (change === "monolith") writeFileSync(join(f.seed.dir, "plan", "tasks.yaml"), "# concurrent plan change\n[]\n");
      if (change === "shards") writeFileSync(join(f.seed.dir, "plan", "tasks.d", "new.yaml"), "[]\n");
      if (change === "human") writeEntry(f.seed.dir, f.id, { status: "rejected", raw: "concurrent human evidence" });
      if (change === "deletion") rmSync(join(f.seed.dir, f.rel));
      f.publish();
      const { gh: api, calls } = fakeGh("https://github.com/o/r/pull/6081");
      if (writer === "disk") writeFileSync(join(f.root.dir, f.rel), f.revision);
      const result = withLiveWritesAllowed(() => writer === "disk" ? landFeedback(f.root.dir, { gh: api })
        : landFeedbackStatusContent(f.root.dir, f.rel, f.revision, { gh: api }));
      assert.equal(result.landed, false, `${change}/${writer}: ${JSON.stringify(result)}`);
      assert.ok(result.refused?.some((row) => row.path === f.rel), `${change}/${writer}: ${JSON.stringify(result)}`);
      assert.match(result.refused![0].reason, /plan-source drift|concurrent record edits|record deleted/);
      assert.equal(calls.length, 0, `${change}/${writer} never reaches PR creation`);
    }
  }
});

test("private coverage carry: a pending revision is revalidated even when only the plan moved", (t) => {
  for (const change of ["monolith", "shards", "human", "deletion"] as const) {
    const f = coverageSource(t);
    const { gh: api } = fakeGh("https://github.com/o/r/pull/6082");
    const first = withLiveWritesAllowed(() => landFeedbackStatusContent(f.root.dir, f.rel, f.revision, { gh: api }));
    assert.equal(first.landed, true, JSON.stringify(first));
    if (change === "monolith") writeFileSync(join(f.seed.dir, "plan", "tasks.yaml"), "# changed\n[]\n");
    if (change === "shards") writeFileSync(join(f.seed.dir, "plan", "tasks.d", "new.yaml"), "[]\n");
    if (change === "human") writeEntry(f.seed.dir, f.id, { status: "rejected", raw: "concurrent history" });
    if (change === "deletion") rmSync(join(f.seed.dir, f.rel));
    f.publish();
    const sibling = "plan/feedback/fb-sibling.yaml";
    const result = withLiveWritesAllowed(() => landFeedbackStatusContent(f.root.dir, sibling, entryYaml({ id: "fb-sibling", status: "new" }), { gh: api }));
    assert.ok(result.refused?.some((row) => row.path === f.rel), JSON.stringify(result));
    const tree = f.origin.git("ls-tree", "-r", LANDING_BRANCH, "--", f.rel);
    if (change === "deletion") assert.equal(tree, "");
    else assert.equal(parseYaml(readOnBranch(f.origin.dir, LANDING_BRANCH, f.rel)).status, "rejected");
  }
});


test("coverage revisions cannot replace canonical plan pins with lookalike paths", async t => {
  for (const source of ["monolith", "shards"] as const) for (const writer of ["disk", "content"] as const) {
    await t.test(`${source}/${writer}`, t => {
      const good = coverageSource(t);
      const positive = fakeGh("https://github.com/o/r/pull/6090");
      if (writer === "disk") writeFileSync(join(good.root.dir, good.rel), good.revision);
      const accepted = withLiveWritesAllowed(() => writer === "disk"
        ? landFeedback(good.root.dir, { gh: positive.gh })
        : landFeedbackStatusContent(good.root.dir, good.rel, good.revision, { gh: positive.gh }));
      assert.equal(accepted.landed, true, "the actual writer accepts the complete canonical context");
      assert.ok(positive.calls.some(args => args[1] === "create"));

      const f = coverageSource(t);
      const canonical = source === "monolith" ? "plan/tasks.yaml" : "plan/tasks.d";
      const lookalike = source === "monolith" ? "plan/not-the-plan/tasks.yaml" : "elsewhere/tasks.d";
      if (source === "monolith") {
        mkdirSync(join(f.seed.dir, "plan", "not-the-plan"), { recursive: true });
        writeFileSync(join(f.seed.dir, lookalike), readOnBranch(f.origin.dir, "main", canonical));
        f.publish();
      }
      const ctx = prepareEvidenceRecordContext(f.root.dir);
      const revision = parseYaml(f.revision).evidence_coverage_revision;
      const expectedPlan = { ...ctx.expectedPlan };
      const priorCanonical = expectedPlan[canonical];
      assert.ok(priorCanonical);
      delete expectedPlan[canonical];
      expectedPlan[lookalike] = source === "monolith" ? priorCanonical : "absent";
      const malformedContext = buildEvidenceRevision({ ...revision, mainSha: ctx.mainSha, expectedPlan });
      if (source === "monolith") writeFileSync(join(f.seed.dir, canonical), "# actual monolith moved\n[]\n");
      else writeFileSync(join(f.seed.dir, "plan", "tasks.d", "actual-plan-moved.yaml"), "[]\n");
      f.publish();
      const negative = fakeGh("https://github.com/o/r/pull/6091");
      if (writer === "disk") writeFileSync(join(f.root.dir, f.rel), malformedContext);
      const result = withLiveWritesAllowed(() => writer === "disk"
        ? landFeedback(f.root.dir, { gh: negative.gh })
        : landFeedbackStatusContent(f.root.dir, f.rel, malformedContext, { gh: negative.gh }));
      const observedCanonical = f.root.git("rev-parse", `origin/main:${canonical}`);
      assert.notEqual(observedCanonical, priorCanonical, "the actual canonical plan source really moved");
      t.diagnostic(JSON.stringify({ source, writer, positiveLanded: accepted.landed,
        malformedLanded: result.landed, priorCanonical, observedCanonical }));
      assert.equal(result.landed, false, "the real plan source moved while the supplied lookalike stayed unchanged");
      assert.ok(result.refused?.some(row => row.path === f.rel));
      assert.match(result.refused![0].reason, /canonical plan-source/);
      assert.equal(negative.calls.length, 0, "a malformed canonical plan binding cannot create a PR");
    });
  }
});

function configurePrivateEvidenceMonolith(f: ReturnType<typeof coverageSource>) {
  for (const dir of ["elsewhere", "remote"]) {
    mkdirSync(join(f.seed.dir, dir), { recursive: true });
    writeFileSync(join(f.seed.dir, dir, "tasks.yaml"), "[]\n");
  }
  mkdirSync(join(f.seed.dir, ".remudero"), { recursive: true });
  writeFileSync(join(f.seed.dir, ".remudero", "layout.json"), JSON.stringify({ planMonolith: "remote/tasks.yaml" }));
  f.seed.git("add", ".");
  f.publish();
  mkdirSync(join(f.root.dir, ".remudero"), { recursive: true });
  writeFileSync(join(f.root.dir, ".remudero", "layout.json"), JSON.stringify({ planMonolith: "elsewhere/tasks.yaml" }));
  assert.equal(f.root.git("ls-tree", "HEAD", "--", ".remudero/layout.json"), "",
    "the operator's private layout is not tracked in this checkout");
}

test("evidence context and both writers preserve private local layout authority", t => {
  for (const writer of ["disk", "content"] as const) {
    const f = coverageSource(t);
    configurePrivateEvidenceMonolith(f);
    const ctx = prepareEvidenceRecordContext(f.root.dir);
    assert.deepEqual(Object.keys(ctx.expectedPlan).sort(), ["elsewhere/tasks.yaml", "plan/tasks.d"]);
    const revision = buildEvidenceRevision({ ...parseYaml(f.revision).evidence_coverage_revision,
      mainSha: ctx.mainSha, expectedPlan: ctx.expectedPlan });
    const api = fakeGh("https://github.com/o/r/pull/6092");
    if (writer === "disk") writeFileSync(join(f.root.dir, f.rel), revision);
    const result = withLiveWritesAllowed(() => writer === "disk" ? landFeedback(f.root.dir, { gh: api.gh })
      : landFeedbackStatusContent(f.root.dir, f.rel, revision, { gh: api.gh }));
    assert.equal(result.landed, true, JSON.stringify(result));
    assert.ok(api.calls.some(args => args[1] === "create"), "positive control reaches actual PR preparation");
  }
});

test("a local layout change refuses obsolete plan pins even when plan blobs are identical", t => {
  for (const writer of ["disk", "content"] as const) {
    const f = coverageSource(t);
    configurePrivateEvidenceMonolith(f);
    const ctx = prepareEvidenceRecordContext(f.root.dir);
    const revision = buildEvidenceRevision({ ...parseYaml(f.revision).evidence_coverage_revision,
      mainSha: ctx.mainSha, expectedPlan: ctx.expectedPlan });
    writeFileSync(join(f.root.dir, ".remudero", "layout.json"), JSON.stringify({ planMonolith: "remote/tasks.yaml" }));
    assert.equal(f.seed.git("rev-parse", "HEAD:elsewhere/tasks.yaml"), f.seed.git("rev-parse", "HEAD:remote/tasks.yaml"));
    const api = fakeGh("https://github.com/o/r/pull/6093");
    if (writer === "disk") writeFileSync(join(f.root.dir, f.rel), revision);
    const result = withLiveWritesAllowed(() => writer === "disk" ? landFeedback(f.root.dir, { gh: api.gh })
      : landFeedbackStatusContent(f.root.dir, f.rel, revision, { gh: api.gh }));
    assert.equal(result.landed, false, "identical obsolete blobs do not authorize the newly configured sources");
    assert.match(result.refused![0].reason, /canonical plan-source/);
    assert.equal(api.calls.length, 0);
  }
});

test("unsupported canonical plan objects cannot authorize an evidence revision", t => {
  for (const form of ["monolith-link", "shards-link", "monolith-missing"] as const) for (const writer of ["disk", "content"] as const) {
    const f = coverageSource(t);
    const source = form === "shards-link" ? "plan/tasks.d" : "plan/tasks.yaml";
    rmSync(join(f.seed.dir, source), { recursive: true });
    if (form !== "monolith-missing") symlinkSync("[]", join(f.seed.dir, source));
    f.publish();
    assert.throws(() => prepareEvidenceRecordContext(f.root.dir), /canonical plan-source/);
    const revision = parseYaml(f.revision).evidence_coverage_revision;
    const forged = buildEvidenceRevision({ ...revision, mainSha: f.seed.git("rev-parse", "HEAD"),
      expectedPlan: { ...revision.expectedPlan, [source]: form === "monolith-missing" ? revision.expectedPlan[source]
        : f.seed.git("rev-parse", `HEAD:${source}`) } });
    const api = fakeGh("https://github.com/o/r/pull/6095");
    if (writer === "disk") writeFileSync(join(f.root.dir, f.rel), forged);
    const result = withLiveWritesAllowed(() => writer === "disk" ? landFeedback(f.root.dir, { gh: api.gh })
      : landFeedbackStatusContent(f.root.dir, f.rel, forged, { gh: api.gh }));
    assert.equal(result.landed, false, `${form}/${writer}: an unsupported or missing canonical plan cannot authorize staging`);
    assert.match(result.refused![0].reason, /unreadable canonical plan-source/);
    assert.equal(api.calls.length, 0);
  }
});
