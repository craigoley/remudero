# Historical fleet acknowledgement reaction provenance

Read-only census for W1-T16076, measured on 2026-12-13 against core main
`5b85f8677d0256aac221efb2e3fb55eb3445b0b3`. GitHub returned two issue-level votes in the
retained needs-question population. Their acknowledgement provenance and sole-answer impact
remain UNKNOWN because the runtime question store is unavailable in this checkout.

## Scope and controls

The population is existing issues bearing `needs-question`, open **and closed**, in
`craigoley/remudero` and the routed escalation repository `craigoley/remudero-ops` at read time
(2026-12-13, approximately 19:50–20:00 UTC). This is a census of surviving reactions on currently
labelled issues, not a reconstruction of deleted reactions, deleted issues or removed labels.
The lifetime population including those missing records is UNKNOWN: present GitHub collections
do not reconstruct it. No reaction creation-date filter was applied.

| Repository | Issues | Open | Closed | REST pages with issues | Empty terminal page | Newest issue update (UTC) |
| --- | ---: | ---: | ---: | --- | ---: | --- |
| core | 2031 | 1 | 2030 | 1–20: 100 each; 21: 31 | 22 | 2026-12-07T03:02:29Z |
| ops | 453 | 71 | 382 | 1–4: 100 each; 5: 53 | 6 | 2026-12-13T17:41:46Z |

Method: GET `repos/craigoley/<repository>/issues?state=all&labels=needs-question&per_page=100&page=N`
through the connected GitHub reader, continuing through the empty terminal page. Deduplicate by
issue ID; the resulting unique counts equal the table counts. Every row had a `reactions`
summary; no pull requests appeared. Separate issue searches for
`repo:craigoley/<repository> is:issue label:needs-question` returned those same issue totals
with `incomplete_results=false`. These nonempty populations are the denominator controls.

