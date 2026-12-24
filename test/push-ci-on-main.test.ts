import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { parse as parseYaml } from "yaml";
import { baseCausedCheckName, classifyRedCause, type CiFailure, type OpenPrView } from "#src/lib/sweep.js";
import { PUSH_UNSAFE_TOKENS } from "#test/helpers/push-safety.js";

// ── W1-T1033: nothing ran the suite against `main` ──────────────────────────────────────────
//
// `ci.yml` and `ci-gate.yml` were BOTH `on: pull_request` and nothing else, so a broken merge
// was invisible until an unrelated PR failed for a reason its author could not explain. Three
// PRs merged red past a required check (admin bypass — `enforce_admins` reads `false`), and ten
// open PRs went red behind them for one inherited cause nothing attributed.
//
// THE FIX IS SCOPED TO `ci` ALONE (design note i): `ci-gate` must never gain a push trigger —
// its `SHA` env is `github.event.pull_request.head.sha`, empty on a push, and its
// `concurrency.group` collapses every push into one cancel-in-progress group. `coverage-ratchet`
// is excluded too — its diff-coverage half reads `github.event.pull_request.base.sha`, also
// empty on a push, and even wired to the previous commit it answers a different question. Every
// OTHER job in ci.yml shares that shape (either reads PR-scoped context directly, or is simply
// out of the measured minimum set) and stays PR-only via `if: github.event_name ==
// 'pull_request'` — see ci.yml's own `on:` block comment.
//
// Reads the real files on disk, never a copy-pasted fixture, so a later edit to either workflow
// is what this suite actually reads — same convention as test/workflow-job-timeouts.test.ts and
// test/workflow-playwright-install.test.ts.
const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, "..");
const CI_YAML_PATH = join(REPO_ROOT, ".github", "workflows", "ci.yml");
const CI_GATE_YAML_PATH = join(REPO_ROOT, ".github", "workflows", "ci-gate.yml");

type CiJob = {
  name?: string;
  if?: string | boolean;
  needs?: string | string[];
  strategy?: { matrix?: { shard?: number[] } };
  steps?: Array<{ run?: string }>;
};

type CiDoc = {
  on: { pull_request?: unknown; push?: { branches?: string[] } };
  jobs: Record<string, CiJob>;
};

// W1-T4399: the ~17 one-runner gates folded into the `commitlint` job as steps. Their own ci.yml
// job keys stay registered, permanently `if: false`, for the reasons given where this set is used
// below.
const W1_T4399_SUPERSEDED_STUB_JOB_IDS = new Set([
  "leak-grep",
  "learnings-budget-ratchet",
  "jscpd-gate",
  "dashboard",
  "claims",
  "assertion-discrimination",
  "lint-plan",
  "depcruise",
  "containment-probe",
  "api-client-drift",
  "no-hand-rolled-fetch",
  "prompt-surface-gate",
  "task-id-existence",
  "source-size",
  "comment-load-ratchet",
  "baseline-monotonic",
]);

async function loadCiDoc(): Promise<CiDoc> {
  const raw = await readFile(CI_YAML_PATH, "utf8");
  return parseYaml(raw) as CiDoc;
}

function assertCiRunsAcrossEvents(ci: CiJob): void {
  if (ci.needs === undefined) {
    assert.equal(ci.if, undefined, "an independent CI matrix must remain unconditional");
    return;
  }
  assert.deepEqual(ci.needs, ["squash-trailer-gate"], "only the same-run producer is an admitted dependency");
  assert.equal(ci.if, "${{ always() && !cancelled() }}",
    "a producer failure or skip must not suppress the matrix on any uncancelled event");
}

test("CI scheduling guard rejects dependency skips and event filters", () => {
  for (const ci of [
    { needs: ["squash-trailer-gate"] },
    { needs: ["squash-trailer-gate"], if: "github.event_name == 'pull_request'" },
    { needs: ["squash-trailer-gate"], if: "${{ success() }}" },
    { needs: ["other"], if: "${{ always() && !cancelled() }}" },
    { if: "${{ always() && !cancelled() }}" },
  ]) assert.throws(() => assertCiRunsAcrossEvents(ci));
});

test("CI scheduling guard admits its cancellation-aware producer dependency across events", () => {
  assert.doesNotThrow(() => assertCiRunsAcrossEvents({}));
  assert.doesNotThrow(() => assertCiRunsAcrossEvents({
    needs: ["squash-trailer-gate"], if: "${{ always() && !cancelled() }}",
  }));
});

// ── acceptance 1: the suite runs against main on a push ─────────────────────────────────────

