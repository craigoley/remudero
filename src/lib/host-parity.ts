/**
 * lib/host-parity.ts — RUN THE SUITE ON BOTH POLES AND DIFF THE FAILURE SETS.
 *
 * THE GAP. `ci` runs `ubuntu-latest`. The review judge runs the operator's mac mini (`judgeReview`
 * has exactly one non-test caller, `src/run-task.ts`; no workflow invokes `rmd review`). NOTHING
 * RUNS BOTH, so a test whose answer depends on the machine is discovered only when somebody happens
 * to execute on the other pole. The measured record of that convention: NINE encounters, EIGHT
 * independent rediscoveries, ZERO durable entries — eight test files each carry a prose comment
 * explaining the trap, written by people who did not know the others existed, and one of them counts
 * the victims ("three suites in this repo already fail that way") WITHOUT LISTING WHICH THREE.
 *
 * THIS IS test/spawn-guard.test.ts'S MOVE ONE LEVEL UP. Its header states the argument in full: the
 * old protection was "successive briefs telling each session not to run that file — a convention
 * that depends on every future reader of every future brief, and that has already failed once," and
 * the fix was to replace the convention with a STRUCTURAL check. Here the convention is "remember
 * that a test can be host-dependent" and the structure is "run both poles and diff the failure
 * SETS".
 *
 * WHY A DIFF AND NOT A COUNT. A count cannot detect a MISSED FORM — the same reason a prior session
 * found `run.start` at 257,438 raw lines but 779 distinct. Two divergences that appear while two
 * others heal is a stable count of four and a completely different suite. Both directions matter and
 * both are real today: `test/fleet-heartbeat.test.ts`'s BSD tests fail on the mini, and
 * `test/recon-gaps-relayed.test.ts`'s byte-identity test fails on a runner.
 *
 * NOT A GATE, DELIBERATELY. Four bounds in this repo have fired on a healthy condition
 * (ci-gate's wait cap, the deploy ceiling consumed by a dry run, the check-wait bound where 21 of 21
 * booked PRs merged, the headroom park). A host-divergence check that blocked merges would be the
 * fifth. {@link runHostParity} returns a verdict and writes a `plan/feedback/` record; it never
 * throws, and its runner always exits 0.
 *
 * THE BASELINE IS DECLARED, NOT DISCOVERED. The divergence set is NON-EMPTY today, so a report that
 * fires every run is noise. {@link HOST_PARITY_BASELINE} is `CI_PARITY_TABLE`'s shape one level down
 * (`src/lib/ci-parity.ts`): a considered exclusion carries a REASON and an absent entry does not
 * look like one. A NEW divergence is the finding; a DECLARED one is silence; and a declared entry
 * that STOPS failing is also reported, because a baseline nobody prunes decays into a mute button.
 */

/**
 * `/…/test/foo.test.ts:2:5626` → `test/foo.test.ts`.
 *
 * The two poles report different absolute roots (`/Users/craigoleyagent/…` vs
 * `/home/runner/work/…`), so an identity built on the raw location can never match across them.
 * Anchoring on the LAST `/test/` also survives a checkout whose own path contains the word.
 */
export function normaliseTestPath(location: string): string {
  const withoutPosition = location.replace(/:\d+:\d+$/, "");
  const idx = withoutPosition.lastIndexOf("/test/");
  if (idx >= 0) return withoutPosition.slice(idx + 1);
  return withoutPosition.startsWith("test/") ? withoutPosition : (withoutPosition.split("/").pop() ?? withoutPosition);
}

