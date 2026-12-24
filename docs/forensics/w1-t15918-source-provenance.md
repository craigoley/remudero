# W1-T15918 source task and producer/cache provenance

Inspected on 2026-12-18 at worker HEAD and local `origin/main`
`1eb500b1f2880bb0882e148cf703d9c095fcf9c9` (ahead/behind: 0/0).
A read-only `git ls-remote origin` query also returned that SHA for `refs/heads/main`.
The source report and its commit are recovered; the authoritative task record and
its intended comparison base are not. No private task fields or host state were read.

## W1-T15918 record search and source-run provenance

The supplied W1-T17338 contract is the available task record for this work; it has
no file:line citations to revalidate. Its three acceptance proofs target this new
report, which did not exist on `origin/main` before editing (`git cat-file -e`
returned 128). Thus those proofs did not already pass there.

Public record searches covered all tracked `plan/` paths, including
`plan/tasks.yaml`, `plan/tasks.d/`, and `plan/decisions.d/`, plus `MASTER-PLAN.md`.
Text-mode fixed-string searches found no W1-T15918 record at HEAD, source head
`b50929f9a13d5711172f95934e7a93e77b79a71a`, historical comparison main
`a22d02476360aacd204a0a6e642c1e3bd8744de9`, or pinned producer head
`886b76aae5fd2bc0b36758c07377e3a12d39980e`.
The same searches found `id: W1-T12236` at line 1 of
`plan/tasks.d/W1-T12236-a-restart-reads-each-open-pull-request-once-before-the-first-review.yaml`
at all four revisions, providing a positive control for the searched trees.

`git log --all -S 'W1-T15918' -- plan MASTER-PLAN.md` returned no commits.
The control history search for `id: W1-T12236` found
`4cf96bb64a381fb11cd598ca7135ab2423b1f841` and
`d9dd88f3198612f1e6cd8e8e597aec3278cbe609`.
The checkout is not shallow; its newest `plan/` commit is the inspected HEAD,
dated 2026-12-18T09:07:15Z. These findings establish absence in these public
trees and available ref history, not absence from an authoritative ops catalog
or from every historical remote ref.

The installed lookup distinguishes these outcomes: `findTaskInCatalogs` in
`src/lib/task-lookup.ts:208` first checks the public plan, then resolves the
configured destination and reads an ops snapshot at lines 224–234.
`planDestinationRepository` in `src/lib/plan-destination.ts:64` obtains that
destination from instance state. Host configuration and state are outside this
worker's read authority. No configured catalog identity, binding revision,
record path, or record bytes were obtained. The ops record is **inaccessible
here**, rather than proven absent. A PR body recovers public acceptance evidence,
but cannot establish the private record's original contents or amendment history.

