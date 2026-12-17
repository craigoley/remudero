# W1-T15144 authoritative record search

authoritative-record-verdict: ABSENT
searched-surfaces: plan/tasks.yaml; plan/tasks.d/; MASTER-PLAN.md; LEARNINGS.md; DECISIONS.md; docs/; repository-wide filename and content searches; local origin/main blobs and path history; live origin main and W1-T17087 dispatch refs; CLAUDE.md; AGENTS.md; package.json; bin/rmd; src/run-task.ts; harness ledger (unreachable, not read)

Checked on 2026-12-17 at HEAD
`828e86e7cb6f2301d470634e1f4adaeaa17f50a7`. Local `origin/main` and the live
`refs/heads/main` returned by `git ls-remote` both matched this SHA: behind-count 0.
This finding concerns the task record available in this checkout, not whether the
task exists in a host-side catalog or whether its linked PR merged.

The authoritative W1-T15144 task record is absent from this checkout. The available
references describe retrospective outcomes and proposals; none supplies the task's
original title, acceptance criteria and proofs as a task record.

| Surface | Finding before adding this note |
| --- | --- |
| `plan/tasks.yaml` | Read and searched; no W1-T15144 record or reference. |
| `plan/tasks.d/` | Read all 5,350 files and searched their names and contents; no W1-T15144 record or reference. |
| `MASTER-PLAN.md` | Two references, at lines 297 and 785; neither is a task record. |
| `LEARNINGS.md` | Read and searched; no W1-T15144 reference. |
| `DECISIONS.md` | Read and searched; no W1-T15144 reference. |
| `docs/` | Read all 305 files; the only W1-T15144 reference is `docs/ORIENTATION.md:27`. |
| Harness ledger | No checkout-local `state/` directory or symlink exists. The host's `/home/node/Remudero/state` is denied by the session's filesystem policy; its ledger and archives were not read. |

`docs/ORIENTATION.md:27` links W1-T15144 to PR #22160 and describes a
ledger-credited outcome. `MASTER-PLAN.md:297` lists that same link among
ledger-credit rescues; line 785 names W1-T15144 in a procedural proposal for recon
`clean_single_strike`. These are leads, not a recovered task specification. No
GitHub API merge state, PR trailer or stored acceptance body was inspected, so this
note makes no independent claim about them.

The required surfaces were searched with
`rg -an 'W1-T15144|W1-T17087' plan/tasks.yaml plan/tasks.d MASTER-PLAN.md LEARNINGS.md DECISIONS.md docs`.
A separate Python byte scan read every file in those surfaces, found no NUL bytes,
and confirmed the same three W1-T15144 references. Each surface also contained
`W1-T` as a positive corpus control. Repository-wide filename and content searches
additionally checked for the task IDs; broad numeric matches in tests were unrelated
sequence numbers or check IDs. These searches establish absence at the named SHA,
not absence from inaccessible state or future revisions.

The W1-T17087 task record is also absent from the checkout's plan surfaces. This
audit follows the supplied task contract without creating or editing a plan record.
Before editing, `git show origin/main:docs/audits/w1-t15144-authoritative-record.md`
reported that the path did not exist, so neither required grep proof could pass
there. Its local `origin/main` path history was empty. The live W1-T17087 dispatch
ref was present; it was consulted only for the current task's claim check.
