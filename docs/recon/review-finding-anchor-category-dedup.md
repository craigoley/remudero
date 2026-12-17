# Review finding identity and anchor/category dedup across modules

Finding receipts, cross-round lineage, fix-progress anchors and cross-task classes answer different identity questions.

Inspected checkout: `c4a296e829c46261b2eacd28c0267bdd910e0905`.
The local `origin/main` was `ec178def40acf3e8058d57b79c7d4606bddcec4d`,
one commit ahead; its additional paths are unrelated to the source traced here.
That ref does not contain this report. This is a source map, not a live-ledger
measurement or a claim about deployed behavior. Symbols below are navigation
anchors; line locations refer to the inspected checkout.

## Capture identity:

The implementation is [review-findings.ts](../../src/lib/review-findings.ts):
`candidate`, `addedLines`, `fileLine`, `extractReviewFindings` and
`recordReviewFindings`. The model supplies optional `REVIEW_FINDING` JSON lines,
not trusted IDs. `candidate` validates criterion bounds, category spelling,
severity, mechanism/remedy lengths and anchor shape. The orchestrator computes
all three hashes below with SHA-256 over JSON arrays:

| Identity | Inputs | Consequence |
| --- | --- | --- |
| `anchor.evidenceDigest` | path, line, immutable anchor text or null, changed-producer object or null, producer text or null | Line movement or a changed producer can change the evidence identity. Category and mechanism are absent. |
| `finding.id` | owner, repo, PR URL, head SHA, criterion, category, evidence digest | An exact-head receipt identity; another category produces another ID at the same anchor. Mechanism, severity and remedy do not distinguish IDs. |
| `finding.lineageKey` | owner, repo, PR URL, criterion, category, anchor path, anchor text or null | Survives a moved line and a new head with identical text. Category remains significant; mechanism and changed-producer identity are absent. |

Anchor verification is independent of identity assignment. `fileLine` rejects
absolute/traversing/backslash paths and reads `git show <head>:<path>`, with a
per-path cache and bounded output/time. `extractReviewFindings` first checks
that the checkout's `HEAD` equals the reviewed SHA. A `changed` anchor must
equal an added diff line and the immutable blob line. A `dependency` anchor
must exist outside the added-line map and name a changed producer whose diff
line equals its blob line. This checks grounding, not the claimed causal
relationship or correctness of the diagnosis. Unsupported candidates still
receive IDs and lineage keys, but do not increment `verifiedCount`.

Within one transcript, `seen` drops repeated IDs. Consequently, two mechanisms
at the same criterion/category/evidence can collapse, while two category names
for the same anchor survive as two receipts. This is not semantic equivalence.
The parser keeps at most eight findings, reads the last 65,536 output characters,
and refuses capture over a 2,097,152-character diff. Missing envelopes are `unavailable`;
explicit `REVIEW_FINDINGS: NONE` is `zero`; malformed, truncated, conflicting
NONE-plus-rows or dropped output is `partial`. Dedup drops also make capture
partial, so they cannot silently certify complete exposure.

## Production producer, receipts and projection

The runtime producer is `runReview` in
[src/cli/commands/review.ts](../../src/cli/commands/review.ts), not the old
monolithic location suggested by historical task records:

1. `reviewCommand` passes its materialized `worktreePath` as `headCheckoutDir`
   (near line 4921). `runReview` obtains the PR identity, head and diff and
   assigns `reviewerFindingText = workerTranscript(reviewer)` (line 2693).
   `buildReviewPrompt` in [review.ts](../../src/lib/review.ts) specifies the
   finding envelope. Thus reviewer output can supply category changes at runtime.
2. After successful reviewer output, with a head checkout available,
   `runReview` calls `extractReviewFindings` (line 2929) with those actual
   values and the real acceptance-criterion count. Extraction failure retains
   the unavailable default and leaves the review decision path running.
3. The decision claim/replay branch returns before receipt recording.
   On the publication path, `recordReviewFindings` writes `review.finding`
   after verdict publication and before `review.posted` (line 3421).
   Each receipt carries `finding_id`, `lineage_key`, criterion/category,
   mechanism/remedy, anchor/status, decision digest and model provenance.
   The companion posted row carries capture state and verified/unverified,
   invalid and dropped counts. The recorder itself has no persistent seen set:
   replay suppression belongs to the caller's decision claim.
