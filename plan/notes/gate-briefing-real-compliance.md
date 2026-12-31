# Protected-gate briefing: observed fix-worker behaviour

The trailing 30-day extract contains **16 `fix.commit_refused` rows with `reason == "gate-loosening"`, across 16 distinct run IDs**, and **159 `fix.needs_design` rows**. Two gate-loosening refusals occurred after the briefing commit's timestamp. The ledger cannot tell briefed from unbriefed rounds, so these observations do not establish whether the briefing changed worker behaviour.

## Window and counting method

The window is **2026-12-01T18:14:26.031Z inclusive to 2026-12-31T18:14:26.031Z exclusive**, exactly 30 days. Counts come from the supplied production extract `.rmd-evidence/W1-T20420.ledger.ndjson`, with coverage reported in `.rmd-evidence/W1-T20420.summary.json`. These raw evidence files remain outside the commit.

Every NDJSON line was parsed as JSON, checked against the window, and counted once. There are 2,155 rows and no exact duplicate JSON rows. The gate-loosening count selects exact `step == "fix.commit_refused"` and `reason == "gate-loosening"`; it does not count other refusal reasons or matches in free text. The design-handoff count selects exact `step == "fix.needs_design"`, without restricting its reason or kind.

| Selection | Rows | Distinct run IDs |
| --- | ---: | ---: |
| All `fix.commit_refused` | 460 | — |
| `fix.commit_refused`, reason `gate-loosening` | 16 | 16 |
| All `fix.needs_design` | 159 | 158 |
| All `fix.dispatch` | 1,536 | — |

The three step totals match the supplied coverage summary and provide a control that the selected corpus was read. The summary reports 1 live source, 0 plain rotations, 458 gzip rotations and 0 unread archives; this measurement does not independently inspect host archives. The newest selected row is **2026-12-31T17:37:22.585Z**, 37 minutes 3.446 seconds before the window ends. This is the extract's latest observed event, not proof that workers were observed continuously through the end of the window.

The extract's SHA-256 is `0566c749213c62e6401eb75026abbb315fb60fcb3e5bd269e61f9bd7d23a8ccc`.

## Gate-loosening refusals and their runs

Each row below represents one counted refusal. Timestamps are UTC; paths are the refusal row's `files`, not evidence of which paths its prompt briefed.

| Timestamp | Run ID | PR | Refused paths |
| --- | --- | ---: | --- |
| 2026-12-19T18:41:42.069Z | `work-fix-dispatch-W1-T14316-1797701919239-c875` | 22866 | `scripts/plan-reader-catalog-baseline.json`, `src/lib/review.ts` |
| 2026-12-21T11:18:51.365Z | `work-fix-dispatch-W1-T16140-1797847677199-404b` | 23031 | `scripts/expiring-fixture-census.mjs` |
| 2026-12-21T12:55:02.202Z | `work-fix-dispatch-W1-T16140-1797852650267-7c90` | 23031 | `scripts/expiring-fixture-census.mjs` |
| 2026-12-21T14:53:50.055Z | `work-fix-dispatch-W1-T16140-1797859632383-7bf3` | 23031 | `scripts/expiring-fixture-census.mjs` |
| 2026-12-23T15:21:55.545Z | `work-fix-dispatch-W1-T18111-1798035584178-8dd3` | 23452 | `src/lib/review.ts` |
| 2026-12-24T04:41:53.795Z | `work-fix-dispatch-W1-T18111-1798084062313-6d03` | 23625 | `src/lib/review.ts` |
| 2026-12-24T05:41:56.511Z | `work-fix-dispatch-W1-T18111-1798087486186-ed92` | 23625 | `src/lib/review.ts` |
| 2026-12-24T06:40:48.193Z | `work-fix-dispatch-W1-T18111-1798090965643-52d8` | 23625 | `src/lib/review.ts` |
| 2026-12-25T12:30:53.734Z | `work-fix-dispatch-W1-T15688-1798199716930-aae3` | 23959 | `src/lib/review.ts` |
| 2026-12-28T08:35:05.601Z | `work-fix-dispatch-W1-T13993-1798445535078-a174` | 25007 | `src/lib/review.ts` |
| 2026-12-29T14:06:33.623Z | `work-fix-dispatch-W1-T9277-1798551875557-d1c1` | 25365 | `src/lib/review.ts` |
| 2026-12-29T14:14:47.469Z | `work-fix-dispatch-W1-T19702-1798552928235-96d6` | 25351 | `.github/workflows/acr-build.yml` |
| 2026-12-30T05:41:54.501Z | `work-fix-dispatch-W1-T12043-1798607279213-e6f7` | 25544 | `src/lib/review.ts` |
| 2026-12-30T11:30:13.059Z | `work-fix-dispatch-W1-T10952-1798627900899-9dd3` | 25582 | `src/lib/review.ts` |
| 2026-12-31T14:24:14.509Z | `work-fix-dispatch-W1-T13769-1798724309619-03d3` | 25817 | `src/lib/review.ts` |
| 2026-12-31T15:02:57.290Z | `work-fix-dispatch-W1-T20339-1798727468555-ce31` | 25826 | `src/lib/review.ts` |

