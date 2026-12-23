# refs/rmd-id remote acceptance: sentinel push probe

Origin accepts a create-if-absent push to a throwaway `refs/rmd-id/` sentinel, and its delete, from the fleet App credential.
Measured on 2026-12-23 (UTC). Task: W1-T18249.

Two probes ran that day. The second, from the core daemon's container, completed every step. The first, from a
sandboxed worker shell, stopped on the client before origin could answer; it is kept below because it shows
that a worker shell cannot make this push.

This follows the source inventory in [refs-rmd-id-write-permissions.md](refs-rmd-id-write-permissions.md). It
measures one credential on one repository, and fills no other cell of that document's authorization matrix.

## Completed probe: the core daemon's container (18:46Z)

Run by hand with the operator's approval, inside the core daemon's container, whose harness checkout was at
`a5e6b5d9f05da2917f4bf73557e33b33c0ae9fdc`. The credential was a GitHub App installation token, minted by the
harness's own `refreshInstallationToken` ([github-app.ts](../../src/lib/github-app.ts)) from the container's App
settings. Git received it through the container's normal credential helper. The token was not printed or stored.

| Item | Value |
|---|---|
| Ref | `refs/rmd-id/probe-5d6c165b74d1x` |
| Commit | `c7d729c83cfc5389db62e646a1c511c58ebd6b97` (empty tree, 0 parents) |

| Step | Time | Exit | stderr | Result |
|---|---|---|---|---|
| `gh api -i rate_limit` | 18:46:06Z | 0 | empty | HTTP 200; core 14747 of 15000 remaining, graphql 9958 of 10000 remaining |
| `git ls-remote <origin> 'refs/rmd-id/*'` | 18:46:06Z | 0 | empty | 14175 refs, no `probe-` ref |
| create: `git push --porcelain <origin> <commit>:<ref>` | 18:46:06Z | 0 | empty | `[new reference]` |
| read-back after create | 18:46:09Z | 0 | empty | sentinel at `c7d729c83cfc5389db62e646a1c511c58ebd6b97`: equal to the commit sha |
| delete: `git push --porcelain <origin> :<ref>` | 18:46:09Z | 0 | empty | `[deleted]` |
| read-back after delete | 18:46:11Z | 0 | empty | sentinel absent; the control ref `refs/rmd-id/W1-T18249` still listed |
| `gh api -i rate_limit` | 18:46:12Z | 0 | empty | HTTP 200; core 14745 of 15000 remaining, graphql 9958 of 10000 remaining |

Both read-backs also asked for the control ref, and both listed it at `c6afa58cf5f416ad0ef11fc569b62714469855a6`. Git
does not report an HTTP status for a push that succeeds, so the create and delete rows have none. No sentinel is left
stray: a separate `git ls-remote` from another machine then listed no `refs/rmd-id/probe-*` ref.

What this does not show: the push used an absent ref, so it says nothing about how origin answers when the ref
already exists. It also says nothing about any other credential.

## First attempt: a sandboxed worker shell (17:22Z)

Measured at `9cffcaa326f4d9775b08a0fe766660b3a6974b42`, from the run's own checkout. Both create attempts stopped on the
client, because the shell could not reach its Git credential. Origin never gave an authorization decision.

### Sentinel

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

### Baseline, before any write (17:22:27Z)

| Step | Exit | stderr | Result |
|---|---|---|---|
| `gh api rate_limit` | 0 | empty | core 12221 of 15000 remaining (2779 used); graphql 9896 of 10000 remaining |
| `git ls-remote origin 'refs/rmd-id/*'` | 0 | empty | 14157 refs, all ending in `-T<digits>`; no `probe-` ref |

### Probe steps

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
post-delete read-back for this attempt. The two read-backs above show `refs/rmd-id/probe-196b78188931x` absent, so it
is not a stray ref. The completed probe measured the delete.

## 403 classification

No step of either probe received a 403, or any other refusal from origin.

| Class | Meaning used here | Count |
|---|---|---|
| PERMISSION | a 403 whose error names the ref, while `rate_limit` shows quota remaining | 0 |
| THROTTLE | a 403 that the rate or secondary limit explains | 0 |
| UNKNOWN | any other 403 | 0 |

The first attempt's two exit 128 results are local credential failures. They are not 403s and are not evidence for or
against permission.

The completed probe's `rate_limit` readings are in its table. `rate_limit` after the first attempt (17:23:43Z): `gh api rate_limit -i` exited 0 with empty stderr and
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
| `git ls-remote https://github.com/<plan-destination>.git 'refs/rmd-id/probe-*'` | 128 | `fatal: could not read Username for 'https://github.com/<plan-destination>.git': terminal prompts disabled` | first attempt: no refs listed; read access not established |
| the same `git ls-remote`, from the completed probe (18:46:12Z) | 0 | empty | no `probe-` refs; the fleet App credential can read this repository |

No write was attempted there. Create, read-back and delete acceptance for the plan-destination
repository are all UNKNOWN.

## What is still unmeasured

- Create, read-back and delete acceptance for the plan-destination repository.
- Origin's answer when the ref already exists.
- Credentials other than the fleet App installation token.