4. The host `runReview` in [src/run-task.ts](../../src/run-task.ts) delegates
   to `runReviewFromModule` (line 7459). Imports there alone are not the
   capture implementation.
5. `readFieldTrialsLedger` in
   [field-trials-flow.ts](../../src/lib/field-trials-flow.ts) feeds accepted
   ledger rows through `projectFlowRow`. That projector maps `finding_id` to
   `findingId`, `lineage_key` to `lineageKey`, capture fields and category
   (lines 315–325). For `review.finding` it computes `findingClassKey` from
   raw `category`, `anchor.path` and `mechanism` before discarding the prose.
   `buildFieldTrialsFlowSnapshot` passes projected rows to the outcome fold
   and class rows to `deriveLearningChain` (lines 1274–1282).

`deriveReviewFindingOutcomes` in
[review-finding-outcomes.ts](../../src/lib/review-finding-outcomes.ts) dedups
receipts by `[findingId, PR URL, headSha]`, counting duplicate receipts
separately. It selects the newest posted review per PR/head. For a verified
finding with later reviewed heads on the same PR, an equal lineage key on any
of those heads means `persisted`; otherwise it means `not-re-raised`.
A latest-head finding remains `unknown` without independent evidence.
Receipts predating lineage use `legacy-superseded` when a later reviewed head
exists. Unsupported evidence remains unknown rather than gaining a lineage
outcome. Conflicting trusted labels take precedence; confirmed repairs and
human labels precede lineage outcomes.

These workflow labels establish neither a correct finding nor a successful
repair. `readReviewFindingEvidence` and `deriveVerifiedReviewFindingEvidence`
in [review-finding-evidence.ts](../../src/lib/review-finding-evidence.ts)
read separately configured receipts/trust keys, authenticate signed evidence,
and bind it to finding ID, PR and exact head. A merge or resolved thread is
not substitute evidence. The private snapshot keeps finding outcomes; the
public release excludes them and the raw finding prose.

## Anchor/category and other dedup boundaries

| Consumer | Matching boundary | What must not be inferred |
| --- | --- | --- |
| `findingAnchorIdentity` / `buildFixProgressInput`, [fix-progress-judge.ts](../../src/lib/fix-progress-judge.ts), lines 445–454 and 610–637 | An earlier lineage key **or** verified `[criterion_index, anchor.path, anchor.evidenceDigest]` makes a repeat. Anchor matching excludes category. Findings still require a lineage key to enter its head map. | This is fix-round new/repeated classification, not a replacement receipt ID or class key. A category change plus line movement can change both lineage and evidence identity. |
| `verifiedReviewFindingsForFix`, [fix.ts](../../src/cli/commands/fix.ts), line 2031 | Same task, PR, exact head, verified capture/anchor, valid fields; dedup by finding ID | Stale-head receipts cannot become current fix instructions. |
| `inlineNoteMarker`, `postInlineNotes`, `bodyNoteKey`, [review-inline-notes.ts](../../src/lib/review-inline-notes.ts) | Lineage marker plus path/current GitHub line for inline comments; literal path:line plus marker for review-body notes; also dedups within the batch | Equal text on two distinct lines remains two placements. A category change changes the marker. GitHub can track a moved inline line; body text cannot. |
| `reviewFollowUpEntryId` / `fileReviewFollowUps`, [review-follow-up-filing.ts](../../src/lib/review-follow-up-filing.ts) | Repository owner/name, PR number, criterion; repeated clauses extend the entry | This groups outside-claim follow-up clauses, not `REVIEW_FINDING` receipts, anchors or recurring defect classes. |
| `priorReviewClaimTakeovers` / `postReviewPending`, [review.ts](../../src/lib/review.ts), near lines 14351 and 16655 | PR/head/input digest when supplied, task fallback for legacy callers; count takeovers since the matching verdict | `review.claim_repeated` is an execution-lifecycle count, not repeated finding evidence. It does not change takeover statuses or admission. |

Fix progress orders heads by review/round chronology, uses receipt order as
fallback, and withholds finding-round classification when declared receipt
history is incomplete. Its existing category-independent anchor match already
addresses the narrow same-anchor repeat case; duplicating that fix is not a
new implementation opportunity. Its signals can inform redesign decisions,
so a telemetry follow-on must not casually alter this consumer.

