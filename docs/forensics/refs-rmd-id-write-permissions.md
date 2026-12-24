# refs/rmd-id write permissions by credential and lane

Source inventory of reservation ref writers, their credential routes, and the limits of the recorded authorization evidence.

Inspected at `13cf897a01f2a95c1c34ae134c6093230db0c6db`. The locally stored
`origin/main` was `c6b001e22460ec4c8f0df0a032db38e302eb26a1` (one commit ahead);
this document did not exist there. No remote calls or ref mutations were made for
this inventory. Line links below refer to the inspected tree, not a deployment.

## Evidence and permission vocabulary

**Prior claim, not a reproduced measurement:** [W1-T2203, title and rationale
(5)–(6)](../../plan/tasks.d/W1-T2203-reservation-namespace-unreadable-and-unwritable.yaml#L52)
reports that an agent container's push to `refs/rmd-id/*` returned HTTP 403 in the
same second a branch push succeeded, observed on 2026-08-23/24. It also reports a
successful host reservation and reservations from other container classes. Its
attribution to an egress proxy's refspec policy is part of that prior claim.
The branch control establishes neither the presented token's identity nor its
installation permissions, nor the authorization of another lane or a delete.
[The operator guide](../operator-guide.md#L824) and
[the operator-checkout doctrine](../../doctrine/plan-and-task-hygiene/file-from-the-operator-checkout.md#L1)
likewise describe the restricted web-session proxy.

Every matrix cell not directly established by that observation is explicitly
marked **inferred**. Source locations were inspected; “inferred” distinguishes
static routing and required capabilities from a live authorization result.
“Worker token” means the worker's effective Git credential, not a distinct App
identity proven by its lane name. “Operator checkout” names a credential context,
not a token type. None of these labels alone establishes GitHub permission.

## Concrete mutation sites

`taskIdReservationRef` constructs `refs/rmd-id/<id>` at
[src/lib/task-id-reservation.ts:341](../../src/lib/task-id-reservation.ts#L341).
The sync and async drivers share the same protocol; they are not additional push
sites ([945](../../src/lib/task-id-reservation.ts#L945),
[981](../../src/lib/task-id-reservation.ts#L981)). The lane table below supplies
the production callers for these shared sites.

| Operation and code site | Git operation / required capability | Credential | Executing lane / container |
|---|---|---|---|
| inferred: initial claim, [task-id-reservation.ts:835](../../src/lib/task-id-reservation.ts#L835) | inferred: `push origin <anchor>:refs/rmd-id/<id>`; create ref, plain refspec with an unrelated orphan anchor | inferred: fleet App token for fleet callers; operator checkout for manual CLI; worker token when CLI is invoked in a worker | inferred: reserving lane's harness process or invoking CLI container; caller mapping below |
| inferred: holder takeover, [task-id-reservation.ts:897](../../src/lib/task-id-reservation.ts#L897) | inferred: `push origin <amended>:refs/rmd-id/<id>`; fast-forward update after holder/branch evidence and applicable policy-currency checks | inferred: same runner and credential as initial claim; no separate takeover token | inferred: same reserving lane/container |
| inferred: record filing branch, [task-id-reservation.ts:929](../../src/lib/task-id-reservation.ts#L929) | inferred: `push origin <amended>:refs/rmd-id/<id>`; fast-forward only from an anchor this reserver won | inferred: same runner as initial claim | inferred: exposed by sync/async reserver methods; no production caller of `recordFilingBranch` found at this SHA, so no active lane established |
| inferred: release unfiled claim, [task-id-release.ts:80](../../src/lib/task-id-release.ts#L80) | inferred: `push --force-with-lease=<ref>:<held-sha> origin :<ref>`; delete exact held ref after filed-ID reread, guard and write-ahead log | inferred: caller's Git runner; fleet App token or operator checkout as mapped below | inferred: garden, triage, plan, approve, approve-batch, or task-file landing harness; not the drafting worker merely because it drafted the file |
| inferred: audit reap, [run-task.ts:17399](../../src/run-task.ts#L17399) | inferred: `push --porcelain origin --force-with-lease=<ref>:<sha> :<ref>` (batched); delete only after explicit apply, complete evidence, filed-ID reread and verified pending intents | inferred: operator checkout's configured credential; fleet App token if run in an App-configured container | inferred: operator-invoked `next-task-id --audit --reap --apply` CLI in that checkout/container; not an automatic daemon reap |

The release lease is a concurrency condition, not proof of server authorization.
The initial claim needs creation, not delete or force-update permission. Takeover
and branch recording need update permission; release and reap need delete
permission. Local guards and [pre-push exemptions](../../hooks/pre-push#L79)
do not grant any of those capabilities remotely.

## Production lane and credential routing

| Production caller / operations reaching the sites above | Credential route | Where the push runs |
|---|---|---|
| inferred: ordinary/batch `next-task-id`, [run-task.ts:17747](../../src/run-task.ts#L17747); prefixed mint, [16795](../../src/run-task.ts#L16795); claim and eligible takeover | inferred: operator checkout credential for host invocation, worker token for worker invocation, fleet App token for App-configured CLI; the command does not identify the effective token | inferred: invoking process/container; ordinary allocation uses `publicRoot`, prefixed allocation the selected target runner |
| inferred: plan reservation, [run-task.ts:36034](../../src/run-task.ts#L36034), and release, [36004](../../src/run-task.ts#L36004) | inferred: fleet App token selected by host registry, scoped credential socket; missing registry retains ambient operator checkout credentials, unusable registry refuses | inferred: plan harness in the invoking host/fleet container, using `idCwd` for the reservation repository, before worker spawn and during cleanup |
| inferred: triage reservation, [run-task.ts:35223](../../src/run-task.ts#L35223), and release, [35699](../../src/run-task.ts#L35699) | inferred: fleet App token through hardened host-worktree Git and daemon socket when configured; operator checkout credentials for standalone ambient invocation | inferred: triage harness in daemon/CLI container; reservation uses `entryRoot`, cleanup uses `repoDir` |
| inferred: approve reservation, [run-task.ts:39240](../../src/run-task.ts#L39240), and release, [39143](../../src/run-task.ts#L39143) | inferred: fleet App token in fleet container, otherwise operator checkout credential; `approveRun` selects public clone for destination filings or filing worktree | inferred: approval harness container/process, not the drafting worker |
| inferred: approve-batch reservation, [run-task.ts:39895](../../src/run-task.ts#L39895), and release, [39828](../../src/run-task.ts#L39828) | inferred: fleet App token or operator checkout credential; `batchRun` reserves, hardened clone runner releases | inferred: batch approval harness container/process |
| inferred: CI-learning/garden mint, [run-task.ts:15641](../../src/run-task.ts#L15641), release, [15685](../../src/run-task.ts#L15685), async release, [15691](../../src/run-task.ts#L15691), and retry/retake, [15695](../../src/run-task.ts#L15695) | inferred: fleet App token inherited by Git in fleet execution; operator checkout credential in manual execution; async minter spawns a Node child invoking the same sync minter ([15707](../../src/run-task.ts#L15707)) | inferred: garden/CI-learning harness or Node child in its container, using the reservation checkout `root`; retake delegates back to the shared reserver |
| inferred: sweep renumber reserver, [sweep.ts:15155](../../src/lib/sweep.ts#L15155), async follow-up reserver, [15194](../../src/lib/sweep.ts#L15194) | inferred: fleet App token via `planRepairGitRun`/hardened host-worktree Git, or operator checkout ambient credential; shared claim/takeover protocol, no additional direct push site | inferred: sweep/plan-repair harness container; sync destination repair uses own checkout for reservations, product repair its product worktree; async helper defaults to supplied worktree |
| inferred: fix-lane repair allocator, [fix.ts:7673](../../src/cli/commands/fix.ts#L7673) | inferred: fleet App token or operator checkout credential via the same sweep reserver | inferred: fix harness/container invoking `reservePlanRepairTaskId`, not a separate reservation implementation |
| inferred: set-aside task-file landing release, [feedback-landing.ts:3450](../../src/lib/feedback-landing.ts#L3450), called at [3576](../../src/lib/feedback-landing.ts#L3576) | inferred: fleet App token or operator checkout credential via caller's public-repository `reservationGit`; absent runner refuses release | inferred: landing/garden harness container, after checking recorded holder branch and filed-ID sources |
| inferred: audit reap, [run-task.ts:17339](../../src/run-task.ts#L17339) | inferred: operator checkout credential, or fleet App token if the CLI runs under fleet App configuration | inferred: explicit operator CLI; `--audit` or reap preview alone does not delete |

Material credential producers, rather than lane names, determine the actual route:

- The container entrypoint installs a helper reading `GH_TOKEN` at call time
  ([deploy/entrypoint.sh:126](../../deploy/entrypoint.sh#L126)). App refresh writes
  the minted installation token to that variable
  ([github-app.ts:231](../../src/lib/github-app.ts#L231)); CLI token renewal is
  armed before command dispatch ([run-task.ts:44855](../../src/run-task.ts#L44855)).
- The daemon starts its scoped Git socket after the App first-mint barrier
  ([daemon.ts:2876](../../src/cli/commands/daemon.ts#L2876)); the socket is registered
  with the Git leaf ([secret-boundary.ts:640](../../src/lib/secret-boundary.ts#L640)).
  Hardened Git re-adds the harness socket only for a worktree wired to it;
  otherwise it retains vetted system/global helpers
  ([worktree-git.ts:347](../../src/lib/worktree-git.ts#L347)).
- Plan explicitly resolves the host registry
  ([secret-boundary.ts:688](../../src/lib/secret-boundary.ts#L688)), opens the
  App socket ([764](../../src/lib/secret-boundary.ts#L764)), and wires the
  reservation worktree before reserving
  ([run-task.ts:36017](../../src/run-task.ts#L36017)). Release runs before
  unwiring ([secret-boundary.ts:789](../../src/lib/secret-boundary.ts#L789)).

## Authorization matrix: claim versus inference

| Credential / lane | Create reservation | Update holder | Delete reservation |
|---|---|---|---|
| inferred: worker token, restricted web/cloud agent proxy lane | prior claim W1-T2203: HTTP 403 for tested reservation push while branch push succeeded | inferred: unmeasured; creation refusal does not separately test an update | inferred: unmeasured |
| inferred: worker token, other worker containers | inferred: W1-T2203 reports container-written anchors, without proving present credential identity or permission | inferred: unmeasured | inferred: unmeasured |
| inferred: fleet App token, daemon/plan/triage/approval/garden/sweep/fix lanes | inferred: production route exists; current installation grant and proxy policy unmeasured | inferred: shared takeover route exists; authorization unmeasured | inferred: guarded release/reap route exists; authorization unmeasured |
| inferred: operator checkout, manual CLI/host lane | inferred: W1-T2203 reports a successful host creation; present operator credential and permissions unmeasured | inferred: unmeasured | inferred: explicit reap/release route exists; authorization unmeasured |

## Read, mirror, and other-namespace paths

`recovery-refs.ts` is not an `refs/rmd-id` mirroring implementation at this SHA.
Its header mentions the namespace, but its namespace constant is
[`refs/rmd-recovery`](../../src/lib/recovery-refs.ts#L22), its remote listing is
[line 57](../../src/lib/recovery-refs.ts#L57), and its publishing push is
[line 94](../../src/lib/recovery-refs.ts#L94). Retention deletes at
[line 201](../../src/lib/recovery-refs.ts#L201) consume recovery records and the
recovery-only origin map. These are inferred fleet App token / daemon-container
operations on recovery refs, not additional reservation writers.

Reservation listing in [task-id-reservation.ts:370](../../src/lib/task-id-reservation.ts#L370)
and audit listing/private-namespace fetch in
[run-task.ts:17093](../../src/run-task.ts#L17093) and
[17135](../../src/run-task.ts#L17135) read origin. Local mirroring during fetch
does not push or delete origin's reservation refs. Plan migration/move reads
reservation evidence; it does not mint or delete reservations. Test fixture
runners and arbitrary manual Git commands are not additional production code
sites. This inventory establishes source routing, not live deployment parity,
repository rulesets, proxy configuration, or effective App/PAT scopes.