/**
 * THE DECLARED DIVERGENCES, each with the reason it is not a defect to chase today.
 *
 * MEASURED on this mini at `11dcbf0` (6,496 tests, 4 failures, 107s) and against the `ci` job's own
 * green requirement. Every entry was re-run IN ISOLATION rather than trusted from a whole-suite
 * run — the three known whole-suite flakes (`test/worker-containment`, the W1-T356 wiring suite, the
 * `lint-plan --base`/`--all` byte-identity test) did not fire in that run at all, which is exactly
 * why they are absent here: a flake is not a divergence and must not be declared as one.
 *
 * Azure remains UNBASELINED pending a complete current container run and isolated confirmations.
 * The historical `3a5c677` run (6,656 tests, 16 failures) cannot establish today's divergence set:
 * 14 failures were missing jq, which deploy/Dockerfile now installs and probes at build time;
 * the remaining two were the teardownProcessGroup whole-suite flakes. Their dispositions are
 * recorded in AZURE_PARITY_EXCLUSIONS below, separately from declarations. The jq episode is the
 * IMAGE FIX precedent: declaring a missing dependency would mute a defect and then decay into
 * the mute button this file's header warns about. A flake is not a divergence either.
 * No current failure count, including zero, follows from those historical exclusions.
 *
 * WHAT WAS **NOT** A DIVERGENCE, recorded because a session got it wrong first: those runs also
 * printed `tls: failed to verify certificate: x509: ... api.github.com`, which reads exactly like a
 * TLS-intercepting proxy. It is a HARDCODED FIXTURE STRING inside `writeFlakyGh` in
 * `test/ci-gate-transport-retry.test.ts` — a canned stderr line its fake `gh` emits on purpose, and
 * the only occurrence in the tree (`git grep -lF`). Real TLS from that container is healthy
 * (`curl https://api.github.com/` → 200). An environment claim that turns out to be fixture data is
 * the kind of thing a baseline entry would have frozen in place.
 */
export const HOST_PARITY_BASELINE: DeclaredDivergence[] = [
  {
    test: "test/fleet-heartbeat.test.ts::the BSD/macOS branch of epoch_of computes the SAME age the GNU branch does",
    pole: "mini",
    reason:
      "the BSD_DATE stub emulates BSD by delegating its parse to `/usr/bin/date -u -d`, which ON MACOS IS BSD DATE and rejects -d. Linux-only by construction; the file's own header says the branch 'has never run anywhere'.",
  },
  {
    test: "test/fleet-heartbeat.test.ts::FINDING: a `date` that ACCEPTS -d but ignores it makes every beat report a dead daemon as live",
    pole: "mini",
    reason: "same BSD_DATE stub, same cause — the IGNORES_D variant also delegates to `/usr/bin/date`.",
  },
  {
    test: "test/worker-credential-preflight.test.ts::spawnWorker REFUSES before spawning when the file holds no Claude credential",
    pole: "mini",
    reason:
      "on darwin the classifier reaches the login-keychain re-provisioning path, so the reason class is `credential-item-missing` where a Linux runner reports `credential-file-malformed`.",
  },
  {
    test: "test/worker-credential-preflight.test.ts::spawnWorker does NOT refuse a healthy credential — it reaches the spawn attempt",
    pole: "mini",
    reason: "same darwin keychain path — the preflight refuses before the spawn attempt this asserts is reached.",
  },
  {
    test: "test/recon-gaps-relayed.test.ts::the RECON prompt is byte-identical to origin/main's — this changes the implement side only",
    pole: "ci",
    reason:
      "it runs `git show origin/main:src/run-task.ts`, and `.github/workflows/ci.yml` uses actions/checkout with NO fetch-depth, so that ref does not exist on a runner. DECLARED BY HAND: the ci pole has no machine-readable failure set (see readTapFailures' doc), so nothing populates this automatically.",
  },
];

/** Historical exclusions, not declarations or a measurement of the current container. */
export const AZURE_PARITY_EXCLUSIONS = {
  measuredSha: "3a5c677",
  imageFixes: [
    {
      dependency: "jq",
      disposition: "image-fix",
      failures: 14,
      reason: "The ci-gate suites execute the workflow's bash+jq script; jq was absent from the container image, unlike ubuntu-latest.",
      fix: "deploy/Dockerfile installs jq and runs jq --version during the image build.",
    },
  ],
  flakes: [
    {
      disposition: "flake",
      reason: "The worker-containment teardownProcessGroup pair is a known whole-suite flake, not an isolated host divergence.",
      tests: [
        "test/worker-containment.test.ts::teardownProcessGroup: a detached worker's backgrounded child is reaped on the SUCCESS path",
        "test/worker-containment.test.ts::teardownProcessGroup: a detached worker's backgrounded child is reaped on the ERROR path (a thrown run() never skips teardown)",
      ],
    },
  ],
} as const;