test("W1-T1033: the ci workflow runs the suite on a push to main", async () => {
  const doc = await loadCiDoc();

  assert.deepEqual(
    doc.on.push?.branches,
    ["main"],
    "ci.yml's `on:` must declare `push: branches: [main]` — the trigger that was entirely absent",
  );

  const ci = doc.jobs.ci;
  assert.ok(ci, "ci.yml must still define the `ci` job");
  const shardCount = ci!.strategy?.matrix?.shard?.length ?? 0;
  assert.ok(shardCount > 0, "the ci job must declare at least one shard");
  assertCiRunsAcrossEvents(ci!);

  const runs = (ci!.steps ?? []).map((s) => s.run).filter((r): r is string => typeof r === "string");
  assert.ok(
    runs.some((r) => new RegExp(String.raw`node scripts\/test-with-retry\.mjs\s+\\\s+node scripts\/test-tier-manifest\.mjs --run fast --shard \$\{\{ matrix\.shard \}\}\/${shardCount} --base "\$TIER_BASE"`).test(r)),
    "the `ci` matrix must run the duration-balanced fast shard through the retry harness on both PR and push events",
  );

  // The job body itself must stay push-safe: zero references to PR-scoped context that would be
  // empty on a push (this is the rationale's own CONTROL: `coverage-ratchet`'s diff-coverage step
  // carries exactly one such reference, which is why that job — unlike `ci` — must stay gated).
  for (const run of runs) {
    for (const token of PUSH_UNSAFE_TOKENS) {
      assert.ok(!run.includes(token), `the ci job's steps must not reference '${token}' — that would break on a push`);
    }
  }
});

// ── acceptance 2: ci-gate is never triggered by a push ──────────────────────────────────────

test("W1-T1033: ci-gate is never triggered by a push", async () => {
  const raw = await readFile(CI_GATE_YAML_PATH, "utf8");
  const doc = parseYaml(raw) as { on: Record<string, unknown> };

  assert.ok(
    !("push" in doc.on),
    "ci-gate.yml must declare no `push` trigger — its SHA env " +
      "(github.event.pull_request.head.sha) is empty on a push and its concurrency.group " +
      "collapses every push into one cancel-in-progress group",
  );
  assert.deepEqual(Object.keys(doc.on), ["pull_request"], "ci-gate.yml's `on:` must stay pull_request-only");

  // Defensive positive control on the property this test protects: the env vars the rationale
  // cites as WHY a push would break ci-gate must still be present, so this assertion is proven
  // to be reading a live hazard rather than a stale/removed one.
  assert.ok(raw.includes("github.event.pull_request.head.sha"), "sanity: ci-gate.yml's SHA env should still read the PR head sha");
  assert.ok(raw.includes("ci-gate-${{ github.event.pull_request.number }}"), "sanity: ci-gate.yml's concurrency.group should still key on the PR number");
});

// ── acceptance 3: a red push run reaches a named reader ─────────────────────────────────────
//
// `files:` bars any src/ edit (Rule 25 — `.github/workflows/ci.yml` + `src/lib/sweep.ts` in one
// diff is entangled=TRUE), so the reader this proves against is the UNMODIFIED
// `classifyRedCause`/`baseCausedCheckName` (src/lib/sweep.ts) — design note (iii) names these as
// the existing, already-correct consumer; wiring a `main`-push-specific input into them is a
// separate, src/-touching task. What a fixture CAN prove without changing src/: the failing
// check name a red `ci` push run on `main` would carry is the exact same name
// (`baseCausedCheckName`'s cross-PR fact) the reader already attributes when every open PR
// carries it — so the signal a red main run emits reaches this named reader's own vocabulary,
// not a fourth mechanism nobody reads (design note iii's own "reason rides the EXISTING
// sweep.disposed line" point).
test("W1-T1033: a red main run reaches its named reader", async () => {
  const doc = await loadCiDoc();
  const ciJobName = Object.values(doc.jobs).find((job) => job.name === "ci")?.name;
  assert.equal(ciJobName, "ci", "the stable shard aggregator must retain the check-run name a push run on main reports under");

  function ciFailure(over: Partial<CiFailure> = {}): CiFailure {
    return { name: ciJobName!, logTail: "AssertionError: expected 1 to equal 2", ...over };
  }
  function redPr(over: Partial<OpenPrView> = {}): OpenPrView {
    return {
      prNumber: 9001,
      prUrl: "https://github.com/craigoley/remudero/pull/9001",
      reviewState: "success",
      checksState: "red",
      unmetCriteria: [],
      priorStrikes: 0,
      lastActivityAt: "2026-08-19T18:00:00Z",
      headSha: "deadbeef",
      autoMergeArmed: false,
      ciFailures: [ciFailure()],
      ...over,
    };
  }

  // Two open PRs both carrying a `ci`-named failure — the shape a red push run on `main` would
  // leave behind on every PR built against it, since main's own `ci` run shares the check name.
  const a = redPr({ prNumber: 9001 });
  const b = redPr({ prNumber: 9002 });

  assert.equal(
    baseCausedCheckName(a, [a, b]),
    ciJobName,
    "the named reader must attribute the SAME check name a red main push run would carry",
  );
  assert.equal(
    classifyRedCause(a, [a, b]),
    "base-caused",
    "the reader must classify a main-shaped red as base-caused, not in-diff — a strike must not be spent chasing it",
  );

  // Falsifier: a survivor (not failing the ci-named check) refutes the base-caused reading — the
  // reader is not merely returning a constant.
  const survivor = redPr({ prNumber: 9003, ciFailures: [ciFailure({ name: "commitlint" })] });
  assert.equal(
    classifyRedCause(a, [a, b, survivor]),
    "in-diff",
    "one PR not failing the ci-named check must refute base-caused — proves the reader actually discriminates",
  );
});

