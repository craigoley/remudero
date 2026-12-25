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

## GitHub evidence from PR #22160 (added later)

Source record: [pr-22160-api-record.md](pr-22160-api-record.md), at repository path docs/audits/pr-22160-api-record.md. Every value below is copied from that record; GitHub, the ledger and commits were not re-fetched for this section.

The ABSENT verdict above is not overturned by the API evidence below; it remains a statement about the checkout's plan surfaces.

Recorded API fields:

```text
endpoint: repos/craigoley/remudero/pulls/22160
merged: true
merged_at: 2026-12-13T10:51:25Z
merge_commit_sha: 769ffb5f48a9a45d21db6cfde457966fa1d1c540
head_ref: run-W1-T15144-1797153463543
base_ref: main
body_sha256: 1cf0afa2d211b312d726b1d4774e228e0aef054eeba219029666ebb8a1683a35
merge_commit_trailer: Remudero-Task: W1-T15144
```

Stored body of PR #22160, verbatim (519 bytes, SHA-256 1cf0afa2d211b312d726b1d4774e228e0aef054eeba219029666ebb8a1683a35):

```markdown
Trace the plan-task-move offer path to its last-good record and record each ceiling it enforces

## Decisions

- Keep private task fields host-side.

Acceptance:
- the note traces the plan-task-move offer path to the last-good record it reads | grep: last-good in docs/recon/plan-task-move-offer-ceilings.md
- the note states, for the plan-task-move offer path, whether it enforces each ceiling it defines or inherits | grep: ceiling enforcement in docs/recon/plan-task-move-offer-ceilings.md

Remudero-Task: W1-T15144
```

This establishes the public task description and acceptance record, not recovery of the original private host-side catalog. The public record carries the Remudero-Task: W1-T15144 trailer and its two grep-labelled acceptance criteria.

The proof labels are recorded here; this audit does not claim they were executed or independently establish the underlying implementation.
