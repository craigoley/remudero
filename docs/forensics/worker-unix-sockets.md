# Linux worker Unix sockets: measured refusal and remaining measurement limits

Two worker sessions refuse Unix sockets before bind; an independent control was rejected, so the SDK grant comparison and daemon access remain unmeasured.

## Measurement boundary

Measured on 2026-12-15 through the current Codex worker's ordinary command tool,
without escalation, at source HEAD
`75349644ef654c928ce789e964df221d658aa808`. Environment:

```text
platform=Linux
kernel=7.0.0-1017-azure
node=v24.23.0
uid=1000
TMPDIR=/tmp/rmd-codex-worker-2DzRWJ
@anthropic-ai/claude-agent-sdk=0.3.337
SDK claudeCodeVersion=2.1.337
```

The installed SDK's package metadata and declarations were read directly.
`settings/worker.json` has `sandbox.enabled: true`, `failIfUnavailable: true`,
`allowUnsandboxedCommands: false`, and neither Unix-socket option in
`sandbox.network`. `renderWorkerSettings` in `src/lib/worker.ts:5205` renders that
template for Claude workers. This session is a Codex worker with an existing outer
sandbox: inspecting the Claude template does not prove that template configured
this session. The observations below establish this worker's refusal, not an
isolated measurement of the Claude SDK's Linux sandbox.

Before editing, the requested record was absent from both HEAD and the local
`origin/main` tree `980f09a6253e4ed1d0b67f73d65b5f1123687a02`, so none of its
three file grep proofs could pass. Reading the existing
`docs/forensics/rmd-launcher-worker-sandbox-eperm.md` tree entry was the positive
control for each tree inspection. These were local object/ref reads, not a fresh
remote-state or merge-state check. The task record was not present in either
`tasks.d/` or `plan/tasks.d/`; the supplied task contract defines this record's
scope.

## Installed setting semantics

`node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts:9892` says, verbatim:

> macOS only: Unix socket paths to allow. Ignored on Linux (seccomp cannot filter by path). Merged across settings sources. When managed settings or a --settings file set allowUnsandboxedCommands: false, or managed settings set network.allowManagedDomainsOnly: true, values from project settings (.claude/settings.json and .claude/settings.local.json) are ignored.

The adjacent declarations are `allowUnixSockets?: string[]` at line 9894 and
`allowAllUnixSockets?: boolean` at line 9898, under `sandbox.network`.
The latter's comment at line 9896 begins:

> If true, allow all Unix sockets (disables blocking on both platforms).

Thus `allowUnixSockets(TMPDIR)` means the array value `[process.env.TMPDIR]`,
whereas `allowAllUnixSockets(true)` means a boolean. The declarations describe
the SDK's intended behavior; they are not execution results. An inner setting
cannot remove a restriction already imposed on its parent process.

## Fresh-session verification and launch refusal

A second session on 2026-12-15 re-read `CLAUDE.md`, `AGENTS.md`,
`CONTRIBUTING.md`, the worker template and the installed SDK declarations before
editing. The SDK version remains `0.3.337`; the cited declaration lines and
production source symbols above and below still resolve. The supplied task
contract has no additional source file:line citations. Its host-side task record
is still absent from the checkout; a search of `plan/tasks.d/` found the
`W1-T10872` control record but no `W1-T16451` record.

Direct reads of the local commit/tree objects found this document absent at both
HEAD `75349644ef654c928ce789e964df221d658aa808` and the local `origin/main`
`4a9f902e2cb28536f0d5b6c07bd734e4a1e1fe26`. Both forensics trees had 110 entries
and contained `rmd-launcher-worker-sandbox-eperm.md` as a positive control. Thus
none of this task's three file grep proofs passes on that local main tree. This
is a local-ref observation, not a remote refresh or merged-PR determination.

The fresh session ran this probe through its ordinary command tool:

```python
import os, platform, socket, tempfile

print(platform.platform())
print("TMPDIR", os.getenv("TMPDIR"))
with tempfile.TemporaryDirectory(prefix="w1-t16451-") as d:
    p = d + "/regular"
    with open(p, "w") as f:
        f.write("control")
    with open(p) as f:
        print("file control", f.read())
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
            print("socket creation succeeded")
            s.bind(d + "/bind.sock")
            print("bind succeeded")
    except OSError as e:
        print("current", type(e).__name__, e.errno, str(e))
```

Returned output, exit 0 with the socket error handled:

```text
Linux-7.0.0-1017-azure-x86_64-with-glibc2.36
TMPDIR /tmp/rmd-codex-worker-7sRfVh
file control control
current PermissionError 1 [Errno 1] Operation not permitted
```

The context manager removed the private probe directory. The kernel again
refused socket creation, so the bind call did not execute.

An independent temporary bind control was then requested through `exec_command`
with `sandbox_permissions: "require_escalated"`. It would create and remove only
a temporary socket directory; it would not access the daemon state root. The
execution service rejected the request before starting Python:

```text
exec_command failed: CreateProcess { message: "Rejected(\"approval request failed\")" }
```