| Evidence surface | Located identity and finding |
| --- | --- |
| Local source tracking ref | `refs/remotes/origin/run-W1-T15918-1797417899359` points to `b50929f9a13d5711172f95934e7a93e77b79a71a`. |
| Live refs queried | `refs/pull/22483/head` returns the same source SHA. `refs/heads/run-W1-T15918-*` and `refs/rmd-dispatch/W1-T15918` returned no matches; the returned main ref is a positive control for the query. This does not prove those refs never existed. |
| Source run | `run-W1-T15918-1797417899359`, confirmed independently by the local tracking ref and GitHub PR metadata. |
| Source revision | `b50929f9a13d5711172f95934e7a93e77b79a71a`, committed 2026-12-16T11:01:32Z, with exact `Remudero-Task: W1-T15918` trailer. |
| Source parent | `ffa4a281e431a791c3e2e7695ac38ae51be521ee`; this is also the source head's merge base with PR base SHA `a22d02476360aacd204a0a6e642c1e3bd8744de9`. |
| Published result | [PR #22483](https://github.com/craigoley/remudero/pull/22483): GitHub `get_pr_info` returned `merged: true`, merged at 2026-12-16T11:16:52Z, merge commit `7b61695c37141e24a5c87c5b8adfc2645094846d`, matching head/run and exact task trailer. |
| Saved artifact | `docs/recon/open-prs-rest-saved-producer-delta.md`; identical between source and merge revisions. The source commit and merge each add this report and update `docs/docs-index.json`, with no runtime changes. |

The PR body names the task **Recon the saved open-prs-rest producer and cache delta
before any scope amendment is drafted**. Its five acceptance items require a
pinned-head diff against origin/main, a hunk inventory by symbol, overlap with
W1-T15331 C1–C4, declaration-cost measurement, and one recommendation naming an
amendment target or a new implementation task with declared files. This is
located public title/acceptance evidence, not a recovered authoritative filing.

## producer and cache comparison against intended base

**Intended-base comparison: UNKNOWN.** Missing evidence is W1-T15918's
authoritative record and any bound source/base revision for its saved change.
The PR's public acceptance says origin/main, but does not bind the intended
historical main SHA. Neither the source parent, PR base SHA, nor the older
producer merge base can silently substitute for that missing intent.

The following comparisons are nevertheless reproducible from available commits:

| Comparison | Changed paths and finding |
| --- | --- |
| W1-T15918 source parent → source head | `git diff b50929f9a1^ b50929f9a1`: only the recon Markdown and `docs/docs-index.json`; no producer/cache implementation patch. |
| PR base → source head, branch changes | `git diff a22d024763...b50929f9a1`: the same two documentation paths. A direct two-tree comparison additionally shows `docs/fix-lane-path-not-changed-recurrence.md` absent on the older branch; it is not a deletion authored by W1-T15918. |
| Recon's historical main → pinned producer | `git diff a22d024763 886b76aae5 -- src/lib/open-prs-rest.ts`: ten hunks, 14 insertions and 68 deletions, describing replacement of newer main with the older pinned file. |
| Shared producer ancestor → pinned producer | Merge base is `a0366d420e480c7400c91637179c35a73fe5eb12`; `git diff a22d024763...886b76aae5 -- src/lib/open-prs-rest.ts` is empty. The pinned producer has no branch-only change against that ancestor. |

The pinned commit is a merge of main into
`run-W1-T15331-1796054425533`, not W1-T15918's source head. Its producer blob is
`35af404268a11ffe2f3f6cd02bdba559a7f4cf7b`. Historical comparison main and this
worker HEAD both have producer blob `340c0696083f5e2f90da4aacfd5db68ede3f1453`.
The direct diff's ten hunks cover these distinct surfaces:

| Symbols/surface | Older pinned file compared with historical main |
| --- | --- |
| `classifyScannerBlocker` (import and two filters) | Lacks the inline-note marker exclusion and scanner-only alert citation filtering. |
| `checkRunsRestArgs`, `readingEveryCheckRunAttempt` | Lacks all-attempt pagination support and its reader helper. |
| `HeadReadCounts`, `withHeadsInView`, `recordHeadReadCounts` | Lacks heads-in-view telemetry and persistence of that telemetry value. This is separate from the filing file cache. |
| `RestPrFile`, `hydratePlanFilingFilesSteps` | Lacks rename source-path fields, inclusion of `previous_filename`, and rejection of a rename without a valid source path. |
| `reviewReuseReachFactsSteps` | Generator is private rather than exported. |

Reading `git show 485008d2391788b3f024648ac09c87d671a361dd --
src/lib/open-prs-rest.ts` verifies that W1-T15331's landing adds the two rename
producer hunks. Available branch commits
`7a08d7df3540187d3ba9b0c838ebafe80f18c05d` and
`56fc62b60a22a8c31b3e5519839f97f6114534e2` contain the rename handling and
subsequent explicit malformed-path handling. They postdate the pinned merge.
These are located producer revisions; they are not a recovered W1-T15918 patch.

The cache implementation from `createPlanFilingFileCache` up to, but excluding,
`planFilingFileCacheKey` is byte-identical at the pinned producer, historical
comparison main, and worker HEAD (SHA-256
`5e50bd8ee1ccd5383299bbf6b34cdfce95e45eb62dae75fd0d5d26ee51e32ccf`).
Schema remains 1 (`src/lib/open-prs-rest.ts:1922`), accepting a head and nonempty
valid file list without producer-version provenance. Keys remain repository,
PR number, and head SHA. Thus the producer changed the meaning of a complete
rename list without changing this store format or invalidating earlier lists.

The runtime data path is present, not just an injected test seam:

1. GitHub's pull-request files endpoint can emit a renamed row with `filename`
   and `previous_filename`. The pinned hydrator retains only the destination;
   current cold hydration retains both paths (`open-prs-rest.ts:2131–2147`).
2. `createTickReadProducer` loads the real store at
   `src/lib/tick-read-worker.ts:291`, passes it into view dependencies at line
   424, then retains open PR entries and saves at lines 428–429.
3. `openPrViewSteps` supplies that store to the hydrator at lines 2497–2508.
   `hydratePlanFilingFilesSteps` returns an exact-head cached observation before
   any files request (`open-prs-rest.ts:2078–2086`). An unchanged head can
   therefore reuse a pre-rename destination-only list after restart.

W1-T12236's public criterion 5 explicitly requires exact-head file lists to
survive restart. That explains the durable producer of this possible stale
input; no hand-forged cache is needed to describe the path. This run inspected
code and ancestry, not a live cache or a new behavioral replay. The prior recon's
replay remains its reported evidence; surviving entries and incident frequency
are **UNKNOWN** here.

## scope amendment conclusion and evidence gaps

The evidence supports a bounded cache-upgrade concern, but **does not establish
an amendment to an identified existing task**. W1-T15918's located public
acceptance is reconnaissance; its saved commit changes documentation. There is
no recovered authoritative scope or intended-base binding that authorizes
adding runtime changes to that task, and no amendment is claimed to exist.

If an authorized filing addresses the cache concern, the precise implementation
scope evidenced here is `src/lib/open-prs-rest.ts` plus
`test/sweep/a-restart-reads-each-open-pull-request-once-before-the-first-review.test.ts`:
invalidate or distinguish pre-rename lists so they receive bounded rereads,
while preserving complete current-version exact-head hits across restart,
malformed-rename rejection, and existing review-lane behavior. The evidence does
not justify adopting the other historical-main differences listed above.
This identifies a candidate scope, not a filed task or approved amendment.

To settle the intended-base comparison, an authorized operator must recover the
W1-T15918 record at a bound catalog revision and any associated saved patch/base
binding, then compare those exact trees. To decide an existing-task amendment,
the target task and its current authoritative scope must also be available.
Production cache survival requires separate host evidence. None of those gaps
is evidence of absence, and this report changes no producer or cache behavior.

## W1-T15918 ops-catalog record-location

Task W1-T18495 asked for the authoritative W1-T15918 record to be located in the
ops catalog `craigoley/remudero-ops` at `refs/heads/main`, listing
`plan/tasks.d/` and recording its completeness flag.

### ops-catalog read outcome

- **Outcome: read refused before reaching the catalog. No listing was obtained.**
- Reason: every read-shaped `gh` call in this worker session was refused by the
  harness cadence floor (`deny-floor.sh`, W1-T3275, 180 s between reads) with
  no catalog response. Four attempts were made, including one after a 185 s
  wait; each refused attempt restarted the cooldown. The refusal is a harness
  cadence refusal, not a statement by the catalog.
- Pinned commit: **none**. Shard path: **none**. Blob sha: **none**.
- `plan/tasks.d/` listing completeness (`truncated`): **UNKNOWN**, never read.
- No acceptance block is quoted. No record is reconstructed from public trees,
  from the commit texts of `7b61695c37` / `b50929f9a1`, or from the sections
  above. Absence from public trees is not read as absence from the catalog.

The W1-T15918 record, its acceptance criteria and its intended comparison base
remain **UNKNOWN**. The gap named in the conclusion above stands unchanged.
A session able to make one ops-catalog read, with the cadence floor satisfied or
a broker live, should repeat the listing, search shards for `id: W1-T15918`, and
append the pinned commit, shard path, blob sha and verbatim acceptance block.
