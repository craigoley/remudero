# Escalation filing and reason quoting

Private issue routing and quoted refusal evidence use the shared escalation API; public ops review reasons use fixed categories.

Source comparison at `2f57ada656e1f652a6d9ad8796f7f03f359348cd`, against the locally stored
`origin/main` (`5a95ba27cf`, one commit ahead). The report path and both pattern
labels were absent from that main snapshot before this change. Evidence below
comes from the checkout and the actual patches for `46c9b473ed` (W1-T15071,
#22893) and `6246de6b7b` (W1-T14859, #22895); this is not a live filing audit.
Line references describe the inspected checkout; symbols are the durable anchors.

## Filing through the shared gateway

Escalation filing pattern: construct an escalation with evidence, options and a recommendation, then pass it to the shared escalation API with a routed issue gateway; the refusal-cluster production call site is `refusalClusterPorts().escalate` in `src/lib/refusal-clusters.ts:167`.

`46c9b473ed` added the registry route and visibility gate to the sync, async and
GraphQL issue gateways in `src/lib/escalate.ts`. It also added the registry parser
field in `src/lib/instance-registry.ts` and route helpers in
`src/lib/plan-destination.ts`. The current flow retains those components:

1. `runMeasurementCadenceReportAsync` calls `clusterRefusalReasons`
   (`src/lib/measurement-cadence.ts:3279`). The cluster loop calls
   `ports.escalate(escalation(...))` (`src/lib/refusal-clusters.ts:347`). The
   `escalation` builder at line 279 supplies class `BLOCKED`, subject
   `HARNESS-GAP-<key>`, two options, a recommendation and a consequence.
2. The default port calls `escalateAsync` with the state directory's ledger path
   and `ghIssueGatewayAsync`, built from the checkout's resolved owner/repo and
   `escalationDestinationAt(stateDir)` (lines 101–104 and 167–168). This is a
   production path, independent of the test's injected escalation collector.
3. `escalationDestinationAt` gives the explicit `RMD_ESCALATION_REPOSITORY`
   precedence over the configured plan destination. `withRegistryRoute` consults
   the registry only for a genuinely unrouted result; a malformed explicit value
   or unreadable destination stays unfiled (`src/lib/escalate.ts:2613–2633`).
4. `registryEscalationRoute` reads the module checkout's tracked
   `.remudero/daemon-instances.yaml` by default
   (`src/lib/plan-destination.ts:160–181`). `registryEscalationRepository`
   matches one non-retired row by `github_repo` (else `repo`), ignoring case,
   and validates its `escalation_repository`
   (`src/lib/instance-registry.ts:368`). For example, the current `site` row
   supplies `craigoley/remudero-ops` at registry line 87. Core and ops do not
   declare that field; do not infer every instance's host configuration from
   the all-instances test fixture.
5. A registry-named route carries `checkPrivate: true`. The gateways require a
   successful `.private` response before writing, caching positive confirmation
   for 60 seconds; public or unreadable visibility refuses filing with a reason
   (`privacyRefusalSync` / `privacyRefusalAsync` in
   `src/lib/plan-destination.ts:233–275`). This added check applies to the
   registry route, not automatically to every explicit destination.
6. `createEscalationIssue` renders the body and calls `deps.issues.create`
   (`src/lib/escalate.ts:2046–2047`). Routed gateways stamp
   `**Code-Repository:**` and scope shared-pool reads to the originating
   repository. `escalationIssueRepositories` retains the routed repository and
   legacy code repository for readers (line 2677).

Reuse `test/inbox/every-daemon-instance-files-its-escalations-in-private-ops.test.ts`:
`W1-T15071 criterion 1` checks parsing, sync and async filing, repository stamps,
reader routes and shared-pool scoping; GraphQL coverage here checks routing,
not a GraphQL create. `W1-T15071 criterion 2` checks invalid destinations,
public/unreadable visibility, no issue calls and `escalation.not_filed` reasons.
Both tests were introduced by the cited filing patch and remain at lines 82
and 123. They use fake GitHub transport; they do not prove deployed visibility.

## Quoting evidence and publishing reasons

Quoted reason pattern: refusal-cluster escalation details quote each task's latest `report_excerpt` (falling back to `reason`, then `report unavailable`) as Markdown evidence; `src/lib/refusal-clusters.ts:345–347` implements it, and `W1-T14813 criterion 1: cadence judges the latest reports of distinct tasks and opens one quoted harness gap` in `test/fix-lane/a-refusal-reason-shared-across-tasks-escalates-once-as-a-harness-gap.test.ts:40` asserts the quoted report and fallback reason.

The cluster reader selects the latest eligible verdict per distinct task within
the window and after the prior pass watermark (lines 298–310). Production
producers include `noPrVerdict`, which records the worker report excerpt
(`src/cli/commands/run-task-verb.ts:2430–2457`), and the PR-opening refusal
handler, which logs `stage: "pr_open.refused"` and a bounded error reason
(lines 7728–7732). The judge receives these reports as untrusted evidence.
The detail formatter prefixes the initial excerpt with `> ` and subsequent
lines with `> ` unless already starting with `>`. It retains the task label
and the stable `<!-- refusal-cluster:<key> -->` marker.

Criterion 1's fixture proves an obsolete, out-of-window and future report is
excluded, a PR-opening refusal's reason reaches the prompt and detail, exactly
one escalation is collected, and input rows remain unchanged. It asserts a
quote prefix for the report, but does not independently exercise multiline
continuation formatting. `W1-T14813 criterion 2` (line 67) covers quiet task
causes, under-bound groups, single-task repetition and an already-open cause.
The source requires a harness-labelled group at or above its measured bound
(minimum three distinct tasks) before opening an issue.

`6246de6b7b` did **not** introduce that blockquote formatter. Its reason pattern
is a separate publication boundary: `opsPublicUnmetReason` builds a public
reason solely from fixed proof-state, downgrade and floor-category strings
(`src/lib/review-evidence-record.ts:98`). `renderReviewEvidenceRecord` uses it
for unmet, non-holdout ops criteria (lines 119–131), while
`opsReviewCommentBody` adds the same reason under each visible FAIL
(`src/cli/commands/review.ts:1771–1779`); `runReview` selects that body for an ops
task at line 3631. Raw record reasons, proof output and findings are not copied
into those public ops surfaces. Current code prioritizes `reviewerUnmet` over
`floorMet === false`, after a semantic downgrade; the cited patch originally
checked the floor first. Public-catalog full reasons and blank holdout reasons
remain separate cases.

Reuse `test/review/a-failed-ops-review-names-a-public-reason-for-each-unmet-criterion.test.ts`:
`W1-T14859 criterion 1` (line 146) drives the real review and evidence writers
through fake GitHub transport and compares both fixed-category reasons;
criterion 2 (line 171) positively places a sentinel in host evidence and verifies
it is absent from both published surfaces; criterion 3 (line 196) preserves
public full reasons and blank holdout reasons. The cited patch also updates
`W1-T15077 criterion 2` in
`test/review/a-failed-ops-task-review-publishes-its-findings-to-private-ops.test.ts`
to expect the new nested public reason while keeping private finding text out.

The similarly named `quotedReason` in `src/lib/escalation-catalogue.ts:1486`
formats starvation verdict reasons as bounded inline code with PR references
rewritten. It is neither the refusal-cluster blockquote formatter nor a change
introduced by either cited patch; reuse the cluster and review tests above for
the patterns documented here.