W1-T11211's production path is also distinct: `sameHeadReviewUnmet` in
[prompt-render.ts](../../src/lib/prompt-render.ts) and the evidence assembly
in `fix.ts` near line 5580 carry a same-head FAIL's criteria and verified
findings into a ci-log round. CI mode keeps its precedence. The prompt calls
that review current; only the absence of same-head evidence retains the stale
review caution. This consumes existing verdicts rather than giving findings
an independent gate.

## Cross-task finding-class dedup

`reviewFindingClassKey` in [learning-chain.ts](../../src/lib/learning-chain.ts)
hashes `[category, anchor path, normalizeFindingMechanism(mechanism)]`.
Normalization applies NFKC, lowercases, replaces non-letter/non-number runs
with spaces, and removes all purely numeric words. It is word-sequence
normalization, not synonym or causal matching. Category and path are used
as supplied; only mechanism receives that normalization. Missing fields or
an empty normalized mechanism produce null.

This key omits task, PR, head, criterion, line and anchor text. The production
projector supplies all its inputs from recorded findings; it does not reuse
the PR-scoped lineage digest. `deriveLearningChain` indexes raised classes
by PR and counts an unlessoned recurring review class only when distinct
real tasks raised it on distinct PRs. Replayed receipts or two heads of one
PR do not create that cross-task recurrence. Untasked review placeholders are
excluded from the task attribution. The key itself is repo-free; recurrence
windows for a filed lesson are restricted to the implementation merge's repo.

Lessons identify review classes through `review-finding:<class digest>` origins.
The window starts at the earliest merged PR carrying the lesson task's trailer,
not when its shard was filed. Only later-opened PRs with observed review exposure
or a raised class enter the exposed set. In `buildFieldTrialsFlowSnapshot`, a
complete review exposure requires a complete ledger and zero capture, or a
captured review whose declared count matches distinct class-bearing receipt
IDs for its PR/head/decision. No exposure or no implementation merge yields
`unmeasurable`, not `held`. The class fold does not require verified anchor
status to index a raised class: recurrence measures reviewer claims, not catches.

There is also a broader category-only miner: `reviewFindingCategoryKey` and
`mineFailedReviewReasonCandidatesFromFeedback` in
[retro.ts](../../src/lib/retro.ts) use `finding-category:<trimmed lowercase category>`
to group independent tasks and retain distinct mechanisms. That observation
proposal boundary must not be confused with the category/path/mechanism key
or used to assert a shared root cause.

## Neighboring records and preservation constraints

Read the installed records, then followed their current symbols:

- [W1-T4848](../../plan/tasks.d/W1-T4848-review-findings-have-no-durable-identity.yaml):
  optional evidenced receipts, unknown versus zero, replay suppression, and
  unchanged criterion verdict/status/arm policy. Its old `src/run-task.ts`
  recorder proof now leads through the delegated command implementation.
- [W1-T9649](../../plan/tasks.d/W1-T9649-a-review-finding-is-tracked-across-rounds.yaml):
  category-sensitive, line-independent lineage and the indispensable
  `projectFlowRow` mapping. Historical line numbers have moved; the mapping
  is present at line 315, and the outcome fold is no longer a superseded-only fold.
- [W1-T11627](../../plan/tasks.d/W1-T11627-legacy-superseded-review-findings.yaml):
  preserve the separate legacy bucket and existing evidence-label precedence.
- [W1-T11211](../../plan/tasks.d/W1-T11211-a-ci-log-fix-round-carries-the-same-head-review-findings.yaml):
  preserve exact-head evidence selection and ci-log precedence.
- [W1-T11930](../../plan/tasks.d/W1-T11930-a-repeated-review-claim-takeover-is-counted-per-input.yaml):
  count repeated claim takeovers only; verdict delivery resets that input's count.

