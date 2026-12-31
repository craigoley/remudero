# remudero — Claude rules

Workflow rules; knowledge: `learnings/*.yaml`, `plan/`, `MASTER-PLAN.md`, `DECISIONS.md`, `LEARNINGS.md`.
Gates need filed tasks.

**THIS FILE IS AN INDEX, AND THE ARROW IS AN INSTRUCTION TO YOU.** **The headline is the whole rule:
obey it unopened.** `→ doctrine/...` points to evidence.

**Upkeep (§8A):** workers use `settingSources: []`. Keep headline + pointer; run `npm run agents-md`.
Use 2–4 word body slugs. Folds retain headline instructions. W1-T3323 bodies stay VERBATIM;
ids and moved paths alias in
`doctrine/merged-rules.json`. Cite symbols and the earning PR, not line numbers.

## Before you push

- **Before your first push (not every commit), run `node --import tsx scripts/preflight-author.mjs`
  on the committed tree; required hosted checks still gate merge.** → doctrine/before-you-push/preflight-before-first-push.md
- **Before you trust a `node --test` run, `ls` its file list: a ghost path returns a green count,
  silently. A run with no `# tests` summary is not a result.** → doctrine/before-you-push/no-summary-no-result.md

## Writing proofs and acceptance criteria

- **No proof in a block can run until the block parses. Check GitHub's stored body with
  `rmd check-acceptance`, never your local file.** → doctrine/writing-proofs-and-acceptance-criteria/check-the-stored-body.md
- **Start every proof with a dialect prefix, `unit test:` or `grep:`. A bare title is prose and
  never executes.** → doctrine/writing-proofs-and-acceptance-criteria/dialect-prefix.md
- **Treat a `unit test:` title as a literal substring, matched after escaping. A `grep:` pattern is
  the opposite: a basic regex.** → doctrine/writing-proofs-and-acceptance-criteria/title-is-literal.md
- **Require a verbatim `grep -rlF -- '<substring>' test/` hit. A passing scoped test run is not
  evidence that the proof resolves.** → doctrine/writing-proofs-and-acceptance-criteria/require-a-verbatim-hit.md
- **Verify a `grep:` proof with the executor's real invocation, `grep -arn -- '<pattern>' <path>`,
  never with `grep -F`.** → doctrine/writing-proofs-and-acceptance-criteria/executor-invocation.md
- **Make a `grep:` proof match text on one physical line. A YAML block scalar wraps, and the pattern
  then reads 0 at head with no error.** → doctrine/writing-proofs-and-acceptance-criteria/one-physical-line.md

## Coverage traps

- **Treat a new `.ts` file's `DA:<line>,0` on a doc comment or `interface` body as exempt. Never
  reorder a file to dodge it.** → doctrine/coverage-traps/type-only-lines-exempt.md
- **If every test injects a fake, the seam's default implementation and each `catch` arm are
  unreachable. Write one test that really shells out, and one per catch arm.** → doctrine/coverage-traps/cover-the-real-default.md
- **Before you trust `diff-coverage: OK`, prove the lcov instruments the changed files:
  `grep -c '^SF:<path>$' <lcov>` must be non-zero for every source file in the diff.** → doctrine/coverage-traps/lcov-instruments-the-diff.md
- **Build the lcov and the diff from the same tree, so commit before you measure. Name that SHA in
  what you report.** → doctrine/coverage-traps/same-tree-name-the-sha.md
- **`diff-coverage` flags added lines, so a restructured untested region inherits its debt at the
  gate. Measure main's coverage of that region before you blame the PR.** → doctrine/coverage-traps/added-lines-inherit-debt.md
- **A deps object that supplies some fakes leaves every other seam on its real default. Relaxing a
  guard can then fire a previously-dead default, in a file the diff never touched.** → doctrine/coverage-traps/partial-fakes-fire-defaults.md
- **Verify a new falsifier by deleting the fix and re-running. `# fail N` removed vs `# fail 0`
  restored is the evidence it is load-bearing.** → doctrine/coverage-traps/delete-the-fix.md
- **Zero a `DA:` value inside the target's own `SF:` block. A whole-file replace hits another file's
  identical line number and returns a false `OK`.** → doctrine/coverage-traps/zero-inside-own-sf-block.md

## Plan and task hygiene

- **On the Azure host a new worktree's dependencies are linked when it is cut — never run `npm ci` or `ln -s` node_modules in it.** → doctrine/plan-and-task-hygiene/host-worktrees-arrive-linked.md
- **Every builder, reviewer and worker must clean up its own disposable workspace artifacts before
  finishing. Always preserve active/shared paths, unpublished work and durable evidence, and leave
  worktree retirement to the harness.** → doctrine/plan-and-task-hygiene/finish-owned-work.md