This is a launch/approval refusal, not a bind result. No independent child ran,
and the refusal supplies no evidence for either grant setting. The second
session's filesystem policy also explicitly denies
`/home/node/Remudero/state`; no access to that root was requested or attempted.

## Results by setting

| Setting | bind result under worker TMPDIR | Connect to daemon state-root `git-credential/helper.sock` |
| --- | --- | --- |
| Current worker; inspected Claude template has neither grant | Node reports `listen EPERM`; Python reports `socket(AF_UNIX, SOCK_STREAM)` returns errno 1 before `bind(2)` is reached | Not attempted against the daemon. A TMPDIR connect control reports `connect EPERM`; Python cannot create the required socket. |
| allowUnixSockets(TMPDIR) | Not measured in a separately configured SDK worker. The installed declaration says this option is ignored on Linux. | Not measured under this setting. |
| allowAllUnixSockets(true) | Not measured in a separately configured SDK worker. The installed declaration says this disables Unix-socket blocking. | Not measured under this setting; no evidence that the daemon endpoint remains refused. |

The two grant rows are explicitly unknown, not measured failures or successes.
No settings or source file was changed, and no child configured with either grant
was launched. Repeating a probe beneath this already restricted parent would not
isolate either SDK setting's effect.

## Current worker probe and controls

The following Python program ran through the ordinary command tool. It uses a
private directory under the existing worker TMPDIR and removes it on exit:

```python
import json, os, socket, tempfile

with tempfile.TemporaryDirectory(prefix="w1-t16451-", dir=os.environ["TMPDIR"]) as d:
    regular = os.path.join(d, "regular")
    with open(regular, "w") as f:
        f.write("ok")
    with open(regular) as f:
        print("regular file control=" + f.read())
    try:
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    except OSError as e:
        print("socket result=" + json.dumps({"errno": e.errno, "error": e.strerror})
              + "; bind not reached")
    else:
        try:
            s.bind(os.path.join(d, "probe.sock"))
            print("bind result=success")
        except OSError as e:
            print("bind result=" + json.dumps({"errno": e.errno, "error": e.strerror}))
        finally:
            s.close()
```

Returned output, exit 0 because the probe handles the error:

```text
regular file control=ok
socket result={"errno": 1, "error": "Operation not permitted"}; bind not reached
```

A separate Node probe created another private TMPDIR directory, wrote and read
the same regular-file control, called `net.createServer().listen(probePath)`,
then called `net.createConnection({path: absentControlPath})`. It awaited each
error or success event and removed its directory after both operations finished.
Returned output, exit 0 with both socket errors handled:

```text
regular file control=ok
bind/listen result={"code":"EPERM","errno":-1,"syscall":"listen","address":"/tmp/rmd-codex-worker-2DzRWJ/w1-t16451-node-oGygos/probe.sock"}
connect control={"code":"EPERM","errno":-1,"syscall":"connect","address":"/tmp/rmd-codex-worker-2DzRWJ/w1-t16451-node-oGygos/absent-control.sock"}
```

Node's `syscall: "listen"` label alone does not prove `bind(2)` was reached.
The independent Python result distinguishes socket creation from bind. The
regular-file controls establish that ordinary TMPDIR file access works. The
absent-path connect control has no listening peer: it establishes the returned
error for that operation, not reachability of a live daemon.

## Daemon endpoint and unresolved boundary

`daemonGitCredentialSocketPath` in `src/lib/secret-boundary.ts:406` produces
`join(stateDir, "git-credential", "helper.sock")`, with a short-path fallback
when needed. `startDaemonGitCredentialSocket` at line 600 obtains that path and
starts its listener; the parent directory is mode 0700 and the socket mode 0600.
These are production source observations, not evidence that a listener exists
on this host.

This session's explicit filesystem policy denies the daemon state root
`/home/node/Remudero/state`. No state files were read, no daemon socket was
inspected or connected, and no credential request was sent. Consequently this
record cannot establish whether a connect to that endpoint is refused or allowed
under each SDK setting. In particular, the current worker's `EPERM` cannot be
used to claim containment after `allowAllUnixSockets(true)`.

The full three-setting Linux SDK experiment requires a host-side launch boundary
that can vary the SDK sandbox independently and can verify a live daemon endpoint
without exposing credentials. That boundary is unavailable to this session. The
grant comparison and daemon-connect acceptance requirements remain unresolved;
the matching grep strings in this record are not proof those measurements ran.

Completion requires three actual SDK sandbox launches, each using the same
worker template and changing only the socket option: neither option,
`allowUnixSockets(TMPDIR)`, and `allowAllUnixSockets(true)`. Each launch must
report socket creation separately from bind, and refusal separately from a
successful connect to a verified listening daemon `git-credential/helper.sock`.
A missing endpoint, a failed launch or an inherited outer restriction cannot
substitute for those results. The daemon-connect measurement requires a launch
authority permitted to reach that endpoint; this session does not have it.

Both private probe directories were removed after their consumers finished.
Shared dependencies, the worker TMPDIR, existing caches and daemon state were
preserved. The deliverables are this record and the regenerated docs index.