/** `test/<file>.test.ts::<title>` — the identity a divergence is tracked by. A bare title is not
 *  enough: several titles in this repo appear verbatim in more than one file (`THE OTHER
 *  DIRECTION…`), and a collision would let one pole's failure mask another's. */
export type DivergenceId = string;

/** Which machine a divergence belongs to. `mini` is the operator's mac — the host the review judge
 *  runs proofs on. `ci` is `ubuntu-latest`. `azure` is the containerised daemon host. */
export type HostPole = "mini" | "ci" | "azure";

/**
 * WHICH POLE AM I. Extracted from `scripts/host-parity.ts`, where it was the one-line ternary
 * `process.platform === "darwin" ? "mini" : "ci"` — and that line is the defect this function
 * exists to fix. Its own comment said it in terms: *"Anything else running this is a runner or a
 * container, and its failure set belongs to the OTHER side of the diff."* A runner and a container
 * are NOT the same side. The Azure daemon host self-reported as `ci` and was therefore diffed
 * against the ci baseline's single entry, so its divergences were not merely undeclared — they
 * were attributed to a machine that does not have them.
 *
 * MEASURED on the Azure container, 2026-08-13: a full glob gave 16 failures against a `ci` baseline
 * declaring one, none of which is any of the 16.
 *
 * ORDER IS LOAD-BEARING, and the CI test must sit ABOVE the container test rather than below it. A
 * GitHub job configured with `container:` runs inside Docker and carries the marker, but its
 * failure set is still the one `ci`'s baseline describes — the runner is what the entry is about,
 * not the isolation it happens to use. Testing the marker first would silently reclassify every
 * containerised CI job as `azure` and empty the ci pole.
 *
 * THE FALLBACK STAYS `ci`, deliberately unchanged. A bare Linux box that is neither a runner nor a
 * container (a developer's machine) keeps reporting exactly what it reports today; widening this
 * function's remit to invent a fourth pole for it would be a behaviour change nobody measured.
 *
 * THE CI PREDICATE IS DUPLICATED FROM `isCiEnv` (lib/self-sync.ts) RATHER THAN IMPORTED, and that
 * is the one place this file trades DRY for something it values more. This module has NO imports
 * at all — `self-sync.ts` reaches for `node:child_process` at its top, and pulling that graph in
 * would end this file's purity for a four-line truthiness check. The duplication is stated here so
 * it reads as a decision; if the two ever disagree, `isCiEnv` is the authority.
 */
export function resolveHostPole(input: {
  platform: string;
  env: Record<string, string | undefined>;
  /** Whether Docker's own container marker (`/.dockerenv`) is present. Injected rather than
   *  stat'ed here so this module never touches the filesystem; the runner passes the real check. */
  inContainer: boolean;
}): HostPole {
  if (input.platform === "darwin") return "mini";
  const truthy = (v: string | undefined): boolean =>
    v !== undefined && v !== "" && v !== "0" && v.toLowerCase() !== "false";
  if (truthy(input.env.CI) || truthy(input.env.GITHUB_ACTIONS)) return "ci";
  if (input.inContainer) return "azure";
  return "ci";
}

/** One entry in {@link HOST_PARITY_BASELINE}: a divergence somebody looked at and chose to keep. */
export interface DeclaredDivergence {
  test: DivergenceId;
  pole: HostPole;
  /** Why this is expected rather than a defect. An entry with no reason is an absent entry wearing
   *  a costume — the distinction `CI_PARITY_TABLE` exists to preserve. */
  reason: string;
}

/** What a TAP stream actually said. `complete` is load-bearing and is checked before `failures` is
 *  ever read: a killed or timed-out run prints every assertion it reached and no totals, so its
 *  failure set is a SUBSET BY CONSTRUCTION and reads as "fewer divergences". */
export interface TapReading {
  complete: boolean;
  failures: DivergenceId[];
  tests?: number;
  failed?: number;
}

/** The set diff, in BOTH directions, plus the third case a count would hide. */
export interface ParityDiff {
  /** Observed on this pole and NOT declared — the finding. */
  undeclared: DivergenceId[];
  /** Declared for this pole and NOT observed — the baseline is stale and would mute a real
   *  divergence if that test ever failed again for a different reason. */
  healed: DeclaredDivergence[];
  /** Declared and observed — silence, but reported so the run can prove it looked. */
  declaredSeen: DeclaredDivergence[];
}

