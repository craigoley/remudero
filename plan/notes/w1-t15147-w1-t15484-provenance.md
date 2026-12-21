# W1-T15147 and W1-T15484 provenance

W1-T15147 authoritative record: the task shard under `remudero-ops/plan/tasks.d/`,
blob `7212351c9e60e6c0c280d599a748948c9acf6ea4` at catalog snapshot
`b9f9e896cb92c5234f918e856509c815d20c59cb`. [W1-T15147 catalog shard][15147-record]

follow-up disposition: supported as a technical connection through W1-T11060.
PR #21949 changed the exact regression cited by W1-T15147's finding. The filing
evidence gives W1-T15484 a separate origin in the scope deadlock on PR #21349.
[#21949] · [#21349] · [W1-T15484 catalog shard][15484-record]

## What W1-T15147 followed up

The shard traces to the November 24 follow-up from run
`W1-T11060-1795535121808` at `8cc17d77cb818eeb1f850aee8bd43735ded5f643`.
The run reported that the brief pointed to the wrong place and asked where to
find W1-T11060's task record. Ops PR #1177 ratified that follow-up on November 27
and filed W1-T15147 to document the finding. [Ops #1177]

At the originating run's head, the public plan's W1-T11060 reference was in
W1-T11097's rationale, which listed it as a queued task. The authoritative
W1-T11060 shard had already moved to the ops catalog earlier that day. Ops PR
#618 added it there and PR #20652 removed it from the public plan.
[W1-T11097 rationale][11097-reference] · [W1-T11060 catalog shard][11060-record] · [Ops #618] · [#20652]

PR #22390 merged W1-T15147 on December 15 as `9fe81ed255`. Its
`docs/w1-t11060-record-location.md` describes the local plan search and cites
the W1-T11060 regression. The catalog and migration commits establish where
the record was when that search came up empty. [#22390] · [Record-location note][location-note]

## What W1-T15484 changed

PR #21720 merged W1-T11060 on December 4 as `48d84502e4`. It added the gardener
regression cited by the record-location note. The regression originally
expected `path-not-changed` and a `fix.commit_refused` event on the first
untouched-path request, followed by an automatic retry that opened an amendment. [#21720]

PR #21949 merged W1-T15484 on December 9 as `b4dfdea849`. In
`src/cli/commands/fix.ts`, a fix round whose diff touches none of its
`NEEDS_SCOPE` paths now requests the `judged-on-request` mode. In
`src/lib/proof-amendment.ts`, that mode skips the changed-path check for fix
requests. The other eligibility checks and reviewed amendment PR still apply.
Mixed requests still drop untouched paths, and build requests still require
changed paths. The PR rewrote the W1-T11060 regression to expect one amendment
on the first request and no `fix.commit_refused` event. [#21949 patch][21949-diff]

The W1-T15484 shard was filed in ops PR #2121 from the December 1 operator
session on stuck PRs. It cites two refused fix rounds on PR #21349
(W1-T15384), documented in ops issue #1934, and names W1-T10900 and W1-T15384
as plan references. W1-T15147's ratified follow-up asked for the record location.
[W1-T15484 catalog shard][15484-record] · [Ops #2121] · [Ops issue #1934]

[15147-record]: https://github.com/craigoley/remudero-ops/blob/b9f9e896cb92c5234f918e856509c815d20c59cb/plan/tasks.d/W1-T15147-record-where-the-w1-t11060-follow-up-lives-since-its-task-record-is-abse.yaml
[11060-record]: https://github.com/craigoley/remudero-ops/blob/b9f9e896cb92c5234f918e856509c815d20c59cb/plan/tasks.d/W1-T11060-fix-lane-commit-refused-non-test-paths-need-scope-path-not-changed-src-cli-commands-fix-t.yaml
[15484-record]: https://github.com/craigoley/remudero-ops/blob/b9f9e896cb92c5234f918e856509c815d20c59cb/plan/tasks.d/W1-T15484-a-needs-scope-for-an-unedited-path-is-judged-on-the-request.yaml
[11097-reference]: https://github.com/craigoley/remudero/blob/8cc17d77cb818eeb1f850aee8bd43735ded5f643/plan/tasks.d/W1-T11097-a-ladder-remedy-it-cannot-scope-escalates-instead-of-filing.yaml#L32
[location-note]: https://github.com/craigoley/remudero/blob/9fe81ed2554785eae039274a4353d08fdcd42675/docs/w1-t11060-record-location.md
[21949-diff]: https://github.com/craigoley/remudero/pull/21949/files
[ops #1177]: https://github.com/craigoley/remudero-ops/pull/1177
[ops #618]: https://github.com/craigoley/remudero-ops/pull/618
[#20652]: https://github.com/craigoley/remudero/pull/20652
[#21720]: https://github.com/craigoley/remudero/pull/21720
[#21949]: https://github.com/craigoley/remudero/pull/21949
[#22390]: https://github.com/craigoley/remudero/pull/22390
[ops #2121]: https://github.com/craigoley/remudero-ops/pull/2121
[#21349]: https://github.com/craigoley/remudero/pull/21349
[ops issue #1934]: https://github.com/craigoley/remudero-ops/issues/1934
