# Recursive mkdir host inspection

## Failing component

Inspection date: 2026-12-28. Source snapshot: `d75b9cccbf3f5b12e455e34d6ca65ef208271c54`;
locally recorded `origin/main` is two commits ahead. The requested note is absent there.

The supplied evidence contains 416 rows, newest timestamp
`2026-12-28T16:35:12.922Z`, with one live and 418 gzip sources read and no
unread archives. These are supplied extracted rows, not a fresh host-ledger query.
The `report.followups` row at `2026-12-28T15:27:46.018Z` names host
`dee2ff541e38` and requests investigation; it does not identify the rejecting
component. Embedded reports describe the historical failing leaf
`/home/craigoleyagent/.cache/remudero/gh-broker/cache`. A host tag on a later
report does not establish the filesystem namespace of the original failure.

**The affected host's first rejecting component, owner, mode, type and mount
remain unknown.** No connection to that host is exposed in this worker.
The following read-only observations describe this worker namespace only:

| Command / path | Result |
| --- | --- |
| `namei -l /home/craigoleyagent/.cache/remudero/gh-broker/cache` | `/` and `/home` resolve; `craigoleyagent` is absent |
| `stat -c '%n owner=%U:%G uid=%u gid=%g mode=%a type=%F mount=%m' / /home /home/craigoleyagent` | `/` and `/home`: nobody:nogroup, uid/gid 65534, mode 755, directory, mount `/`; account path: ENOENT |
| `ls -ld / /home /home/craigoleyagent` | Confirms both existing directories and missing account path |

Absence in this namespace cannot identify the historical rejecting ancestor.
No mkdir, chmod, unit edit or host repair was attempted.

Reinspection on 2026-12-28 at checkout HEAD
`30871341c72ece7a5079e51c60cca1b4d60810cb` confirms the same namespace limit.
`stat` was also run against each remaining component (`.cache`, `remudero`,
`gh-broker`, and `cache`); each returned ENOENT under the missing account path.
The successful `/` and `/home` observations above provide the positive control
for those reads. They do not prove an affected-host refusal at
`/home/craigoleyagent`.

The supplied extract was re-read in full: 416 parsed rows, all tagged
`dee2ff541e38`, newest timestamp as above. Literal searches across all parsed
rows found no `namei -l` or `owner=` output. The positive evidence is the
`report.followups` row naming the investigation and embedded reports naming
the leaf; neither supplies component metadata. The extract covers a later
November–December window, not the October failure itself. There is no basis
here to select a rejecting component or assign it an owner, mode, type or mount.

## Service environment

The failing service's HOME, uid and installed Environment lines are **not
measured**. `id` here returns `uid=1000(node) gid=1000(node)
groups=1000(node)`; this is the worker identity, not the failing service identity.
`systemctl --user show remudero-gh-read-broker.service -p Environment -p User
-p MainPID` fails with `systemctl: command not found` here.

`deploy/install-gh-read-broker.sh:34-35` names that user service in the Linux
installer. Its unit template contains no Environment assignments; that source
template is not evidence of the installed unit, manager environment or drop-ins.
No actual service Environment output is available to quote.

The reinspection again returned `systemctl: command not found` for the
read-only service query above; `launchctl print
gui/1000/remudero-gh-read-broker` also returned `launchctl: command not found`.
The latter uses this worker's uid solely to check the local service view;
it does not identify a service domain on the affected host. Literal searches
of the same 416 parsed evidence rows found no `uid=` or `Environment=` output.
An absent Environment result is not an empty installed Environment setting.
The failing service's HOME and uid therefore remain unobserved, and no
installed unit Environment lines can be transcribed from this evidence.

The production cache producer is `ghReadCacheRoot` in
`src/lib/gh-read-broker-client.ts:58-59`: nonempty RMD_GH_CACHE_HOME, then
nonempty XDG_CACHE_HOME, then HOME plus `/.cache`.
`ghBrokerDir` at lines 63-65 appends `/remudero/gh-broker`.
Consequently the leaf is consistent with HOME `/home/craigoleyagent`, but
an override can produce the same path; HOME cannot be inferred uniquely.

## Recursive mkdir call sites

Inventory below is from parsing every TypeScript/JavaScript source under `src/`
at the snapshot above with the installed Babel parser (TypeScript and JSX
plugins). There are 330 call expressions with a literal `recursive: true`.
Each row records its physical starting line and complete call expression.
Forwarders with option parameters are listed separately so the literal census
does not conceal them. Imports, type declarations and nonrecursive lock creation
are excluded.

Reach markings: **broker ancestor** can recreate an ancestor of the leaf via
the production broker directory; **broker log** writes a sibling and can
recreate shared ancestors, but does not target the leaf; **unresolved** means
this inventory alone does not establish whether production inputs can select
the failing path. It does not mean unreachable. Generic file writers require
caller tracing before assigning a stronger exclusion.

The historical constructor's recursive leaf creation has already been replaced:
`prepareGhBrokerCache` at `src/lib/gh-read-broker.ts:584-616` creates components
individually at line 591. Reading commit `42734cfb79` confirms that implementation
is already present there. Current startup reaches this preparation from the
constructor at line 688. Thus none of the remaining literal recursive calls is
the former constructor leaf mkdir. This does not establish which component
failed historically or whether the affected host runs this version.

