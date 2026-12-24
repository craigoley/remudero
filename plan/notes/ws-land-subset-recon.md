# Can a garden checkout land a chosen subset in one pull request?

Yes. One ordinary `land` call on a fresh garden branch can carry a chosen set of
changed files in one pull request. The exact diff depends on what is staged and
which generators the paths trigger. A sealed task-file landing can carry the
accepted subset in one shared pull request, alongside eligible files from
earlier calls. Source references below are from `16488a8327d90ed3fa51fee1ad6b8148ff96bcb1`.

## Where the paths go

[`GardenCheckout.land`](../../src/lib/gardener.ts#L343-L350) accepts
[`GardenLandOpts`](../../src/lib/gardener.ts#L286-L292), with `paths`, `title`,
`body`, and optional `sealedLanding: false`. The
[`GardenCheckoutAsync`](../../src/lib/gardener.ts#L353-L357) type accepts the same
options and returns a promise of the full landing result.
[`gardenCheckout`](../../src/run-task.ts#L27834-L27849) and
[`gardenCheckoutAsync`](../../src/run-task.ts#L27856-L27864) each start a worktree
at `origin/main`. Their `land` closures pass the options to `gardenLandSteps`
([sync](../../src/run-task.ts#L27849), [async](../../src/run-task.ts#L27893-L27896)).
[`GardenWorkspace`](../../src/lib/knowledge-gardener.ts#L1049-L1055) extends
`GardenCheckout`. The [queue judge](../../src/lib/queue-judge-gardener.ts#L1122-L1133)
and [gate gardener](../../src/lib/gate-gardener.ts#L1131-L1138) wrappers both call
the bound `land(opts)` with `paths` unchanged and observe or convert the return
value. The queue judge sets `sealedLanding: false` when it builds those options.

## What one ordinary land commits

[`gardenCommitAndOpen`](../../src/run-task.ts#L28097-L28124) runs
`git add -- ...paths` and then `git commit -q -m ...` with no pathspec. For
explicit file paths, a clean index and a fresh branch give exactly the selected
file changes if regeneration contributes no diff. Other unstaged edits stay out.
Any unrelated changes already staged also go into the commit. Selecting a
Markdown file under `docs/` regenerates and stages `docs/docs-index.json`.
Selecting `.github/workflows/ci-gate.yml` regenerates and stages `MASTER-PLAN.md`.
After preflight passes, the code pushes the checkout branch and makes one PR
creation request against `main`
([`src/run-task.ts:28129–28140`](../../src/run-task.ts#L28129-L28140)). The
[selector integration test](../../test/gardeners/the-selector-gardener-lands-recorded-edges-itself.test.ts#L383-L398)
asserts one create request and a branch diff containing exactly the two edge files.

A second ordinary `land` on the same checkout adds a commit to the same local
branch and, if it passes preflight and the push succeeds, advances the same remote
branch. A still-open PR on that branch then sees the new commit. The call still
attempts another create request with the same head and base
([`src/run-task.ts:28124–28143`](../../src/run-task.ts#L28124-L28143)). If GitHub
rejects the duplicate, the catch path probes for an open PR, keeps the branch if
it finds one, and rethrows the create error
([`src/run-task.ts:27806–27819`](../../src/run-task.ts#L27806-L27819),
[`src/run-task.ts:28141–28143`](../../src/run-task.ts#L28141-L28143)). The branch
update can therefore succeed while the second `land` reports an error. The
knowledge gardener has a separate optional
[`updateGardenPr` hook](../../src/lib/knowledge-gardener.ts#L1066-L1071).

## What the sealed task-file landing carries

`gardenLandSteps` checks checkout scope and destination first, then sends only
the requested files to `landSealedTaskFiles` when they qualify. The input builder
requires existing task-record YAML files in the worktree and an acceptance proof
for each path. Ordinary sealed edits must already exist at `HEAD`. A task-files-only
checkout also admits new records
([`src/run-task.ts:27939–27982`](../../src/run-task.ts#L27939-L27982),
[`src/run-task.ts:28048–28068`](../../src/run-task.ts#L28048-L28068)). The async
checkout passes those inputs and the target repository to `landTaskFilesAsync`
([`src/run-task.ts:27871–27882`](../../src/run-task.ts#L27871-L27882)).

[`landSealedTaskFiles`](../../src/run-task.ts#L27986-L28025) combines staging
refusals and set-asides, keeping only entries for requested paths. If `[A, B, C]`
is selected and `B` is refused, a PR reported as carrying `A` and `C` yields
`{ opened: prUrl, refused: [...] }` with `B` and its reason. With zero refusals it
returns the URL directly. If the call has no qualifying opened result and every
accepted path is carried or queued, the call returns `waiting` with the carried
or queued requested paths and any refusals, provided at least one path was
accepted. A task-files-only checkout also reports `waiting` if it has at least
one requested path carried or queued and the overall call does not qualify as
opened. If all requested paths are refused, the normal
partition returns `{ refused: [...] }` without an opened URL. A call with neither
a qualifying landing or wait nor a reported path refusal returns `undefined`.
The [partial and full refusal tests](../../test/gardeners/a-garden-landing-names-the-tasks-its-preflight-refused.test.ts#L185-L215)
cover those two refusal cases.

[`landTaskFilesAsync`](../../src/lib/feedback-landing.ts#L3315-L3318) can put
several accepted requested files in one PR. It stages accepted input into a
repository-scoped queue and builds the candidate from that queue, so the PR can
also carry records queued by earlier calls
([queue scope](../../src/lib/feedback-landing.ts#L3342-L3348),
[staging](../../src/lib/feedback-landing.ts#L3643-L3655),
[batch](../../src/lib/feedback-landing.ts#L3815-L3825)). It loads fresh
`origin/main` into a scratch index, writes the chosen batch's blobs there, and
makes one tree and commit. The garden checkout's staged changes stay out
([scratch index and base](../../src/lib/feedback-landing.ts#L3352-L3362),
[tree and commit](../../src/lib/feedback-landing.ts#L3403-L3413)). If preflight
isolates file-specific failures, it sets those files aside and retests the
remaining batch before publishing. The code then publishes one head, ensures one
PR is open, and records the carried paths
([preflight](../../src/lib/feedback-landing.ts#L3894-L3928),
[publication](../../src/lib/feedback-landing.ts#L3934-L3967)). Later files normally
wait behind an open sealed PR. A red, conflicting, or stalled landing can enter
the rebuild path ([`src/lib/feedback-landing.ts:3768–3787`](../../src/lib/feedback-landing.ts#L3768-L3787)).

VERDICT: subset-supported-with-caveat

- Ordinary landing does not isolate `paths` from an already populated index or generated companion changes. Closing task ID: none found in this checkout.
- A second ordinary `land` has no update-only mode and can error after advancing the branch. Closing task ID: none found for `GardenCheckout.land` in this checkout.
- Sealed landing does not offer a caller-only batch when other eligible files are queued. Closing task ID: none found in this checkout.