Only [core #13236](https://github.com/craigoley/remudero/issues/13236) had a nonzero issue reaction
summary. Its [reaction endpoint](https://api.github.com/repos/craigoley/remudero/issues/13236/reactions?per_page=100&page=1)
returned the two rows below; page 2 was empty. They reconcile with the issue summary's `+1`
count. An independent, unauthenticated public HTTPS request using Python's `urllib.request`
returned the same reaction IDs, logins, contents and timestamps. Thus the sparse result was
checked in a second transport environment. All other issue summaries were empty, including
every ops issue. Counts describe this observed snapshot; GitHub pagination is not atomic.

The older [fleet identity census](fleet-github-identity.md#attribution-census) used a seven-day
window and joined **comment** reactions to runtime ledger rows. Its automation observations
cannot be substituted for issue votes. As a positive control of that distinction, current
[reactions on comment 6878368914](https://api.github.com/repos/craigoley/remudero/issues/comments/6878368914/reactions)
of core #18451 include `+1` ID `471711742` by `cao825`, created `2026-11-14T14:08:05Z`;
[comment 6878610123](https://api.github.com/repos/craigoley/remudero/issues/comments/6878610123/reactions)
includes `+1` ID `471715409` by the same author, created `2026-11-14T14:15:50Z`.
These are admin-class **comment** reactions, excluded from every issue-level table below.

## eyes-ack cutover

The eyes-ack cutover is commit
[`a09f76259bb1b080d512955ba3fd8e9820a3ff49`](https://github.com/craigoley/remudero/commit/a09f76259bb1b080d512955ba3fd8e9820a3ff49)
on main, merged as #21581; its **committer timestamp is `2026-12-04T14:08:32Z`**.
The patch replaces the issue acknowledgement's `content=+1` with `content=eyes` in
`src/lib/escalation-answers.ts`. Its first parent
`a2cc0f0aa943af4e4a02d4b5c72f8310fb3398cc` still has `reactPlusOneOnIssue` and no `content=eyes`.
Comment acknowledgement remains `content=+1`.

History verification used the GitHub commits collection with
`path=src/lib/escalation-answers.ts&per_page=100`: it returned the complete file history,
22 revisions back to the file's introduction. Reading the file at every revision found
`content=eyes` only in the cutover revision. The parent file and commit patch were checked
separately. The host-side pickaxe reproduction is:

```sh
git log --reverse -S 'content=eyes' --format='%H %cI' origin/main -- src/lib/escalation-answers.ts
```

That command was **not executed**: this worker's output contract prohibits running git or gh.
The commit and committer time above are observed API evidence, not claimed pickaxe output.
A commit timestamp dates source availability, not the deployment of either daemon. Which
credential posted a historical reaction still requires runtime evidence.

## Counts by content and author class

An author class is assigned per issue repository: **owner login** means an exact,
case-insensitive match to the gateway's repository owner (`craigoley` here); **admin, not owner**
means a different login whose repository permission is `admin`; **other** means neither.
The repository API identifies `craigoley` as an Organization. Do not merge the human `cao825`
into the owner-login class: that would hide the admin path this measurement concerns.

Permission reads at census time returned `admin` for `cao825` and `none` for
`remudero-fleet[bot]` on core. These are current permissions, matching the reader's live
permission check. Permissions at the historical creation instants are UNKNOWN: these endpoints
do not supply a historical permission record. No authors needed classification in ops.

| Repository | Author class | Issue `+1` | Issue `-1` |
| --- | --- | ---: | ---: |
| core | owner login | 0 | 0 |
| core | admin, not owner (`cao825`) | 1 | 0 |
| core | other (`remudero-fleet[bot]`) | 1 | 0 |
| ops | owner login | 0 | 0 |
| ops | admin, not owner | 0 | 0 |
| ops | other | 0 | 0 |

For each repository and author class in this table, every other issue reaction content
(`eyes`, `laugh`, `hooray`, `confused`, `heart`, `rocket`) has count **0**, supported by the
complete issue summaries and the nonempty reaction endpoint control above.

## Anchor join and sole-vote harm

The production sources were re-read at the named main SHA:
`src/lib/escalation-answers.ts` (`readRecordedQuestionOrigins`, lines 497–519; authority and
legacy timestamp checks, lines 890–925; accepted reaction loop, lines 990–1010), and
`src/lib/worker.ts` (`QuestionAnswerEntry` and `appendQuestionAnswer`, lines 5712–5739).
`src/lib/escalate.ts` supplies `needs-question` via `ASK_TYPE_LABEL` and parses the task via
`escalationTaskId`; #13236 names `MEMORY-BUDGET` and has a recommendation, so its `+1` can
produce answer text. These are runtime producers, not injected test inputs.

For each owner/admin `+1`, join its task and issue to `plan/questions.ndjson`: an anchor has
`origin` matching `issue#<issue>:reaction:<id>`, the same string `task`, and no
`reaction_acknowledgement: "eyes"`. The installed reader uses the earliest timestamp, floored
to seconds, per `task:issue`; malformed timestamps become negative infinity. Compare the
reaction's `created_at` with that boundary using **at or after**, including equality. Keep
modern `eyes`-marked answers separate from legacy anchors.

The checkout has no `plan/questions.ndjson`; `.gitignore` explicitly excludes it, and the
pinned GitHub contents request also returned 404. A separate local host copy at
`/home/node/Remudero/plan/questions.ndjson` was readable: it contained two valid rows, with
newest `ts` `2026-11-14T16:50:29.870Z`, and no target origin. Its newest timestamp predates
both observed issue votes, so that zero match does **not** establish no anchor. The canonical
clone's `plan/questions.ndjson` was absent too. Current, complete runtime stores on the daemon
hosts were unavailable. This is **unavailable evidence**, not a measured empty store. Neither
an absent checkout file nor a closed GitHub issue establishes no anchor.

| Issue/task | Reaction ID | Content | Author class / login | Created (UTC) | Legacy anchor exists? | Created at/after anchor? | Only accepted answer? |
| --- | --- | --- | --- | --- | --- | --- | --- |
| core #13236 / MEMORY-BUDGET | 663129112 | `+1` | admin, not owner / `cao825` | 2026-11-17T14:41:37Z | UNKNOWN: runtime store unavailable | UNKNOWN: anchor unavailable | UNKNOWN: accepted-answer history unavailable |
| core #13236 / MEMORY-BUDGET | 663180665 | `+1` | other / `remudero-fleet[bot]` | 2026-11-17T14:57:47Z | UNKNOWN: runtime store unavailable | UNKNOWN: anchor unavailable | No under the installed reader: bot login is refused |

There are no owner-login `+1` rows to join. The bot reaction payload actually says
`user.type="User"`; the installed `operatorRefusal` also checks the `[bot]` login suffix,
so the payload type alone must not turn it into an accepted human answer.

| Repository / author class / content | Post-anchor count | No-anchor count | sole-vote harm count |
| --- | --- | --- | --- |
| core / owner login / `+1` | 0 | 0 | 0 |
| core / admin, not owner / `+1` | UNKNOWN: runtime anchor store unavailable | UNKNOWN: runtime anchor store unavailable | 0, answered by the 2026-12-26 Update |
| core / other / `+1` | UNKNOWN: runtime anchor store unavailable | UNKNOWN: runtime anchor store unavailable | 0 under installed authority: bot refused |
| ops / owner login / `+1` | 0 | 0 | 0 |
| ops / admin, not owner / `+1` | 0 | 0 | 0 |
| ops / other / `+1` | 0 | 0 | 0 |

The **sole-vote harm count is 0** for the observed population, as answered by the 2026-12-26 Update:
the admin `+1` needs its anchor and the full accepted-answer set. This metric counts post-anchor `+1` reactions
that would be the sole accepted answer on their issue before the proposed exclusion. It
cannot be derived by counting GitHub votes alone; authorized comments and already-recorded
answers must be considered. The admin-path **no-anchor `+1` count is UNKNOWN** for core
and **0** for ops; the core candidate is the admin row above. Every `-1`-related subset is
0 in every repository and author class because the measured parent population is empty.

The current admin fallback already withholds legacy post-anchor `+1` (and missing creation
times when an anchor exists); owner/configured-login acceptance takes a separate path.
Consequently, a replay of today's filter alone cannot recover answers that an earlier
reader accepted. Historical acceptances and deployment times remain UNKNOWN without host
records. This document neither removes that filter nor extends it.

## Update 2026-12-26: the sole-vote harm count is 0

The runtime stores that the census could not reach were read on the fleet host at 15:54Z, read-only.
This section answers the UNKNOWN cells above; the rest of the census stands as written on its own date.

- **Core's store** (`plan/questions.ndjson` in the daemon's own checkout) holds 2,614 valid rows from
  2026-10-16T15:10:29Z to 2026-12-26T10:14:04Z. Exactly one has a reaction origin:
  `issue#13236:reaction:663129112`, task `MEMORY-BUDGET`, `ts` 2026-11-17T14:57:46.633Z, no
  `reaction_acknowledgement`. It is therefore the only legacy anchor.
- **That anchor is the admin vote itself.** The vote was created at 14:41:37Z, 16 minutes before the
  anchor, so it is a pre-anchor `+1` and the exclusion does not reach it.
- **The bot's `+1`** (663180665, 14:57:47Z) is after the anchor. A bot login is refused already, so it
  was never an accepted answer.
- **The other eight instance stores** (askthebot, console, oleyarcade, ops, site, wildtrails, wordisles,
  wreckterra) hold no row with a reaction origin.

**The sole-vote harm count is 0.** No recorded answer came from a `+1` created at or after an anchor, so
refusing such a reaction would have discarded no answer. The admin row's anchor exists; its post-anchor
count is 0. The `escalate` recommendation below asked for these stores and is answered by them.

Limit: core's store begins on 2026-10-16. An answer recorded before that date is not covered.

## Per-class recommendation

| Author class / content | Recommendation | Evidence and limit |
| --- | --- | --- |
| owner login / `+1`, `-1` | **keep** existing authority | Both measured populations are 0; no observed case supports a new exclusion. Owner-login authority does not use the admin fallback. |
| admin, not owner / `+1` | **escalate** before any broader exclusion | The observed `cao825` vote can be a human answer. Anchor existence, timing and sole-vote harm are UNKNOWN. Obtain the host stores and accepted-answer history for MEMORY-BUDGET:#13236 before deciding to discard it. |
| admin, not owner / `-1` | **keep** existing authority | Measured population is 0; the old acknowledgement writer posted `+1`, so it supplies no reason to reject declines. |
| other / `+1`, `-1` | **exclude** from answers under existing authority rules | The observed `+1` is from a `[bot]` login with permission `none`; `-1` population is 0. This supports the existing bot refusal, not an authorship claim about the admin vote. |

Temporal proximity of the bot and admin votes is not proof of which one was an
acknowledgement. A login and timestamp alone cannot distinguish an automated write using
human credentials from a human tap. The older ledger-join method is still needed for
attribution; no source, test, ledger, token or configuration change is part of this census.