| Call site | Reach to failing path | Call |
| --- | --- | --- |
| `src/cli/commands/daemon.ts:618` | unresolved | `mkdirSync(dirname(providerLossPagesPath(root)), { recursive: true })` |
| `src/cli/commands/daemon.ts:924` | unresolved | `mkdirSync(dirname(named.checkoutDir), { recursive: true })` |
| `src/cli/commands/daemon.ts:2234` | unresolved | `mkdirSync(dirname(repoDir), { recursive: true })` |
| `src/cli/commands/daemon.ts:3505` | unresolved | `mkdirSync(dirname(repoDir), { recursive: true })` |
| `src/cli/commands/review.ts:1585` | unresolved | `mkdirSync(dirname(path), { recursive: true })` |
| `src/cli/commands/review.ts:2034` | unresolved | `mkdirSync(dirname(path), { recursive: true })` |
| `src/cli/commands/run-task-verb.ts:2873` | unresolved | `mkdirSync(dirname(p), { recursive: true })` |
| `src/cli/commands/run-task-verb.ts:5847` | unresolved | `mkdirSync(dirname(repoDir), { recursive: true })` |
| `src/cli/commands/run-task-verb.ts:5982` | unresolved | `mkdirSync(worktreePath, { recursive: true })` |
| `src/lib/affected-suites.ts:2448` | unresolved | `mkdirSync(tmp, { recursive: true })` |
| `src/lib/approval-jobs.ts:69` | unresolved | `mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/architect-source-copy.ts:24` | unresolved | `mkdir(dirname(exclude), { recursive: true })` |
| `src/lib/auto-triage.ts:689` | unresolved | `mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/benchmark-aa-prospective.ts:430` | unresolved | `mkdirSync(dir, { recursive: true })` |
| `src/lib/benchmark-aa-readiness.ts:450` | unresolved | `mkdirSync(dir, { recursive: true })` |
| `src/lib/board-review.ts:232` | unresolved | `mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/board-snapshot-cache.ts:110` | unresolved | `fs.mkdirSync(path, { recursive: true, mode })` |
| `src/lib/board-snapshot-cache.ts:1398` | unresolved | `fs.promises.mkdir(dirname(path), { recursive: true, mode: 0o700 })` |
| `src/lib/branch-reaper.ts:760` | unresolved | `mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/changed-files-cache.ts:181` | unresolved | `fs.mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/changes-summary.ts:266` | unresolved | `mkdirSync(summaryDirectory(stateDir), { recursive: true })` |
| `src/lib/check-proof.ts:209` | unresolved | `mkdirSync(dirname(dest), { recursive: true })` |
| `src/lib/check-proof.ts:277` | unresolved | `mkdirSync(dirname(dest), { recursive: true })` |
| `src/lib/check-proof.ts:377` | unresolved | `mkdirSync(dir, { recursive: true })` |
| `src/lib/check-proof.ts:495` | unresolved | `mkdirSync(scratch, { recursive: true })` |
| `src/lib/check-proof.ts:517` | unresolved | `mkdirSync(dir, { recursive: true })` |
| `src/lib/child-entry-store.ts:209` | unresolved | `mkdirSync(parent, { recursive: true })` |
| `src/lib/child-entry-store.ts:371` | unresolved | `mkdirSync(storeRoot, { recursive: true })` |
| `src/lib/ci-friction-gardener.ts:3137` | unresolved | `mkdirSync(shardDir, { recursive: true })` |
| `src/lib/ci-parity.ts:986` | unresolved | `mkdirSync(shardRoot, { recursive: true })` |
| `src/lib/ci-parity.ts:998` | unresolved | `mkdirSync(rawDir, { recursive: true })` |
| `src/lib/ci-parity.ts:1160` | unresolved | `mkdirSync(join(repoRoot, "coverage"), { recursive: true })` |
| `src/lib/ci-parity.ts:1163` | unresolved | `mkdirSync(activeTmp, { recursive: true })` |
| `src/lib/ci-parity.ts:1168` | unresolved | `mkdirSync(stableScratch, { recursive: true })` |
| `src/lib/code-health-store.ts:166` | unresolved | `mkdirSync(dir, { recursive: true })` |
| `src/lib/code-map.ts:395` | unresolved | `mkdir(partial, { recursive: true })` |
| `src/lib/code-map.ts:447` | unresolved | `mkdir(dir, { recursive: true })` |
| `src/lib/codex-balanced-trial.ts:186` | unresolved | `mkdirSync(input.stateDir, { recursive: true })` |
| `src/lib/codex-prompt-only-cwd.ts:73` | unresolved | `mkdirSync(cwd, { recursive: true })` |
| `src/lib/config.ts:583` | unresolved | `mkdirSync(dirname(p), { recursive: true })` |
| `src/lib/console-snapshot-store.ts:100` | unresolved | `mkdir(options.dir, { recursive: true })` |
| `src/lib/containment.ts:970` | unresolved | `mkdirSync(evidenceDir, { recursive: true })` |
| `src/lib/containment.ts:1018` | unresolved | `mkdirSync(cwd, { recursive: true })` |
| `src/lib/containment.ts:1022` | unresolved | `mkdirSync(outsideDir, { recursive: true })` |
| `src/lib/containment.ts:1049` | unresolved | `mkdirSync(join(config.root, "state"), { recursive: true })` |
| `src/lib/containment.ts:1781` | unresolved | `mkdirSync(cwd, { recursive: true })` |
| `src/lib/containment.ts:1784` | unresolved | `mkdirSync(outsideDir, { recursive: true })` |
| `src/lib/cow-worktree.ts:183` | unresolved | `mkdirSync(dst, { recursive: true })` |
| `src/lib/daemon-handoff.ts:166` | unresolved | `mkdirSync(handoffDir(ports.stateDir), { recursive: true })` |
| `src/lib/daemon-handoff.ts:170` | unresolved | `mkdirSync(standbyDir(ports.stateDir), { recursive: true })` |
| `src/lib/daemon-handoff.ts:216` | unresolved | `mkdirSync(standbyDir(stateDir), { recursive: true })` |
| `src/lib/daemon-heap-snapshot.ts:52` | unresolved | `mkdirSync(dir, { recursive: true })` |
| `src/lib/daemon-standby.ts:118` | unresolved | `mkdirSync(standbyDir(ports.stateDir), { recursive: true })` |
| `src/lib/daemon-standby.ts:166` | unresolved | `mkdirSync(handoffDir(stateDir), { recursive: true })` |
| `src/lib/daily-progress-store.ts:122` | unresolved | `mkdirSync(root, { recursive: true, mode: 0o700 })` |
| `src/lib/dependency-seeds.ts:325` | unresolved | `mkdirSync(root, { recursive: true, mode: 0o700 })` |
| `src/lib/dependency-seeds.ts:464` | unresolved | `mkdirSync(dirname(dest), { recursive: true })` |
| `src/lib/dependency-seeds.ts:820` | unresolved | `mkdirSync(dirname(join(stage, name)), { recursive: true })` |
| `src/lib/dependency-seeds.ts:853` | unresolved | `mkdirSync(join(stage, "node_modules"), { recursive: true })` |
| `src/lib/digest.ts:1206` | unresolved | `mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/digest.ts:1361` | unresolved | `mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/drain-lock.ts:103` | unresolved | `mkdirSync(dirname(lockPath), { recursive: true })` |
| `src/lib/efficiency-gardener.ts:343` | unresolved | `mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/engine-tree.ts:272` | unresolved | `mkdirSync(enginesRoot(stateRoot), { recursive: true })` |
| `src/lib/engine-tree.ts:314` | unresolved | `mkdirSync(enginesRoot(stateRoot), { recursive: true })` |
| `src/lib/escalate.ts:738` | unresolved | `mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/escalate.ts:3020` | unresolved | `io.mkdir(dirname(path), { recursive: true })` |
| `src/lib/escalate.ts:3164` | unresolved | `io.mkdir(dirname(path), { recursive: true })` |
| `src/lib/feedback-docket.ts:366` | unresolved | `mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/feedback-landing.ts:1918` | unresolved | `mkdirSync(feedbackPendingRoot(stateRoot), { recursive: true })` |
| `src/lib/feedback-landing.ts:2666` | unresolved | `mkdirSync(dirname(abs), { recursive: true })` |
| `src/lib/feedback-landing.ts:3064` | unresolved | `mkdirSync(dirname(absPath), { recursive: true })` |
| `src/lib/feedback-landing.ts:3349` | unresolved | `mkdirSync(dirname(abs), { recursive: true })` |
| `src/lib/feedback-landing.ts:3471` | unresolved | `mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/feedback-landing.ts:3512` | unresolved | `mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/feedback-landing.ts:3673` | unresolved | `mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/feedback-landing.ts:4078` | unresolved | `mkdirSync(dirname(to), { recursive: true })` |
| `src/lib/feedback-landing.ts:4154` | unresolved | `mkdirSync(pending, { recursive: true })` |
| `src/lib/feedback.ts:890` | unresolved | `mkdirSync(destDir, { recursive: true })` |
| `src/lib/feedback.ts:1110` | unresolved | `mkdirSync(feedbackDir(root), { recursive: true })` |
| `src/lib/field-trials-flow.ts:1704` | unresolved | `mkdirSync(dirname(path), { recursive: true, mode: 0o700 })` |
| `src/lib/field-trials-flow.ts:2103` | unresolved | `mkdirSync(outDir, { recursive: true, mode: 0o700 })` |
| `src/lib/field-trials-site-aggregates.ts:489` | unresolved | `mkdirSync(input.checkoutRoot, { recursive: true, mode: 0o700 })` |
| `src/lib/field-trials-site-import.ts:479` | unresolved | `mkdirSync(input.workRoot, { recursive: true, mode: 0o700 })` |
| `src/lib/fix-lane-gardener.ts:1159` | unresolved | `mkdirSync(deps.stateDir, { recursive: true })` |
| `src/lib/fix-learnings-shadow.ts:172` | unresolved | `mkdirSync(stateDir, { recursive: true })` |
| `src/lib/fix-lineage-replay.ts:253` | unresolved | `mkdirSync(dirname(dir), { recursive: true })` |
| `src/lib/fix-lineage-replay.ts:337` | unresolved | `mkdirSync(dir, { recursive: true, mode: 0o700 })` |
| `src/lib/fleet-control.ts:70` | unresolved | `mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/fleet-control.ts:485` | unresolved | `mkdirSync(dir, { recursive: true, mode: 0o700 })` |
| `src/lib/fleet-control.ts:538` | unresolved | `mkdirSync(dir, { recursive: true, mode: 0o700 })` |
| `src/lib/fleet-control.ts:1175` | unresolved | `mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/fleet-control.ts:1248` | unresolved | `mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/fleet-control.ts:1289` | unresolved | `mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/fleet-control.ts:1330` | unresolved | `mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/flow-gardener.ts:1166` | unresolved | `mkdirSync(outputDir, { recursive: true })` |
| `src/lib/flow-gardener.ts:1321` | unresolved | `mkdirSync(join(workspace.root, "plan", "tasks.d"), { recursive: true })` |
| `src/lib/flow-remedy-gardener.ts:203` | unresolved | `mkdirSync(dir, { recursive: true, mode: 0o700 })` |
| `src/lib/flow-remedy-gardener.ts:926` | unresolved | `mkdirSync(dir, { recursive: true })` |
| `src/lib/flow-snapshot.ts:365` | unresolved | `mkdirSync(dirname(target), { recursive: true })` |
| `src/lib/fold-debt-pull.ts:231` | unresolved | `mkdirSync(dir, { recursive: true })` |
| `src/lib/fs-race-safe.ts:714` | unresolved | `io.mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/fs-race-safe.ts:744` | unresolved | `mkdir(dirname(path), { recursive: true })` |
| `src/lib/gate-fire-rate.ts:158` | unresolved | `mkdirSync(stateDir, { recursive: true })` |
| `src/lib/gate-gardener.ts:1126` | unresolved | `mkdirSync(join(path, ".."), { recursive: true })` |
| `src/lib/gh-read-broker.ts:1085` | broker log | `mkdirSync(logDir, { recursive: true, mode: 0o700 })` |
| `src/lib/gh-read-broker.ts:1589` | broker ancestor | `mkdirSync(dir, { recursive: true, mode: 0o700 })` |
| `src/lib/gh-read-broker.ts:1786` | broker ancestor | `mkdirSync(cache, { recursive: true, mode: 0o700 })` |
| `src/lib/github-delivery-log.ts:206` | unresolved | `fs.mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 })` |
| `src/lib/github-event-wake.ts:669` | unresolved | `mkdirSync(dir, { recursive: true })` |
| `src/lib/github-event-wake.ts:1031` | unresolved | `mkdirSync(dir, { recursive: true })` |
| `src/lib/github-posture.ts:434` | unresolved | `mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/github-transport.ts:1539` | unresolved | `mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/github-transport.ts:1668` | unresolved | `mkdirSync(dir, { recursive: true })` |
| `src/lib/github-transport.ts:1892` | unresolved | `mkdirSync(dirname(lockPath), { recursive: true })` |
| `src/lib/github-transport.ts:1942` | unresolved | `mkdirSync(dirname(lockPath), { recursive: true })` |
| `src/lib/hand-ship.ts:159` | unresolved | `mkdirSync(dir, { recursive: true, mode: 0o700 })` |
| `src/lib/hand-worktree.ts:293` | unresolved | `mkdirSync(parent, { recursive: true })` |
| `src/lib/heavy-build-reservation.ts:144` | unresolved | `mkdirSync(opts.dir, { mode: 0o700, recursive: true })` |
| `src/lib/host-escalation-spool.ts:137` | unresolved | `mkdirSync(dir, { recursive: true })` |
| `src/lib/host-escalation-spool.ts:227` | unresolved | `mkdirSync(join(dir, DELIVERED_DIRNAME), { recursive: true })` |
| `src/lib/host-escalation-spool.ts:278` | unresolved | `mkdirSync(withdrawals, { recursive: true })` |
| `src/lib/host-escalation-spool.ts:387` | unresolved | `mkdirSync(join(dir, DELIVERED_DIRNAME), { recursive: true })` |
| `src/lib/host-memory-calibration.ts:150` | unresolved | `mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 })` |
| `src/lib/host-memory-calibration.ts:153` | unresolved | `mkdirSync(dirname(path), { recursive: true, mode: 0o700 })` |
| `src/lib/host-memory-calibration.ts:153` | unresolved | `mkdirSync(staging, { recursive: true, mode: 0o700 })` |
| `src/lib/host-memory-learning.ts:394` | unresolved | `mkdirSync(lockDir, { recursive: true, mode: 0o700 })` |
| `src/lib/host-memory-learning.ts:432` | unresolved | `mkdirSync(dirname(path), { recursive: true, mode: 0o700 })` |
| `src/lib/host-memory-ledger.ts:434` | unresolved | `mkdirSync(location.dir, { recursive: true })` |
| `src/lib/host-memory-ledger.ts:441` | unresolved | `mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/host-memory-priority.ts:215` | unresolved | `mkdirSync(dirname(target), { recursive: true })` |
| `src/lib/host-resource-gardener.ts:376` | unresolved | `mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/host-resource-gardener.ts:1180` | unresolved | `mkdirSync(shardDir, { recursive: true })` |
| `src/lib/host-serve-evidence.ts:192` | unresolved | `mkdirSync(dir, { recursive: true })` |
| `src/lib/hot-file-gardener.ts:421` | unresolved | `mkdirSync(shardDir, { recursive: true })` |
| `src/lib/improvement-thread.ts:276` | unresolved | `mkdirSync(root, { recursive: true })` |
| `src/lib/inbox-responder.ts:598` | unresolved | `mkdirSync(receiptDir, { recursive: true })` |
| `src/lib/inbox-retirement.ts:273` | unresolved | `fs.mkdirSync(stateDir, { recursive: true })` |
| `src/lib/inbox-retirement.ts:279` | unresolved | `fs.mkdirSync(stateDir, { recursive: true })` |
| `src/lib/inbox-thread.ts:320` | unresolved | `mkdirSync(dirname(deps.threadStorePath), { recursive: true })` |
| `src/lib/inbox.ts:4036` | unresolved | `fs.mkdirSync(dirname(lockPath), { recursive: true })` |
| `src/lib/inbox.ts:4122` | unresolved | `fs.mkdirSync(shardDir, { recursive: true })` |
| `src/lib/inbox.ts:4203` | unresolved | `fs.promises.mkdir(dirname(lockPath), { recursive: true })` |
| `src/lib/inbox.ts:4947` | unresolved | `fs.mkdirSync(joinPath(worktreePath, "plan", "tasks.d"), { recursive: true })` |
| `src/lib/inbox.ts:5103` | unresolved | `fs.mkdirSync(joinPath(worktreePath, ".claude", "skills", skillFile.name), { recursive: true })` |
| `src/lib/inflight-lock.ts:121` | unresolved | `mkdirSync(inflightDir, { recursive: true })` |
| `src/lib/init.ts:199` | unresolved | `mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/install-root.ts:263` | unresolved | `mkdir(dirname(path), { recursive: true })` |
| `src/lib/instance-gateway.ts:595` | unresolved | `mkdirSync(dirname(marker), { recursive: true })` |
| `src/lib/instance-inbox-contract.ts:520` | unresolved | `mkdirSync(join(binding.stateDir, INBOX_RECEIPT_DIR), { recursive: true })` |
| `src/lib/instance-inbox-contract.ts:549` | unresolved | `mkdirSync(whyMePresencePath(binding.stateDir!, correction, correction.proposalId), { recursive: true })` |
| `src/lib/isolation.ts:445` | unresolved | `mkdirSync(cwd, { recursive: true })` |
| `src/lib/kept-plan-parses.ts:76` | unresolved | `fs.mkdirSync(dir, { recursive: true, mode: 0o700 })` |
| `src/lib/knowledge-gardener.ts:1307` | unresolved | `mkdirSync(dirname(join(dir, rel)), { recursive: true })` |
| `src/lib/last-seen.ts:69` | unresolved | `mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/launcher-host-alerts.ts:234` | unresolved | `mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/ledger-compact.ts:163` | unresolved | `mkdirSync(dir, { recursive: true })` |
| `src/lib/ledger-evidence.ts:86` | unresolved | `mkdirSync(dir, { recursive: true })` |
| `src/lib/ledger-key-manifest.ts:294` | unresolved | `fs.mkdirSync(directory, { recursive: true, mode: 0o700 })` |
| `src/lib/ledger-union.ts:2694` | unresolved | `nodeMkdirSync(directory, { recursive: true, mode: 0o700 })` |
| `src/lib/ledger.ts:378` | unresolved | `mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/ledger.ts:2711` | unresolved | `mkdirSync(dirname(dst), { recursive: true })` |
| `src/lib/ledger.ts:2746` | unresolved | `mkdirSync(dirname(dst), { recursive: true })` |
| `src/lib/ledger.ts:2772` | unresolved | `mkdirSync(dirname(dst), { recursive: true })` |
| `src/lib/ledger.ts:2836` | unresolved | `mkdirSync(backupsRoot, { recursive: true })` |
| `src/lib/ledger.ts:2917` | unresolved | `mkdirSync(targetStateDir, { recursive: true })` |
| `src/lib/left-out-files.ts:23` | unresolved | `mkdirSync(dirname(to), { recursive: true })` |
| `src/lib/left-to-person.ts:16` | unresolved | `mkdirSync(recorded, { recursive: true })` |
| `src/lib/live-edit-ladder.ts:148` | unresolved | `mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/live-edit-ladder.ts:226` | unresolved | `mkdirSync(dir, { recursive: true })` |
| `src/lib/local-qualification-receipt.ts:181` | unresolved | `mkdirSync(dirname(path), { recursive: true, mode: 0o700 })` |
| `src/lib/measurement-cadence.ts:199` | unresolved | `mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/measurement-cadence.ts:3668` | unresolved | `mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/measurement-cadence.ts:3703` | unresolved | `mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/measurement-cadence.ts:4510` | unresolved | `fs.mkdirSync(joinPath(worktreePath, "plan", "tasks.d"), { recursive: true })` |
| `src/lib/model-trial-builds.ts:91` | unresolved | `mkdir(scratchRoot, { recursive: true })` |
| `src/lib/mount-exploration.ts:338` | unresolved | `mkdirSync(stateDir, { recursive: true })` |
| `src/lib/narrative-fold.ts:272` | unresolved | `mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/object-reaper.ts:528` | unresolved | `mkdirSync(dir, { recursive: true })` |
| `src/lib/object-reaper.ts:713` | unresolved | `mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/object-reaper.ts:1093` | unresolved | `mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/operator-agent-action-handoff.ts:241` | unresolved | `mkdirSync(paths.dir, { recursive: true })` |
| `src/lib/operator-notes.ts:119` | unresolved | `mkdirSync(join(repoRoot.stateDir, "operator-notes"), { recursive: true })` |
| `src/lib/operator-notes.ts:130` | unresolved | `mkdirSync(dir, { recursive: true })` |
| `src/lib/operator-sync.ts:213` | unresolved | `mkdirSync(dirname(dest), { recursive: true })` |
| `src/lib/operator-sync.ts:354` | unresolved | `mkdirSync(stateDir, { recursive: true })` |
| `src/lib/opportunity-intake.ts:357` | unresolved | `mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/ops-catalog-source.ts:465` | unresolved | `fs.mkdirSync(files.dir, { recursive: true, mode: 0o700 })` |
| `src/lib/ops-catalog-source.ts:1078` | unresolved | `fs.mkdirSync(join(stateDir, "cache", "ops-catalog-last-good"), { recursive: true, mode: 0o700 })` |
| `src/lib/orientation.ts:103` | unresolved | `mkdirSync(join(worktreePath, "docs"), { recursive: true })` |
| `src/lib/paired-trial.ts:561` | unresolved | `mkdirSync(dirname(dir), { recursive: true })` |
| `src/lib/paired-trial.ts:570` | unresolved | `mkdirSync(dirname(dir), { recursive: true })` |
| `src/lib/panel-actions.ts:566` | unresolved | `mkdirSync(paths.dir, { recursive: true })` |
| `src/lib/panel-graph.ts:4188` | unresolved | `mkdirSync(logDir, { recursive: true })` |
| `src/lib/parked-pr-remedy.ts:370` | unresolved | `mkdirSync(slot.dir, { recursive: true })` |
| `src/lib/plan-pr-refusal-memo.ts:61` | unresolved | `mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/plan-reconcile.ts:350` | unresolved | `mkdirSync(stateDir, { recursive: true })` |
| `src/lib/plan-task-move.ts:284` | unresolved | `mkdirSync(stateDir, { recursive: true })` |
| `src/lib/play-reports.ts:245` | unresolved | `mkdir(join(reports, id), { recursive: true })` |
| `src/lib/policy.ts:1428` | unresolved | `mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/preopen-gate.ts:573` | unresolved | `mkdirSync(shared, { recursive: true })` |
| `src/lib/preopen-gate.ts:575` | unresolved | `mkdirSync(own, { recursive: true })` |
| `src/lib/product-build-share.ts:137` | unresolved | `mkdirSync(dirname(join(dir, file)), { recursive: true })` |
| `src/lib/product-build.ts:619` | unresolved | `mkdirSync(dir, { recursive: true })` |
| `src/lib/product-deployment.ts:329` | unresolved | `mkdirSync(directory, { recursive: true })` |
| `src/lib/product-intent-store.ts:85` | unresolved | `mkdirSync(join(root, "state"), { recursive: true })` |
| `src/lib/product-plan-operation.ts:609` | unresolved | `mkdir(dirname(checkout), { recursive: true })` |
| `src/lib/product-plan-operation.ts:1211` | unresolved | `mkdirSync(paths.directory, { recursive: true, mode: 0o700 })` |
| `src/lib/product-plan-operation.ts:1690` | unresolved | `mkdirSync(options.stateDir, { recursive: true })` |
| `src/lib/product-repository.ts:246` | unresolved | `mkdirSync(directory, { recursive: true })` |
| `src/lib/progress-watchdog.ts:564` | unresolved | `mkdirSync(dir, { recursive: true })` |
| `src/lib/project-init-write.ts:22` | unresolved | `mkdirSync(path, { recursive: true })` |
| `src/lib/proof-amendment.ts:1341` | unresolved | `mkdirSync(directory, { recursive: true, mode: 0o700 })` |
| `src/lib/proof-amendment.ts:1737` | unresolved | `mkdirSync(dirname(file), { recursive: true })` |
| `src/lib/proof-base-stale.ts:173` | unresolved | `mkdirSync(dirname(join(dir, rel)), { recursive: true })` |
| `src/lib/proof-base-stale.ts:202` | unresolved | `mkdirSync(join(dir, r.path), { recursive: true })` |
| `src/lib/provider-routing-policy.ts:374` | unresolved | `mkdirSync(dirname(target), { recursive: true, mode: 0o700 })` |
| `src/lib/provider-routing-status.ts:489` | unresolved | `mkdirSync(dir, { recursive: true, mode: 0o700 })` |
| `src/lib/provider-routing-status.ts:517` | unresolved | `mkdirSync(dirname(target), { recursive: true, mode: 0o700 })` |
| `src/lib/provider-routing-status.ts:1053` | unresolved | `mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/read-model-db.ts:702` | unresolved | `mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/read-model-db.ts:755` | unresolved | `mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/replay-harness.ts:556` | unresolved | `mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/repo-location.ts:105` | unresolved | `mkdirSync(stateDir, { recursive: true })` |
| `src/lib/report-commands.ts:1722` | unresolved | `mkdirSync(dirname(plistPath), { recursive: true })` |
| `src/lib/report-commands.ts:1904` | unresolved | `mkdirSync(globalLearningsHome(config), { recursive: true })` |
| `src/lib/retro-subprocess.ts:182` | unresolved | `mkdirSync(dir, { recursive: true })` |
| `src/lib/retro.ts:4292` | unresolved | `fsMarker.mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/retro.ts:4496` | unresolved | `fsMarker.mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/review-visual-evidence.ts:135` | unresolved | `mkdirSync(args.outDir, { recursive: true })` |
| `src/lib/review.ts:3496` | unresolved | `mkdirSync(stagedModules, { recursive: true })` |
| `src/lib/review.ts:3612` | unresolved | `mkdirSync(stagedModules, { recursive: true })` |
| `src/lib/review.ts:14294` | unresolved | `mkdirSync(dirname(lockPath), { recursive: true })` |
| `src/lib/reviewer-calibration.ts:382` | unresolved | `mkdirSync(dir, { recursive: true })` |
| `src/lib/reviewer-health.ts:3354` | unresolved | `mkdirSync(dirname(statePath), { recursive: true })` |
| `src/lib/run-child.ts:470` | unresolved | `mkdirSync(dir, { recursive: true })` |
| `src/lib/run-child.ts:1112` | unresolved | `mkdirSync(dir, { recursive: true })` |
| `src/lib/scout-gardener.ts:1080` | unresolved | `mkdirSync(shardDir, { recursive: true })` |
| `src/lib/secret-boundary.ts:574` | unresolved | `mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 })` |
| `src/lib/secret-boundary.ts:623` | unresolved | `mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 })` |
| `src/lib/secret-boundary.ts:767` | unresolved | `mkdirSync(opts.runDir, { recursive: true, mode: 0o700 })` |
| `src/lib/serve-slots.ts:86` | unresolved | `mkdirSync(to, { recursive: true })` |
| `src/lib/serve-slots.ts:297` | unresolved | `mkdirSync(opts.gensDir, { recursive: true })` |
| `src/lib/serve.ts:2259` | unresolved | `fsPromises.mkdir(dirname(auditPath), { recursive: true, mode: 0o700 })` |
| `src/lib/serve.ts:4154` | unresolved | `mkdirSync(dirname(p), { recursive: true })` |
| `src/lib/serve.ts:4208` | unresolved | `mkdirSync(dirname(p), { recursive: true })` |
| `src/lib/skill-eval-command.ts:199` | unresolved | `mkdirSync(join(dir, skillFile.name), { recursive: true })` |
| `src/lib/skill-workshop.ts:1876` | unresolved | `mkdirSync(stateDir, { recursive: true })` |
| `src/lib/staged-install.ts:131` | unresolved | `mkdirSync(join(stagingDir, dir), { recursive: true })` |
| `src/lib/staged-install.ts:238` | unresolved | `mkdirSync(stagingDir, { recursive: true })` |
| `src/lib/stale-fix-dispatch-recovery-apply.ts:613` | unresolved | `mkdirSync(receiptDir(stateDir), { recursive: true, mode: 0o700 })` |
| `src/lib/state-backup-engine-links.ts:226` | unresolved | `mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/status.ts:637` | unresolved | `fs.mkdirSync(path, { recursive: true })` |
| `src/lib/status.ts:4738` | unresolved | `fs.mkdirSync(dirname(cachePath), { recursive: true })` |
| `src/lib/sweep.ts:1987` | unresolved | `mkdirSync(dirname(worktreePath), { recursive: true })` |
| `src/lib/sweep.ts:2225` | unresolved | `mkdirSync(dirname(worktreePath), { recursive: true })` |
| `src/lib/sweep.ts:2323` | unresolved | `mkdirSync(join(copy, ".git"), { recursive: true })` |
| `src/lib/sweep.ts:3195` | unresolved | `mkdir(dirname(checkout), { recursive: true })` |
| `src/lib/sweep.ts:6348` | unresolved | `mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/sweep.ts:6373` | unresolved | `mkdirSync(worktreePath, { recursive: true })` |
| `src/lib/sweep.ts:6535` | unresolved | `mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/sweep.ts:7382` | unresolved | `mkdirSync(join(config.root, "state"), { recursive: true })` |
| `src/lib/sweep.ts:14961` | unresolved | `mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/sweep.ts:18742` | unresolved | `mkdirSync(dir, { recursive: true })` |
| `src/lib/sweep.ts:22952` | unresolved | `mkdirSync(dirname(deps.ledgerPath), { recursive: true })` |
| `src/lib/sweep.ts:27094` | unresolved | `mkdirSync(location.dir, { recursive: true })` |
| `src/lib/sweep.ts:27127` | unresolved | `mkdirSync(dir, { recursive: true })` |
| `src/lib/sweep.ts:28492` | unresolved | `mkdirSync(receiptDir, { recursive: true })` |
| `src/lib/sweep.ts:28739` | unresolved | `mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/sweep.ts:43873` | unresolved | `mkdirSync(dirname(path), { recursive: true, mode: 0o700 })` |
| `src/lib/sweep.ts:43888` | unresolved | `fs.promises.mkdir(dirname(path), { recursive: true, mode: 0o700 })` |
| `src/lib/task-id-reservation.ts:178` | unresolved | `mkdirSync(dir, { recursive: true })` |
| `src/lib/test-file-admission.ts:158` | unresolved | `mkdirSync(dir, { recursive: true, mode: 0o700 })` |
| `src/lib/test-slot-queue.ts:211` | unresolved | `mkdirSync(queueDir, { recursive: true, mode: 0o777 })` |
| `src/lib/test-slot.ts:530` | unresolved | `mkdirSync(dir, { recursive: true })` |
| `src/lib/test-slot.ts:2996` | unresolved | `mkdirSync(dir, { recursive: true, mode: 0o777 })` |
| `src/lib/test-slot.ts:3969` | unresolved | `mkdirSync(dir, { recursive: true, mode: 0o777 })` |
| `src/lib/triage-session-drafts.ts:181` | unresolved | `mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/wipe-test.ts:780` | unresolved | `mkdirSync(shardDir, { recursive: true })` |
| `src/lib/wipe-test.ts:789` | unresolved | `mkdirSync(dirname(repoDir), { recursive: true })` |
| `src/lib/worker-home.ts:157` | unresolved | `f.mkdirSync(parent, { recursive: true, mode: 0o700 })` |
| `src/lib/worker-home.ts:724` | unresolved | `mkdirSync(slot, { recursive: true, mode: 0o700 })` |
| `src/lib/worker-home.ts:725` | unresolved | `mkdirSync(join(store, CLAUDE_TRANSCRIPTS_REL), { recursive: true })` |
| `src/lib/worker-home.ts:881` | unresolved | `mkdirSync(plan.workerHome, { recursive: true })` |
| `src/lib/worker-home.ts:919` | unresolved | `mkdirSync(dirname(link.from), { recursive: true })` |
| `src/lib/worker-home.ts:1802` | unresolved | `mkdirSync(dirname(lockPath), { recursive: true })` |
| `src/lib/worker-home.ts:1936` | unresolved | `mkdirSync(dirname(opts.passwordPath), { recursive: true })` |
| `src/lib/worker-home.ts:2049` | unresolved | `mkdirSync(dirname(opts.identityPath), { recursive: true })` |
| `src/lib/worker-native-cache.ts:18` | unresolved | `mkdirSync(path, { recursive: true, mode: 0o700 })` |
| `src/lib/worker-provider.ts:6226` | unresolved | `mkdirSync(tmp, { recursive: true })` |
| `src/lib/worker-provider.ts:6724` | unresolved | `mkdirSync(dirname(path), { recursive: true })` |
| `src/lib/worker.ts:1266` | unresolved | `fsImpl.mkdirSync(dirname(target), { recursive: true })` |
| `src/lib/worker.ts:5358` | unresolved | `fs.mkdirSync(shared, { recursive: true, mode: 0o700 })` |
| `src/lib/worker.ts:5399` | unresolved | `mkdirSync(join(opts.outPath, ".."), { recursive: true })` |
| `src/lib/worker.ts:5887` | unresolved | `mkdirSync(dir, { recursive: true })` |
| `src/lib/worker.ts:5920` | unresolved | `mkdirSync(dir, { recursive: true })` |
| `src/lib/worker.ts:6517` | unresolved | `mkdirSync(dirname(lockPath), { recursive: true })` |
| `src/lib/worker.ts:6579` | unresolved | `mkdirSync(dirname(dest), { recursive: true })` |
| `src/lib/worker.ts:6621` | unresolved | `mkdirSync(join(tmp, "node_modules"), { recursive: true })` |
| `src/lib/worker.ts:6966` | unresolved | `mkdirSync(p, { recursive: true })` |
| `src/lib/worker.ts:7269` | unresolved | `mkdirSync(hooksDir, { recursive: true })` |
| `src/run-task.ts:3765` | unresolved | `mkdirSync(dirname(tailPath), { recursive: true })` |
| `src/run-task.ts:4768` | unresolved | `mkdirSync(tmpShardDir, { recursive: true })` |
| `src/run-task.ts:9783` | unresolved | `mkdirSync(parent, { recursive: true })` |
| `src/run-task.ts:10203` | unresolved | `mkdirSync(join(root, "state"), { recursive: true })` |
| `src/run-task.ts:12881` | unresolved | `mkdirSync(join(root, "tmp"), { recursive: true })` |
| `src/run-task.ts:12884` | unresolved | `mkdirSync(scratchState, { recursive: true })` |
| `src/run-task.ts:16856` | unresolved | `mkdirSync(dirname(path), { recursive: true })` |
| `src/run-task.ts:19826` | unresolved | `mkdirSync(dirname(summaryPath), { recursive: true })` |
| `src/run-task.ts:22629` | unresolved | `mkdirSync(worktreePath, { recursive: true })` |
| `src/run-task.ts:22646` | unresolved | `mkdirSync(worktreePath, { recursive: true })` |
| `src/run-task.ts:23119` | unresolved | `mkdirSync(dirname(repoDir), { recursive: true })` |
| `src/run-task.ts:27136` | unresolved | `mkdirSync(dirname(join(dest.root, relPath)), { recursive: true })` |
| `src/run-task.ts:28223` | unresolved | `mkdirSync(dirname(options.statusPath), { recursive: true })` |
| `src/run-task.ts:28533` | unresolved | `mkdirSync(dirname(plistPath), { recursive: true })` |
| `src/run-task.ts:28744` | unresolved | `mkdirSync(dirname(plistPath), { recursive: true })` |
| `src/run-task.ts:28805` | unresolved | `mkdirSync(dirname(plistPath), { recursive: true })` |
| `src/run-task.ts:30777` | unresolved | `mkdirSync(parent, { recursive: true })` |
| `src/run-task.ts:34311` | unresolved | `mkdirSync(dirname(repoDir), { recursive: true })` |
| `src/run-task.ts:34421` | unresolved | `mkdirSync(dirname(repoDir), { recursive: true })` |
| `src/run-task.ts:35308` | unresolved | `mkdirSync(dirname(repoDir), { recursive: true })` |
| `src/run-task.ts:35902` | unresolved | `mkdirSync(dirname(repoDir), { recursive: true })` |
| `src/run-task.ts:36080` | unresolved | `mkdirSync(dirname(repoDir), { recursive: true })` |
| `src/run-task.ts:38426` | unresolved | `mkdirSync(dirname(repoDir), { recursive: true })` |
| `src/run-task.ts:38994` | unresolved | `mkdirSync(dirname(dir), { recursive: true })` |
| `src/run-task.ts:39140` | unresolved | `mkdirSync(dirname(repoDir), { recursive: true })` |
| `src/run-task.ts:39867` | unresolved | `mkdirSync(dirname(bodyFile), { recursive: true })` |
| `src/run-task.ts:40096` | unresolved | `mkdirSync(dirname(bodyFile), { recursive: true })` |
| `src/run-task.ts:43203` | unresolved | `mkdirSync(dirname(p), { recursive: true })` |
| `src/spike.ts:76` | unresolved | `mkdirSync(dirname(repoDir), { recursive: true })` |

Option-forwarding calls (recursive when their caller supplies recursive options):

| Call site | Reach | Call |
| --- | --- | --- |
| `src/lib/fs-race-safe.ts:637` | unresolved | `seam.mkdirSync(path, opts)` |
| `src/lib/fs-race-safe.ts:666` | unresolved | `sys.mkdirSync(path, opts)` |
| `src/lib/ledger-key-manifest.ts:241` | unresolved | `mkdirSync(path, opts)` |
| `src/lib/onboard/inventory.ts:62` | unresolved | `fs.mkdirSync(path, opts)` |
| `src/lib/onboard/recon.ts:156` | unresolved | `fs.mkdirSync(path, opts)` |
| `src/lib/onboard/session.ts:288` | unresolved | `fs.mkdirSync(path, opts)` |
| `src/lib/onboard/synthesize.ts:96` | unresolved | `fs.mkdirSync(path, opts)` |