/**
 * Read a node TAP stream for the identities of the tests that FAILED.
 *
 * TWO STREAMS IN ONE LOG. `scripts/test-with-retry.mjs` re-runs the WHOLE command once on red, so a
 * CI log routinely carries two complete TAP streams — measured live on #1644, where the same test
 * appears as both `not ok 3885` and `ok 3885`. The FINAL run is the one the job's conclusion came
 * from, so this reads the last completed stream and ignores everything before it. Counting both
 * would report a divergence that the retry already cleared.
 *
 * NO SUMMARY, NO RESULT. Without a trailing `# duration_ms` the run never finished, and this returns
 * `complete: false` with an EMPTY failure list that the caller must refuse to diff — never an empty
 * set that reads as "no divergences".
 *
 * WHY THIS PARSES TEXT AT ALL, and it is a fragility worth naming: `.github/workflows/ci.yml`'s `ci`
 * job runs `npm run test:ci` and uploads NOTHING — no artifact, no junit, no TAP file. The only
 * machine-readable trace of a CI failure set is the job log. The mini pole needs no such scraping
 * (this reads its own run's stdout), which is why the mini direction is automated and the ci
 * direction is declared by hand.
 */
export function readTapFailures(tap: string): TapReading {
  const lines = tap.split("\n");
  const summaryAt: number[] = [];
  for (let i = 0; i < lines.length; i++) if (/^# duration_ms\b/.test(lines[i] ?? "")) summaryAt.push(i);
  if (summaryAt.length === 0) return { complete: false, failures: [] };
  const end = summaryAt[summaryAt.length - 1] ?? lines.length;
  const start = summaryAt.length > 1 ? (summaryAt[summaryAt.length - 2] ?? -1) + 1 : 0;

  const failures = new Set<DivergenceId>();
  let tests: number | undefined;
  let failed: number | undefined;
  for (let i = start; i <= end; i++) {
    const line = lines[i] ?? "";
    const totals = /^# (tests|fail) (\d+)$/.exec(line);
    if (totals) {
      if (totals[1] === "tests") tests = Number(totals[2]);
      else failed = Number(totals[2]);
      continue;
    }
    const result = /^not ok \d+ - (.+?)\s*$/.exec(line);
    if (!result) continue;
    const title = result[1] ?? "";
    // The YAML diagnostic block that follows carries `location:`. Scan only until the block ends
    // (`...`) so a later failure's location can never be attributed to this one.
    let file = "";
    for (let j = i + 1; j < lines.length && j < i + 40; j++) {
      const body = lines[j] ?? "";
      if (/^\s*\.\.\.\s*$/.test(body)) break;
      const loc = /^\s*location:\s*'(.+)'\s*$/.exec(body);
      if (loc) {
        file = normaliseTestPath(loc[1] ?? "");
        break;
      }
    }
    failures.add(file ? `${file}::${title}` : title);
  }
  return { complete: true, failures: [...failures].sort(), tests, failed };
}

/**
 * The set diff against the declared list, for ONE pole.
 *
 * Scoped by pole on purpose: a mini run must not report `test/recon-gaps-relayed.test.ts`'s
 * ci-pole entry as healed merely because the mini passes it. That is the whole point of the entry.
 */
export function diffHostParity(input: {
  observed: readonly DivergenceId[];
  pole: HostPole;
  baseline?: readonly DeclaredDivergence[];
}): ParityDiff {
  const declared = (input.baseline ?? HOST_PARITY_BASELINE).filter((d) => d.pole === input.pole);
  const declaredIds = new Set(declared.map((d) => d.test));
  const observed = new Set(input.observed);
  return {
    undeclared: [...observed].filter((id) => !declaredIds.has(id)).sort(),
    healed: declared.filter((d) => !observed.has(d.test)),
    declaredSeen: declared.filter((d) => observed.has(d.test)),
  };
}

/** The three things a run can conclude. `inconclusive` is NOT `clean` — see {@link readTapFailures}. */
export type HostParityStatus = "inconclusive" | "clean" | "drift";

/** One run's whole result, including the text a human reads. */
export interface HostParityOutcome {
  status: HostParityStatus;
  pole: HostPole;
  reading: TapReading;
  diff?: ParityDiff;
  /** Undeclared in the glob run and REPRODUCED when its file was run alone — the reportable set. */
  confirmed: DivergenceId[];
  /** Undeclared in the glob run and PASSED when its file was run alone: a flake, not a divergence. */
  unconfirmed: DivergenceId[];
  report: string;
  /** True iff the feedback sink was invoked. Never true on `inconclusive`. */
  captured: boolean;
}

/** Seams, all injectable so no test spawns a suite or writes a feedback entry. */
export interface HostParityDeps {
  pole: HostPole;
  /** Runs the suite and returns its combined output. A nonzero exit is ORDINARY here (a failing
   *  test), so this must return the output rather than throw on it. */
  runSuite: () => string;
  /**
   * Re-runs ONE undeclared failure's own file, alone, and answers whether it failed again.
   *
   * WHY THIS EXISTS, measured on this checker's FIRST live run: it reported exactly one undeclared
   * entry, and that entry was the W1-T356 wiring test — one of the three known whole-suite flakes.
   * Without this step the tool's own output would have been noise on day one, which is the failure
   * mode the declared baseline exists to prevent. A whole-FILE re-run rather than a
   * `--test-name-pattern` one on purpose: titles here carry regex metacharacters and em dashes, and
   * a name filter that resolves to zero tests reports `ok` for the file wrapper and reads as a pass.
   *
   * Omitted ⇒ every undeclared entry is reported unconfirmed-but-included, the pre-confirmation
   * behaviour, so a caller with no way to re-run still gets the finding rather than silence.
   */
  confirm?: (id: DivergenceId) => boolean;
  /** Where a drift report lands. Omitted ⇒ report-only. */
  capture?: (raw: string) => void;
  baseline?: readonly DeclaredDivergence[];
  headSha?: string;
}

/** The human-facing text, and the body of the `plan/feedback/` record when one is written. */
export function renderHostParityReport(input: {
  pole: HostPole;
  reading: TapReading;
  diff?: ParityDiff;
  headSha?: string;
  confirmed?: readonly DivergenceId[];
  unconfirmed?: readonly DivergenceId[];
}): string {
  const at = input.headSha ? ` at ${input.headSha}` : "";
  if (!input.diff) {
    return (
      `HOST PARITY (${input.pole})${at}: INCONCLUSIVE — the suite produced no trailing summary line, so ` +
      "its failure set is a subset by construction and was NOT diffed. A truncated run is not a result."
    );
  }
  const { undeclared, healed, declaredSeen } = input.diff;
  const confirmed = input.confirmed ?? undeclared;
  const unconfirmed = input.unconfirmed ?? [];
  const head =
    `HOST PARITY (${input.pole})${at}: ${input.reading.tests ?? "?"} tests, ` +
    `${input.reading.failures.length} failing — ${declaredSeen.length} declared, ${confirmed.length} undeclared, ` +
    `${healed.length} declared-but-passing, ${unconfirmed.length} flaky.`;
  const parts = [head];
  if (confirmed.length) {
    parts.push(
      "",
      `NEW DIVERGENCE on ${input.pole} — these failed here, are not in HOST_PARITY_BASELINE, and REPRODUCED ` +
        "when their file was re-run alone:",
      ...confirmed.map((id) => `  - ${id}`),
      "",
      "Either the test is host-dependent (declare it, with the reason) or it is a real break the other " +
        "pole cannot see.",
    );
  }
  if (unconfirmed.length) {
    parts.push(
      "",
      "NOT REPORTED — failed in the glob run and PASSED when its file was re-run alone, so it is a flake " +
        "rather than a host divergence:",
      ...unconfirmed.map((id) => `  - ${id}`),
    );
  }
  if (healed.length) {
    parts.push(
      "",
      `DECLARED BUT PASSING on ${input.pole} — the baseline is stale and would now mute a real failure:`,
      ...healed.map((d) => `  - ${d.test}\n    was: ${d.reason}`),
    );
  }
  return parts.join("\n");
}

/**
 * One parity run, end to end. NEVER THROWS and never gates — the caller's exit code is always 0.
 *
 * A `drift` verdict writes ONE `plan/feedback/` record through the caller's sink. That destination
 * is chosen over a ledger row or a status rung because it is the only one that is tracked, durable
 * past a container, and already read: `captureFeedback` calls `landFeedback`, which rebuilds from
 * origin/main and force-pushes ONE shared `feedback-landing` branch behind ONE gated PR — never a
 * direct push to main, and no PR spam however often this runs.
 */
export function runHostParity(deps: HostParityDeps): HostParityOutcome {
  const reading = readTapFailures(deps.runSuite());
  if (!reading.complete) {
    const report = renderHostParityReport({ pole: deps.pole, reading, headSha: deps.headSha });
    return {
      status: "inconclusive",
      pole: deps.pole,
      reading,
      confirmed: [],
      unconfirmed: [],
      report,
      captured: false,
    };
  }
  const diff = diffHostParity({ observed: reading.failures, pole: deps.pole, baseline: deps.baseline });
  const confirmed: DivergenceId[] = [];
  const unconfirmed: DivergenceId[] = [];
  for (const id of diff.undeclared) {
    if (!deps.confirm || deps.confirm(id)) confirmed.push(id);
    else unconfirmed.push(id);
  }
  const report = renderHostParityReport({
    pole: deps.pole,
    reading,
    diff,
    headSha: deps.headSha,
    confirmed,
    unconfirmed,
  });
  // A flake is NOT drift: an entry that passed alone leaves the declared list correct, so reporting
  // it would be the noise the baseline exists to prevent.
  const drift = confirmed.length > 0 || diff.healed.length > 0;
  let captured = false;
  if (drift && deps.capture) {
    deps.capture(report);
    captured = true;
  }
  return { status: drift ? "drift" : "clean", pole: deps.pole, reading, diff, confirmed, unconfirmed, report, captured };
}

/**
 * lib/host-parity.ts — PART TWO: SIBLING JOBS, ONE SHA, OPPOSITE ANSWERS.
 *
 * MEASURED ON #1886 (head `ad5904c`). `coverage-ratchet` failed on the W1-T356 orphan-sweep wiring
 * test — a file that PR's diff never touches — while `ci` ran the SAME `test/**\/*.test.ts` glob
 * on the SAME sha to `conclusion: success`. Re-running the failed job alone cleared it, because
 * `scripts/test-with-retry.mjs` re-runs the whole command once IN THE SAME JOB, on the same
 * runner, moments later — a second reading of the same environment, not a second environment.
 * `FLAKE-RETRY: retry ALSO failed` is what let that one job's disagreement with its own sibling
 * hold the PR while nothing compared it against the sibling that disagreed.
 *
 * NOT THE SAME QUESTION AS ABOVE. Everything above this comment diffs ONE pole's failure set
 * against a hand-declared baseline. This diffs TWO siblings against EACH OTHER, on the sha they
 * share, with no baseline at all — `ci` and `coverage-ratchet` are not different host poles, they
 * are the same runner class running the same glob through the same retry wrapper, so a disagreement
 * between them is not "expected drift to declare", it is exactly the signal HOST_PARITY_BASELINE's
 * own doc refuses to swallow: "a flake is not a divergence and must not be declared as one." This
 * predicate does not decide which; it names that they disagreed.
 *
 * REPORTS, NEVER DECIDES — see the module doc's "NOT A GATE" clause, which applies here unchanged.
 * No auto-merge, no re-run, no stand-down, no gate: the output is one line naming the two jobs, the
 * sha and the failing test, for a human or a fix rung to act on. It cannot itself act.
 *
 * THE VERDICT IS "DISAGREEMENT", NOT "FLAKE". Calling it a flake would assert the two runs are
 * equivalent measurements of the same thing; naming the disagreement leaves the judgement exactly
 * where the evidence supports it — see the rationale of the task that added this, plan/tasks.d/
 * W1-T517-sibling-job-disagreement-is-unread.yaml, for the instrumentation gap (coverage-ratchet
 * omits ./test/setup/tmp-hygiene.ts; `ci` does not) that makes a real difference between the two
 * runs plausible rather than assuming noise.
 */

/**
 * One job's conclusion for one sha, the way the caller's already-fetched check-run rollup holds
 * it (GitHub's check-runs API shape, trimmed to what this predicate reads — no fetch happens here).
 */
export interface CheckRunConclusion {
  /** The job's name as GitHub reports it — e.g. `"ci"`, `"coverage-ratchet"`. */
  job: string;
  sha: string;
  /**
   * GitHub's own vocabulary (`"success" | "failure" | "neutral" | "cancelled" | "skipped" |
   * "timed_out" | "action_required"`, typed as `string` so a caller need not import GitHub's own
   * enum here). Only `"success"` and `"failure"` are read as opposing poles — a job that was
   * `"skipped"` or `"cancelled"` did not reach an answer at all, so it cannot disagree with one
   * that did, and treating it as either pole would manufacture a disagreement out of a job that
   * never ran the suite.
   */
  conclusion: string;
  /** The test this job's failure named, when `conclusion` is `"failure"`. Omitted on success, or
   *  when the failure named no single test (e.g. a build step, not a test run). */
  failingTest?: DivergenceId;
}

/** Two or more siblings that ran the SAME sha and reached OPPOSITE conclusions. */
export interface SiblingDisagreement {
  sha: string;
  /** Job names that reached `"success"` on this sha, sorted. */
  passed: string[];
  /** Job names that reached `"failure"` on this sha, sorted. */
  failed: string[];
  /** The failing tests the failed jobs named, deduped and sorted. Empty when every failed job
   *  named no single test. */
  failingTests: DivergenceId[];
}

/**
 * findSiblingDisagreements — THE PURE FOLD over an already-fetched check-run rollup.
 *
 * Pure, no I/O, no network: the caller supplies the rollup it already holds, the way every other
 * advisory in this repo takes its evidence as an argument (see {@link diffHostParity}).
 *
 * GROUPS BY SHA, then within each group asks only whether BOTH poles are present: at least one
 * `"success"` and at least one `"failure"`. A sha with every job on the same conclusion (all green,
 * or — the false-positive containment this task's design calls out by name — ALL RED) yields no
 * disagreement, because agreement is not the thing this reports. A sha with exactly one job cannot
 * satisfy "at least one of each", so a single job never disagrees with itself.
 */
export function findSiblingDisagreements(checkRuns: readonly CheckRunConclusion[]): SiblingDisagreement[] {
  const bySha = new Map<string, CheckRunConclusion[]>();
  for (const run of checkRuns) {
    const group = bySha.get(run.sha) ?? [];
    group.push(run);
    bySha.set(run.sha, group);
  }

  const disagreements: SiblingDisagreement[] = [];
  for (const [sha, runs] of bySha) {
    const passed = [...new Set(runs.filter((r) => r.conclusion === "success").map((r) => r.job))].sort();
    const failed = [...new Set(runs.filter((r) => r.conclusion === "failure").map((r) => r.job))].sort();
    if (passed.length === 0 || failed.length === 0) continue; // one pole absent ⇒ agreement, not disagreement
    const failingTests = [
      ...new Set(
        runs
          .filter((r) => r.conclusion === "failure" && r.failingTest)
          .map((r) => r.failingTest as DivergenceId),
      ),
    ].sort();
    disagreements.push({ sha, passed, failed, failingTests });
  }
  return disagreements.sort((a, b) => a.sha.localeCompare(b.sha));
}

/**
 * The human-facing line for one {@link SiblingDisagreement} — names both jobs, the sha and the
 * failing test(s), and states the verdict as a disagreement rather than a flake. See the section
 * doc above for why: asserting equivalence between two runs that differ in what they import
 * (tmp-hygiene.ts) is a claim this predicate has no evidence for either way.
 */
export function renderSiblingDisagreement(d: SiblingDisagreement): string {
  const tests = d.failingTests.length ? ` over ${d.failingTests.join(", ")}` : "";
  return (
    `SIBLING DISAGREEMENT at ${d.sha}: ${d.failed.join(", ")} failed while ${d.passed.join(", ")} passed ` +
    `the same suite${tests} — this reports the disagreement between siblings, not a verdict on ` +
    "which side is right."
  );
}
