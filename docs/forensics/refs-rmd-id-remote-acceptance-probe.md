# refs/rmd-id remote acceptance: sentinel push probe

One run tried to create a throwaway `refs/rmd-id/` sentinel on origin from a sandboxed worker shell.
**Remote acceptance is still UNKNOWN.** Both create attempts stopped on the client, because the shell
could not reach its Git credential. Origin never gave an authorization decision.

Measured on 2026-12-23 (UTC) at `9cffcaa326f4d9775b08a0fe766660b3a6974b42`, from the run's own
checkout. Task: W1-T18249. It follows the source inventory in
[refs-rmd-id-write-permissions.md](refs-rmd-id-write-permissions.md), and it fills no cell of that
document's authorization matrix.

## Sentinel

| Item | Value |
|---|---|
| Ref | `refs/rmd-id/probe-196b78188931x` |
| Commit | `c4643389d53a87f3da6c70981ffcccecffdb18ec` |
| Tree | `4b825dc642cb6eb9a060e54bf8d69288fbee4904` (the empty tree) |
| Parents | 0 |

The name does not match `RESERVATION_REF_RE` in
[task-id-reservation.ts](../../src/lib/task-id-reservation.ts), so no allocator reads it as an id.
`git commit-tree` wrote the commit locally (exit 0). It is an unreachable object in the local
repository and was never sent.

## Baseline, before any write (17:22:27Z)

| Step | Exit | stderr | Result |
|---|---|---|---|
| `gh api rate_limit` | 0 | empty | core 12221 of 15000 remaining (2779 used); graphql 9896 of 10000 remaining |
| `git ls-remote origin 'refs/rmd-id/*'` | 0 | empty | 14157 refs, all ending in `-T<digits>`; no `probe-` ref |

## Probe steps

Each push used the plain refspec `git push --porcelain origin <commit>:<ref>`, with no `+` and no
lease, the create-if-absent shape that reservation claims use.

### Create, first attempt (17:22:57Z)

Exit 128. stdout empty. No HTTP status: the push did not go through `gh`, and git reported none.
Full stderr:

```text
fatal: could not read Username for 'https://github.com/craigoley/remudero.git': No such device or address
```

### Create, the one retry (17:23:42Z)

The same refspec and credential route, with `GIT_TRACE=1` and `GIT_TERMINAL_PROMPT=0` added. Exit 128.
stdout empty. No HTTP status. Full stderr (the engine directory is shortened to `<engine>`, the state
directory to `<state>`):

```text
17:23:42.437432 git.c:460               trace: built-in: git push --porcelain origin c4643389d53a87f3da6c70981ffcccecffdb18ec:refs/rmd-id/probe-196b78188931x
17:23:42.437670 run-command.c:655       trace: run_command: git remote-https origin https://github.com/craigoley/remudero.git
17:23:42.452375 git.c:750               trace: exec: git-remote-https origin https://github.com/craigoley/remudero.git
17:23:42.452429 run-command.c:655       trace: run_command: git-remote-https origin https://github.com/craigoley/remudero.git
17:23:42.658045 run-command.c:655       trace: run_command: 'node "<engine>/scripts/git-credential-socket-helper.mjs" "<state>/runs/run-W1-T18249-1798046200512-d073/git.sock" get'
fatal: could not read Username for 'https://github.com/craigoley/remudero.git': terminal prompts disabled
```

### Why no credential arrived

The worktree's Git config clears the inherited credential helpers and names one socket helper,
[git-credential-socket-helper.mjs](../../scripts/git-credential-socket-helper.mjs). The socket file
existed. A direct Node connection to it from the same shell failed with `connect error: EPERM connect`.
The helper prints nothing when its round trip fails, so git had no username to send.

The shell's environment also held a `GH_TOKEN`. The probe did not point git at it: the socket wiring
exists to keep worker pushes off that ambient token
([worker.ts](../../src/lib/worker.ts), at the `wireCredentialHelperSocket` call).

### Read-back

`git ls-remote origin <sentinel> refs/rmd-id/W1-T18249`, run after each create attempt. The second
name is an existing reservation, used as a positive control.

| After | Exit | stderr | read-back sha for the sentinel | Commit sha | Comparison | Control |
|---|---|---|---|---|---|---|
| first attempt | 0 | empty | none (no line) | `c4643389d53a87f3da6c70981ffcccecffdb18ec` | not equal: the ref is absent | `c6afa58cf5f416ad0ef11fc569b62714469855a6` listed |
| retry | 0 | not captured separately; none printed | none (no line) | `c4643389d53a87f3da6c70981ffcccecffdb18ec` | not equal: the ref is absent | `c6afa58cf5f416ad0ef11fc569b62714469855a6` listed |

These reads succeeded without the credential because the repository serves them anonymously. A
successful `ls-remote` here says nothing about write access.

### Delete

Not run. There was no ref on origin to delete, so there is no delete exit status, stderr or
post-delete read-back. The two read-backs above show `refs/rmd-id/probe-196b78188931x` absent, so it
is not a stray ref. Delete acceptance is UNKNOWN.

## 403 classification

No step received a 403, or any other refusal from origin.

| Class | Meaning used here | Count |
|---|---|---|
| PERMISSION | a 403 whose error names the ref, while `rate_limit` shows quota remaining | 0 |
| THROTTLE | a 403 that the rate or secondary limit explains | 0 |
| UNKNOWN | any other 403 | 0 |

The two exit 128 results are local credential failures. They are not 403s and are not evidence for or
against permission.

`rate_limit` after the probe (17:23:43Z): `gh api rate_limit -i` exited 0 with empty stderr and
`HTTP/2.0 200 OK`; core 12156 of 15000 remaining (2844 used), graphql 9890 of 10000 remaining. Two
limits on what these readings show: `gh` authenticated with the ambient `GH_TOKEN`, not the
credential the push would have used, and primary quota does not reveal a secondary limit.

## plan-destination row

The repository name was read from the configured source, the `repository` field of
`<state>/plan-destination.json`. It differs from origin. It is withheld here because it names a
private repository.

| Step | Exit | stderr | Result |
|---|---|---|---|
| read the configured name | 0 | none | readable, `<owner>/<name>` form |
| `git ls-remote https://github.com/<plan-destination>.git 'refs/rmd-id/probe-*'` | 128 | `fatal: could not read Username for 'https://github.com/<plan-destination>.git': terminal prompts disabled` | no refs listed; read access not established |

No write was attempted there. Create, read-back and delete acceptance for the plan-destination
repository are all UNKNOWN.

## What would complete the measurement

Run the create, read-back and delete steps from a process that can reach its Git credential, such as a
harness or host process rather than a sandboxed worker shell. Record which credential ran it.
