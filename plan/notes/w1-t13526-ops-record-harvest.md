# W1-T13526 ops record harvest

Repository searched: **craigoley/remudero-ops**.
Observed: 2026-12-21, approximately 08:08–08:12 UTC.

Searched against sha: 900dffc96bd2c2c21d50f3227b1b04f3ab0b4e39 (live ops origin/main; default branch: main).

## Snapshot and local-checkout comparison

Fetched the live repository metadata, main ref, branch refs and immutable main tree through
GitHub connector REST GET requests before searching. The API identifies main as the default
branch. [Main snapshot](https://github.com/craigoley/remudero-ops/tree/900dffc96bd2c2c21d50f3227b1b04f3ab0b4e39).

No git fetch was run: this worker is forbidden to run git commands that write. The read-only
`git ls-remote --symref https://github.com/craigoley/remudero-ops.git HEAD 'refs/heads/*'`
attempt failed authentication; the authenticated connector GET of
`repos/craigoley/remudero-ops/git/matching-refs/heads/` supplied all 19 current branch refs
and their SHAs instead. Nothing was written to remudero-ops.

This checkout belongs to **craigoley/remudero**, whose HEAD and cached origin/main both equal
`c14c8508c113416b33d682668455456978b30bd7`. The earlier recon's named core commit,
`d3bbaab027eb82e02b96d7af6db2325a34dc1848`, is available locally: `git show` dates it
2026-12-09. Exact-path `git ls-tree` reads at that commit and current HEAD both lack the ops
task YAML below. They are reads of core, not evidence that an ops checkout was stale.

The earlier **ops checkout HEAD is unavailable**. Whether the recorded ops main SHA is newer
than that local ops HEAD is therefore unknown; staleness is **not established**. Comparing
core and ops SHAs cannot settle ancestry. The remote record's presence is established
independently of that explanation.

Before writing this note, the six acceptance markers could not pass on cached core
origin/main: `git ls-tree origin/main -- plan/notes/w1-t13526-ops-record-harvest.md`
returned no file. Its path history since this task's filing was also empty.

## Default-branch staging/ searched

Read `GET repos/craigoley/remudero-ops/git/trees/900dffc96bd2c2c21d50f3227b1b04f3ab0b4e39?recursive=1`.
The response reported `truncated: false` and 5,289 tree entries. Its entire staging/
blob population consists of these two files; both were fetched at the pinned SHA and
searched in their paths and decoded UTF-8 contents for the literal `W1-T13526`:

| Path | Blob SHA | Match |
|---|---|---|
| staging/installer-baseline-20261024/daemon-instances.yaml | `6e4c5db61d0509165c7103ed263d45a14e4d0cbb` | none |
| staging/installer-baseline-20261024/manifest.json | `ab8cf5dfd99de05694cfb01ebbcc99e8fbe87ed9` | none |

Positive controls: both files returned nonempty content (registry and installer manifest);
the same complete tree contains the authoritative W1-T13526 task path. The zero answers
only whether **current main staging** contains this task ID, not whether staging ever did.

## Remote branches searched

The complete matching-refs response supplied the following 19 current branches. Each
branch **name** was searched for `W1-T13526`; none matched. The returned main ref is the
positive enumeration control and agrees with the separately fetched main ref.

| Branch | Observed head SHA |
|---|---|
| claude/ledger-evidence-backfill-1797342014 | `aef3d63845d937730c27e9aaf4e4df4a1b477d66` |
| decisions-landing-craigoley-remudero-ops-default-ef22dfffbeee | `4fc0706bb62b4691f17230c11097ac7c4896320d` |
| feedback-landing | `f4757c827a321aa2aa60e08b0088ad2d77e8d5aa` |
| main | `900dffc96bd2c2c21d50f3227b1b04f3ab0b4e39` |
| plan-move-batch-1795621620945 | `5a3e287136e7c8160f4c4bb3dfa0eccdb7e4321a` |
| plan-w1-t16360-t16361 | `3185e4d31baf673877ce95ae147786c605cdf89c` |
| review-findings-landing | `1d339fdc6afe685304ad8847a058f185675f7bb6` |
| review-reasons | `7c7f6f127d575217b3a0f3c0796e3dbe29db48af` |
| run-W1-T14555-1796273966796 | `7efb2aee3b8cf62a4d94f30685620a83c67e49af` |
| run-W1-T14555-1796280150819 | `77abd594156168f34b3b2930e0a6fc2589335ac0` |
| run-W1-T14555-1796281598439 | `c3f45df0cefe8640779d47da858e3c12df008ec8` |
| run-W1-T14555-1796283723299 | `b7d7ff3ddbb49663442494b7d5621f73a509f4c8` |
| run-W1-T14555-1796285114312 | `730b95d4d1052dd50a3f3ffba947abfeeb61bd4e` |
| run-W1-T14864-1795635948228 | `51ddd9b666338b7e7f5517c1d5ffde16db5c79fe` |
| run-W1-T17564-1797793831683 | `4bfe14acc40fa769b8ef2ddf1759ec47a5a04f68` |
| run-W1-T17564-1797802048936 | `962029df3c474a1c0ed2a97bc12dfb58748b886f` |
| run-W1-T17564-1797804554133 | `524726d6c0d602be12c4163a2a5a45e797ff959f` |
| run-unfiled-1797839173000 | `28786022f35c9afcce6a4b228f923900cd673e1a` |
| task-files-landing-craigoley-remudero-ops-default-ef22dfffbeee | `193b7a8463b1496ae5421fd203ac843b417b55b0` |

This search covers current branch names. It does not claim to search every branch's file
contents or enumerate deleted branches. Historical PR heads remain searchable below.

## Pull request history searched

Searched **open, closed and merged** PR titles and bodies with REST GET issue search:
`repo:craigoley/remudero-ops is:pr "W1-T13526" in:title,body`, with no state restriction
and `per_page=100`. The response had `total_count: 10`, `incomplete_results: false`,
and all ten items on its first page: nine merged, one closed without merge, zero open.
The positive control is filing PR #100, whose body names W1-T13526.

Fetched each of those ten PRs individually and its complete paginated changed-filename
list. The table records matches in titles/bodies and which candidates also match changed
paths. For merged PRs the SHA is the merge commit; for closed unmerged #942 it is the head,
not its API-generated test merge SHA.

| Record | API disposition | SHA | W1-T13526 relationship |
|---|---|---|---|
| [Ops #99](https://github.com/craigoley/remudero-ops/pull/99) | merged 2026-11-18T00:38:07Z | `c092780c3ca4c1f5ffd23574ab9b782c6acd1184` | Original fault discussed in body; no changed path contains W1-T13526. |
| [Ops #100](https://github.com/craigoley/remudero-ops/pull/100) | merged 2026-11-18T00:38:09Z | `541a711f1754b74f0f3e1c05efc2996b01d1ad4c` | Files the authoritative W1-T13526 YAML. |
| [Ops #624](https://github.com/craigoley/remudero-ops/pull/624) | merged 2026-11-24T12:23:45Z | `8c3bf323c69f51d2755a3e052f11cb08ce2737ac` | Amends the authoritative W1-T13526 YAML. |
| [Ops #942](https://github.com/craigoley/remudero-ops/pull/942) | closed, unmerged | `c008b92fe6bbe06027cb494f32e9ae362ebd2452` | Earlier reconciliation; changes the authoritative YAML; closed without merge. |
| [Ops #1076](https://github.com/craigoley/remudero-ops/pull/1076) | merged 2026-11-27T01:48:16Z | `9e3d4173c1b7763b822dd1a51ea9b925b3d51506` | Merged reconciliation; changes the authoritative YAML. |
| [Ops #1101](https://github.com/craigoley/remudero-ops/pull/1101) | merged 2026-11-27T06:06:46Z | `1c42d51ce382da7d6f29a5095f1eda211441b52c` | Files the W1-T15088 locate-record follow-up; changed path contains W1-T13526. |
| [Ops #1102](https://github.com/craigoley/remudero-ops/pull/1102) | merged 2026-11-27T06:16:50Z | `1f10e21ded79c76711f843138aa63509a87d43de` | Files W1-T15089 and W1-T15090 follow-ups; task ID appears in title/body, not changed paths. |
| [Ops #3738](https://github.com/craigoley/remudero-ops/pull/3738) | merged 2026-12-10T18:48:18Z | `fd138f04c68bc34b84efea3397be6c9c5b901bd7` | Files this harvest task; changed path contains W1-T13526. |
| [Ops #3966](https://github.com/craigoley/remudero-ops/pull/3966) | merged 2026-12-12T12:51:16Z | `42aaf4349dde46a96f75f85c103d1c38f52a8011` | Mentions the earlier locate-record task in body; no changed path contains W1-T13526. |
| [Ops #3968](https://github.com/craigoley/remudero-ops/pull/3968) | merged 2026-12-12T12:58:27Z | `b92beff13291a9c42239b4666f1f596f91ab769b` | Withdraws W1-T15088; changed path contains W1-T13526. |

Also searched the authoritative YAML's commit history at the pinned ops main using
`GET repos/craigoley/remudero-ops/commits?sha=900dffc96bd2c2c21d50f3227b1b04f3ab0b4e39&path=plan/tasks.d/W1-T13526-a-selector-shadow-miss-with-no-changed-paths-is-never-filed-with-a-sha-edge.yaml&per_page=100`.
All three returned commits are #100, #624 and #1076 above. This independently finds the
merged path history; #942's changed-file list preserves the unmerged attempt.

The same all-state title/body search in **craigoley/remudero** returned one result,
`incomplete_results: false`: [core #20661](https://github.com/craigoley/remudero/pull/20661).
Its individual PR GET confirms `merged: true`, merged at 2026-11-24T13:02:01Z,
merge SHA `f769684d910ed9974a6881e53281252f57f4d663`, head SHA
`94160d7ccdf5ee5a1ff77304eed6f13363ba5ae6`, and the exact body trailer
`Remudero-Task: W1-T13526`. The local merge commit is readable with `git show`.
Its changed-file list contains the selector-shadow gardener, two tests, and the ledger
step baseline. PR metadata, rather than the ops status field, establishes implementation merge.

Changed-path inspection covers all title/body matches plus the authoritative YAML's
main history. It is not an exhaustive file-list scan of every unrelated PR; a PR with
the ID only in changed paths and absent from both candidate sources could be missed.
The search likewise does not prove absence from deleted branch contents.

## Records located

The authoritative record is
[plan/tasks.d/W1-T13526-a-selector-shadow-miss-with-no-changed-paths-is-never-filed-with-a-sha-edge.yaml](https://github.com/craigoley/remudero-ops/blob/900dffc96bd2c2c21d50f3227b1b04f3ab0b4e39/plan/tasks.d/W1-T13526-a-selector-shadow-miss-with-no-changed-paths-is-never-filed-with-a-sha-edge.yaml),
blob `6ac9519eac9d51ea2fd0d860a54086380b4a74be`; its content was fetched successfully.

Two additional main-tree paths contain the ID:
`plan/tasks.d/W1-T15088-locate-w1-t13526-s-task-yaml-in-the-ops-catalog-and-report-its-acceptanc.yaml`
and
`plan/tasks.d/W1-T16531-recon-find-the-w1-t13526-records-that-a-stale-local-checkout-cannot-show.yaml`.
These are related recon records, not alternate implementation records. Follow-up filings
W1-T15089 and W1-T15090 are connected by ops #1102.

Result: found plan/tasks.d/W1-T13526-a-selector-shadow-miss-with-no-changed-paths-is-never-filed-with-a-sha-edge.yaml at 900dffc96bd2c2c21d50f3227b1b04f3ab0b4e39; related paths plan/tasks.d/W1-T15088-locate-w1-t13526-s-task-yaml-in-the-ops-catalog-and-report-its-acceptanc.yaml and plan/tasks.d/W1-T16531-recon-find-the-w1-t13526-records-that-a-stale-local-checkout-cannot-show.yaml at the same SHA; ops PR records #99 (c092780c3ca4c1f5ffd23574ab9b782c6acd1184), #100 (541a711f1754b74f0f3e1c05efc2996b01d1ad4c), #624 (8c3bf323c69f51d2755a3e052f11cb08ce2737ac), #942 (c008b92fe6bbe06027cb494f32e9ae362ebd2452), #1076 (9e3d4173c1b7763b822dd1a51ea9b925b3d51506), #1101 (1c42d51ce382da7d6f29a5095f1eda211441b52c), #1102 (1f10e21ded79c76711f843138aa63509a87d43de), #3738 (fd138f04c68bc34b84efea3397be6c9c5b901bd7), #3966 (42aaf4349dde46a96f75f85c103d1c38f52a8011), #3968 (b92beff13291a9c42239b4666f1f596f91ab769b); merged core #20661 (f769684d910ed9974a6881e53281252f57f4d663). No match in current main staging/ or current branch names; historical ops-checkout staleness remains unestablished.