- **Derive "which tasks are merged" from merged PRs' `Remudero-Task:` trailer unioned with their
  `run-<taskId>-*` branch, and a PR's merge state from the API. Never use ledger verdict lines, a
  shard's `status:` or main's log.** → doctrine/plan-and-task-hygiene/derive-merged-tasks.md
- **Before you build a filed task, check
  `git ls-remote origin 'refs/rmd-dispatch/<id>' 'refs/heads/run-<id>-*'` for a claim, merged PRs
  for an exact `^Remudero-Task: <id>$` trailer (never commit subjects), and
  `git log origin/main --since=<filing> -- <its files:>`. A `PR-<n>` hand fix leaves the task
  uncredited.** → doctrine/plan-and-task-hygiene/run-both-scope-checks.md
- **Before filing, sweep the task's subject over every open PR head's tree
  (`git ls-remote --heads origin`), not only `origin/main`, counting per head against main.** → doctrine/plan-and-task-hygiene/sweep-open-pr-heads.md
- **When you build a filed task, name the session branch `run-<taskId>-<epochMs>`.** → doctrine/plan-and-task-hygiene/name-the-session-branch.md
- **A new test goes in the `test/<folder>/` that `rmd test-place` computes from its imports — never directly
  under `test/`.** → doctrine/plan-and-task-hygiene/new-tests-go-in-their-computed-folder.md
- **New test code imports repository modules through `#src/*`, `#scripts/*` and `#test/*`, never a
  location-relative specifier.** → doctrine/plan-and-task-hygiene/new-test-imports-use-package-aliases.md
- **New tests compute the repository root with `REPO_ROOT` or `repoRoot()` from
  `#test/helpers/repo-root.js`, never from their own location.** → doctrine/plan-and-task-hygiene/new-tests-use-the-shared-root-helper.md
- **Before believing "task X is next", confirm the frontier with the repo's own selector —
  `runnableCandidates(plan, isMerged, n)` — not the task a brief or retro names** → doctrine/plan-and-task-hygiene/confirm-the-frontier.md
- **Never delete a contested reservation, and never treat an unfiled one as free. The loser of a
  race renumbers.** → doctrine/plan-and-task-hygiene/loser-renumbers.md
- **File a plan task from the operator checkout. A session that cannot reserve mints on hope.** → doctrine/plan-and-task-hygiene/file-from-the-operator-checkout.md
- **`rule15-filing` refuses a plan record in `files:` only when an out-of-plan path rides along. The
  record alone passes at `verify: auto`.** → doctrine/plan-and-task-hygiene/rule15-plan-record.md
- **Decode citations: "Rule N" = MASTER-PLAN §12; "G-N" = §14 `Grill RESOLVED`; "P48"/"DR-N" = its
  retro ledger; `rule15-*` names an artifact, not a rule.** → doctrine/plan-and-task-hygiene/decode-rule-citations.md
- **Take the cheap candidate beside a costly one, and name what the costly one now waits for.** → doctrine/plan-and-task-hygiene/take-the-cheap-candidate.md
- **Never fan out update-branch after a main fix: protection is non-strict, and each refresh re-runs
  CI and voids the review.** → doctrine/plan-and-task-hygiene/never-fan-out-update-branch.md
- **Leave a red fleet PR to the fix lane while a round is due or in flight — hand pushes out-race it
  and hide its defects.** → doctrine/plan-and-task-hygiene/leave-red-prs-to-the-fix-lane.md

## CI and merging

- **While a broker is live (the hook says so), read GitHub through `rmd gh -- <gh args>` and never
  poll. The 180 s floor applies only without one; `gh pr create` may die, git push won't.** → doctrine/ci-and-merging/gh-read-cadence.md
- **Before you wait on CI, check mergeability: a conflicting PR registers zero check runs, so
  `total: 0` means `mergeable_state: dirty`, not "still queued".** → doctrine/ci-and-merging/conflicting-pr-zero-checks.md
- **If two PRs append tests to one file's tail, they can conflict before a shared closing `});`.
  Close the ours-side block yourself; esbuild says only `Unexpected end of file`.** → doctrine/ci-and-merging/close-the-ours-side-block.md
- **After a `GITHUB_TOKEN` edit to a title, request a re-run; a user/App retitle re-lints itself.
  Stale-red `ci-gate` self-clears.** → doctrine/ci-and-merging/title-needs-a-re-run.md
- **Never add an advisory ignore, scanner exclusion or gate loosening without the operator's
  explicit yes. Before you push to another session's PR, read all its comments.** → doctrine/ci-and-merging/no-unapproved-waivers.md
- **A baked-path merge (`deploy/Dockerfile`, `deploy/entrypoint.sh`) ships itself by auto ACR build +
  recycle, not at merge. Confirm with `docker inspect` before you call it shipped.** → doctrine/ci-and-merging/a-baked-path-merge-ships-itself.md