// ── acceptance 4: the pull-request path is unchanged, so no PR gains or loses a check ───────

test("W1-T1033: the pull request trigger is byte-for-byte unchanged", async () => {
  const raw = await readFile(CI_YAML_PATH, "utf8");
  const doc = await loadCiDoc();

  // The `pull_request:` trigger declaration itself is untouched: no branch/path filter was added
  // to it (unlike a hypothetical narrower push scope) — the exact two tokens that existed before
  // this task still open the `on:` block, byte-for-byte.
  assert.ok(
    raw.includes("on:\n  pull_request:\n"),
    "the `on:\\n  pull_request:\\n` prefix must remain byte-for-byte unchanged — proves no filter " +
      "was added to the pull_request trigger itself",
  );
  assert.equal(
    doc.on.pull_request,
    null,
    "on.pull_request must still parse to no filters at all (null), exactly as it did before this task",
  );

  // No PR gains or loses a check: every job in the file still registers UNCONDITIONALLY on a
  // pull_request event. A job may now carry `if: github.event_name == 'pull_request'` (gating it
  // OFF the new push trigger), but that condition is unconditionally TRUE for a pull_request
  // event — so it is not a path filter and cannot make the job's check run go silently absent
  // for a PR (the exact synthwatch #102 deadlock class ci-gate.yml exists to avoid).
  for (const [jobId, job] of Object.entries(doc.jobs)) {
    // `ci` (must run on both triggers) and `coverage-ratchet` (test/diff-coverage.test.ts asserts
    // its job body carries no `if:` at all — see the next test) carry no gate; every other job
    // does. Either way nothing here narrows what a pull_request event registers.
    if (jobId === "ci") { assertCiRunsAcrossEvents(job); continue; }
    if (job.if === undefined) continue;
    if (jobId === "ci-required" || jobId === "coverage-ratchet-required" || jobId === "test-slow" || jobId === "flake-retry-aggregate") {
      assert.equal(job.if, "${{ always() }}", `aggregator '${jobId}' must register even when its shards fail`);
    } else if (W1_T4399_SUPERSEDED_STUB_JOB_IDS.has(jobId)) {
      // W1-T4399: these 16 job keys stay registered — permanently `if: false` — only so
      // src/lib/ci-parity.ts's job-name table (a src/ file, off this PR's declared scope, and
      // Standing rule 25's own concern beside a workflow diff) needs no edit, and so
      // test/every-pr-check-is-required-or-advisory.test.ts's census still finds their name
      // derived from a real job. Each now runs as a STEP of the `commitlint` job instead, which
      // posts the SAME check-run name via the checks API; this stub's own `skipped` run never
      // decides the merge — ci-gate.yml's read already keeps only the latest `started_at` per
      // name (W1-T123), and `commitlint`'s real post always lands after this stub's near-instant
      // skip. So an `if: false` stub cannot go "silently absent": the name it shares is still
      // registered, by the job that does the real work.
      assert.equal(job.if, false, `superseded stub '${jobId}' must be permanently skipped (if: false), not path-filtered some other way`);
    } else if (jobId === "ci-gate") {
      // W1-T4400/W1-T4604/W1-T5515: register after failed needs and on merge-group commits, but not on
      // push or cancellation.
      assert.equal(job.if, "${{ always() && !cancelled() && (github.event_name == 'pull_request' || github.event_name == 'merge_group') }}");
    } else if (jobId === "commitlint" || jobId === "squash-trailer-gate") { // W1-T18369: both observe dependencies
      // W1-T5522: the light gates also run on the merge queue's group commit; push never reaches them.
      assert.equal(job.if, "github.event_name == 'pull_request' || github.event_name == 'merge_group'");
      assert.doesNotMatch(String(job.if), /push/);
    } else {
      assert.equal(
        job.if,
        "github.event_name == 'pull_request'",
        `job '${jobId}' carries an if: condition other than the PR-always-true guard — ` +
          "this could skip its check run on some pull_request event, which would be a lost check",
      );
    }
  }
});