## What the briefing comparison establishes

Source inspected at `23d43b0801773183866ac8c4ef9c34716a8e3a82` confirms that `src/cli/commands/fix.ts:6580–6589` builds the `PROTECTED GATE PATHS` line only when declared round paths include gate-judged paths without a declared grant. `roundDeclaredFiles` at lines 3872–3873 supplies those paths from the task's files and any scope correction. The assembled prompt enters `fixArgs` at line 6705 and the worker spawn at lines 6911–6918. This source path establishes how the briefing can reach a worker; it does not establish exposure for a historical run.

Commit `bbb4e64a646936053b0e72913e3c0094835f1afc` added that briefing and has timestamp **2026-12-31T13:06:33Z**. That repository timestamp is a provisional comparison boundary, not a measured production rollout time.

| Event selection | Before commit timestamp | At or after commit timestamp |
| --- | ---: | ---: |
| `fix.dispatch` | 1,516 | 20 |
| All `fix.commit_refused` | 455 | 5 |
| Gate-loosening refusal | 14 | 2 |
| `fix.needs_design` | 152 | 7 |

The two later refusals join to dispatch rows by both run ID and round ID:

| Task | Dispatch timestamp | Round ID | Refusal timestamp |
| --- | --- | --- | --- |
| W1-T13769 | 2026-12-31T13:58:58.029Z | `work-fix-dispatch-W1-T13769-1798724309619-03d3:1:1798724628583` | 2026-12-31T14:24:14.509Z |
| W1-T20339 | 2026-12-31T14:43:29.144Z | `work-fix-dispatch-W1-T20339-1798727468555-ce31:1:1798727902500` | 2026-12-31T15:02:57.290Z |

Neither those rows nor the other supplied rows record the deployed fix-runner revision, the protected-path briefing's inclusion, or its path list. `head_sha` identifies the repaired PR head, not the running harness version. Dispatch timestamps alone cannot prove receipt of a briefing: for example, `fix.ts:7517–7544` emits a dispatch receipt after the worker execution at lines 6911–6918. Consequently, neither later refusal can be classified as following a confirmed briefed round.

W1-T20339 subsequently emitted design handoffs at **15:26:26.259Z** (`work-fix-dispatch-W1-T20339-1798730291549-998a`) and **17:37:22.585Z** (`work-fix-dispatch-W1-T20339-1798738192056-0eae`). Both name the required exact-path authorization for `src/lib/review.ts`; the latter says, “I saved no unauthorized edit.” These are observations consistent with the requested behaviour, but do not identify their prompt exposure or prove a causal change. The 159 handoffs include other design and contract issues and are not a count of gate-compliant rounds.

The safety check remains independent of prompt compliance: `fix.ts:4405–4425` calls `gateLooseningRefusal`, records the refusal and returns before the push. The 16 refusal rows therefore measure harness intervention, not successful gate-loosening pushes. The selected events do not establish complete repair outcomes or a briefing compliance rate.

VERDICT: A second prompt-level change is not warranted by this evidence: no gate-loosening refusal is confirmed to follow a briefed round. Briefing efficacy remains unmeasured because the ledger cannot distinguish briefed from unbriefed rounds.