- **PRs green on their own bases can cross a ceiling together: a `# fail 0` main red is a ratchet
  collision, and main records it (#10724).** → doctrine/ci-and-merging/ratchet-collision.md
- **Compare a base-red PR's failing check to main's full check census, not ci-gate's aggregates, or
  every shard red is held.** → doctrine/ci-and-merging/base-red-full-census.md

## Ledger and evidence discipline

- **Grep the ledger with `rmd ledger-grep <pat>`. By hand, `zgrep` three globs,
  `state/ledger.*.ndjson.gz state/ledger.*.ndjson state/ledger.ndjson`, with a file count per form
  as the control, and never delete an archive.** → doctrine/ledger-and-evidence-discipline/read-the-ledger-union.md
- **Make a ledger line carry the reason from the decision that produced its outcome.** → doctrine/ledger-and-evidence-discipline/reason-from-the-decision.md
- **On a zero match, `node --test --test-name-pattern` still emits `ok 1 - <RELATIVE test path>`.
  Exclude the wrapper by the relative path, never the absolute one.** → doctrine/ledger-and-evidence-discipline/exclude-the-relative-path.md
- **Before you call a git fixture flaky, rerun it with
  `GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null`. CI has no git identity, so set one in
  the fixture and never skip it.** → doctrine/ledger-and-evidence-discipline/git-fixture-identity.md

## Investigation discipline

- **When a gate reads the ledger for a record the same function writes, check the write order before
  you believe the gate's stated reason.** → doctrine/investigation-discipline/check-the-write-order.md
- **Prove a dispatch change in-process with `assertLintClean`, never `rmd drain --dry-run`. It
  writes the live ledger and reads origin/main's plan.** → doctrine/investigation-discipline/drain-dry-run-writes.md
- **A bound that fires on a healthy condition is this repo's recurring defect. Before you tune the
  number, check the population it is meant to separate has ever been observed.** → doctrine/investigation-discipline/healthy-condition-bound.md
- **Run a positive control on every sweep you act on: a zero is not a measurement until one proves
  the query saw its corpus. It proves only that: name the question the query answers, check the
  corpus's newest ts covers the window, and re-run a surprise in another environment.** → doctrine/investigation-discipline/a-zero-needs-a-positive-control.md
- **(a) Do not use `\s`/`\b` in a POSIX regex here: two different tools silently drop them instead
  of erroring.** → doctrine/investigation-discipline/posix-drops-escapes.md
- **(b) The `grep` in this harness is a ugrep wrapper with `-I` (ignore-binary) injected. It skips a
  file holding one NUL byte entirely: no output, exit 1, indistinguishable from real absence.** → doctrine/investigation-discipline/ugrep-skips-binary.md
- **Control a multi-form glob on coverage (was every form opened?), not on a match. A glob naming
  one form answers from the other silently.** → doctrine/investigation-discipline/control-on-coverage.md
- **(f) Make the two sides of a comparison count the same units: `ls` counts a directory as one
  entry.** → doctrine/investigation-discipline/count-the-same-units.md
- **(g) Before you remove an access path, prove the replacement from a new session. An existing
  connection is not evidence.** → doctrine/investigation-discipline/prove-the-replacement-first.md
- **(h) A gate run from a checkout that is behind answers about a file and a threshold that both
  moved. Run it against `origin/main`'s blobs and report the behind-count.** → doctrine/investigation-discipline/gate-against-origin-main.md
- **Beside the `git grep -l <symbol>` caller sweep, run the census suites your diff joins
  (`rmd census-membership`). They walk a population and name none of your symbols.** → doctrine/investigation-discipline/run-the-census-suites.md
- **Treat a `catch` that returns a success-shaped literal as a claim: name what it collapses. Where
  remedies differ, return a third value the caller sees.** → doctrine/investigation-discipline/catch-is-a-claim.md
- **A clock-shifted run failing ENOENT on its own fixture is the boot temp sweep, not a time bomb —
  use a private TMPDIR.** → doctrine/investigation-discipline/clock-shift-enoent.md
- **Judge main from its newest commit with genuine evidence; its head alone reads undetermined
  forever under steady merges. A push run cancelled while pending is not red.** → doctrine/investigation-discipline/main-genuine-evidence.md
- **recurrence is a class signal, not a root-cause diagnosis; preserve the per-PR disposition and file a bounded observation proposal before class-wide repair.** → doctrine/investigation-discipline/recurrence-is-a-class-signal.md
- **Replay a projected effect on the ledger before building for it; audit a shipped mechanism's
  first live rows for contradictions.** → doctrine/investigation-discipline/replay-then-audit.md

## Code traps

- **Read re-entrancy from `process.env`, not an injected `env` argument — a spawn writes a child's
  environment and cannot reach a parameter.** → doctrine/code-traps/reentrancy-from-process-env.md
- **Never compare a fixed date constant against rows stamped at real time: that is a time bomb. Its
  signature is a red beginning at a clock boundary with no diff involved.** → doctrine/code-traps/fixed-date-time-bomb.md