// ── supporting test: coverage-ratchet's own PR-only mechanism does not use `if:` ────────────
//
// coverage-ratchet needs the same PR-only scoping (design note i: its diff-coverage half reads
// `github.event.pull_request.base.sha`, empty on a push) but test/diff-coverage.test.ts already
// asserts its job body carries NO `if:` anywhere (the pre-existing #729/skipped-check-deadlock
// discipline for this specific job). So its four PR-scoped steps (everything after the
// Playwright install, which stays byte-identical to `ci`'s own copy per
// test/workflow-playwright-install.test.ts) open with a plain shell guard instead — this proves
// that mechanism is actually present, on every step design (i) says must not run for real on a
// push, without re-deriving test/diff-coverage.test.ts's own "no if:" assertion.
test("W1-T1033: coverage shards and their stable aggregator skip PR-only work on a push without losing either check", async () => {
  const doc = await loadCiDoc();
  const job = doc.jobs["coverage-ratchet"];
  assert.ok(job, "ci.yml must still declare a coverage-ratchet job");
  assert.equal(job!.if, undefined, "coverage-ratchet must carry no job-level if: (see test/diff-coverage.test.ts)");

  const steps = job!.steps ?? [];
  const guard = '[ "${GITHUB_EVENT_NAME}" = "pull_request" ]';
  const collection = steps.find((step) => step.run?.includes("--experimental-test-coverage"));
  assert.ok(collection?.run?.includes(guard), "each coverage shard must shell-guard its PR-only collection step");

  const aggregator = doc.jobs["coverage-ratchet-required"];
  assert.equal(aggregator.if, "${{ always() }}", "the stable coverage check must register after a failed shard");
  for (const step of aggregator.steps ?? []) {
    if (!step.run?.includes("GITHUB_EVENT_NAME")) continue;
    assert.ok(step.run.includes(guard), `aggregator PR-only step must shell-guard push events, got: ${step.run}`);
    assert.doesNotMatch(step.run, /\bif:/, "the guard must be shell, not a YAML if: key");
  }
});

// ── THE RULE ITSELF, AND WHY IT NARROWED ───────────────────────────────────────────────────────

test("W1-T1033: the push-safety rule names only tokens that are EMPTY on a push, so the correct expression stays writable", () => {
  // `pull_request` was on this list and should not have been: it is a VALUE, not a context, and
  // comparing $GITHUB_EVENT_NAME against it is push-safe by construction. Forbidding the bare
  // token made the correct expression unwritable, and three separate attempts contorted around it
  // in one day — the last being two adjacent string literals that concatenate to the same value
  // while the source text no longer contains it, which passed both suites 48/48.
  assert.ok(
    !PUSH_UNSAFE_TOKENS.includes("pull_request" as never),
    "a bare pull_request is a value, not request-scoped context — forbidding it is what invited the dodge",
  );
  assert.ok(
    PUSH_UNSAFE_TOKENS.includes("github.event" as never),
    "github.event must stay refused: it covers every ${{ github.event.pull_request.* }} expression",
  );
});

test("W1-T1033: a genuinely request-scoped reference in a ci step is still refused", () => {
  // The narrowing must not have retired the rule. This drives the same predicate the suite above
  // applies, over a step body that carries the unsafe form rather than the safe one.
  const unsafe = 'if [ -n "${{ github.event' + '.pull_request.number }}" ]; then :; fi';
  const safe = 'if [ "${GITHUB_EVENT_NAME}" = "pull_' + 'request" ]; then :; fi';
  assert.ok(
    PUSH_UNSAFE_TOKENS.some((t) => unsafe.includes(t)),
    "an expression that is empty on a push must still trip the rule",
  );
  assert.ok(
    !PUSH_UNSAFE_TOKENS.some((t) => safe.includes(t)),
    "and the always-set comparison must be writable without contortion",
  );
});