Finding capture and lineage/class outcome reporting must remain telemetry-only
and gate-neutral: no new required check, status predicate, arm eligibility,
review routing, human approval or repair label may depend on a new dedup count.
Existing consumers need explicit preservation: keep exact-head fix evidence,
fix-progress repeat classification and its completeness guards, note placement,
legacy counts, and trusted repair evidence unchanged. Notes remain nonblocking;
`deliverReviewNotesAfterPost` retains ops notes privately, and sends public
notes to review bodies when conversations would block merge. Telemetry loss
must remain observable without changing the verdict. Raw private code or
diagnosis must not be exported merely to make grouping easier.

## Candidate implementation home:

For a bounded follow-on observation of same-anchor category splits, the
best-supported producer home is `extractReviewFindings` in
`src/lib/review-findings.ts`, adjacent to verification and the `seen` ID set.
It has the real criterion, category, verified evidence digest and PR/head scope
together before projection loses anchor detail. Observe a collision among
verified `[criterion, path, evidenceDigest]` values carrying different categories;
retain both original IDs, lineage keys and receipts. Treat it as an anchor/category
split diagnostic, not proof of duplicate mechanisms. This recommends a follow-on
scope; this report changes no runtime code or identity contract.

Any follow-on diagnostic must be bounded by existing capture limits and trace
its complete path: reviewer transcript -> extractor -> recorder/posted capture
metadata in command `runReview` -> explicit `projectFlowRow` field -> private
snapshot observation. Adding only a projected field or injecting a fixture
value would leave production unconnected. Preserve absent/partial capture as
missingness. Cross-task aggregation belongs in `learning-chain.ts`, which
already owns its class definition; receipt suppression, category removal from
lineage/class hashes, or changes to fix-progress decisions need a separately
justified contract and production observations.

The discriminating capture test target is
[test/review-finding-receipts.test.ts](../../test/review-finding-receipts.test.ts).
Extend its real immutable-git fixture with two valid model envelope lines at
the same criterion/verified anchor but different valid categories. Require two
distinct receipts and lineage keys plus one diagnostic group. An exact duplicate
should still drop by ID; a changed criterion/path/evidence or unsupported anchor
should not join that verified group. Also vary mechanism at the same anchor to
show why the diagnostic cannot assert semantic equivalence. These are inputs
the production reviewer envelope can emit, not hand-invented ledger identities.

Carry the generated raw receipt through `projectFlowRow` in
[test/review-finding-outcomes.test.ts](../../test/review-finding-outcomes.test.ts)
and assert the private snapshot observes the diagnostic without changing
outcomes or the public release. Extend the existing production `runReview`
replay test to assert unchanged verdict/status behavior and single delivery.
Deleting the proposed producer or projection mapping must fail that future
test, while restoring it must pass. Direct `FindingFlowRow` fixtures alone
would miss the producer/projection failure W1-T9649 already exposed.

Existing preservation targets are the moved-line tests in
`test/a-review-finding-is-tracked-across-rounds.test.ts`, W1-T11627's legacy
test in `test/review-finding-outcomes.test.ts`, the W1-T16625 category-flip
tests in `test/fix-lane/a-review-finding-at-a-known-anchor-is-a-repeat.test.ts`,
W1-T11211's ci-log prompt tests, and W1-T11930's takeover/status tests.
For cross-task class behavior, use W1-T15383 criterion 2 in
`test/learning/a-finding-chain-runs-from-finding-to-task-to-merge-to-recurrence.test.ts`:
its command path projects raw receipts, proves another task/PR recurs, and
keeps one PR's repeated heads out of the cross-task count.

## Verification of this report

At the inspected source SHA, the seven existing review-related test files
named above ran together with the TAP reporter: `# tests 27`, `# pass 27`,
`# fail 0`. These validate existing behavior; the proposed diagnostic and its
discriminating assertions are not implemented by this documentation change.
Both required heading greps pass using `grep -arn -- '<heading>'` on this file.

The census command's exported `censusMembershipCommand` was given the two
saved paths explicitly, because its default committed-tree diff would miss
this untracked report. Its joined knowledge-gardener suite and the two named
docs readers ran together: `# tests 40`, `# pass 40`, `# fail 0`.
Discovery also reports unmodelled populations; this is not a complete CI census
claim. The docs index was regenerated and `docs-index:check` passed.
Comment-load signal and source-size signal passed; the latter used the local
origin/main SHA explicitly to avoid the default git-fetch mutation. No source
files changed, so those size signals do not measure the report's correctness.
