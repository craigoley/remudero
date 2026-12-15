# Linux worker Unix socket measurement

Unix socket creation fails with EPERM in the enclosing worker; neither socket grant nor daemon connect behavior has been measured in Claude.

## Operator precondition

The amended task requires the operator to record a decision to enable
`allowUnixSockets(TMPDIR)` and `allowAllUnixSockets(true)` in the worker SDK
before measurement. That operator decision has not been provided to this
round, and this task does not change `settings/worker.json`. The checkout's
current `sandbox.network` contains neither setting. Measurement is blocked
until the operator records and applies the required decision on an authorized
Linux worker.

## Host and scope

Observed on 2026-12-15 at 13:23 UTC in the Linux implementation worker for
W1-T16451, checkout `740d4b10eb7382b9aa62bff86067b2cd5ad00cce`:

- Linux `7.0.0-1017-azure`, x86-64, uid/gid `1000/1000`.
- Node `v24.23.0`; Python `/usr/bin/python3`.
- Installed `@anthropic-ai/claude-agent-sdk` version `0.3.337`, with
  `claudeCodeVersion` `2.1.337`; `claude --version` also reports `2.1.337`.
- Worker `TMPDIR=/tmp/rmd-codex-worker-6s3Ur6`.
- `/proc/self/status`: `NoNewPrivs: 1`, `Seccomp: 2`, `Seccomp_filters: 1`.

This session runs under Codex's enclosing permission profile. Reading
`settings/worker.json` does not apply its Claude sandbox to a command executed
here. In particular, an enclosing seccomp restriction cannot be relaxed by a
setting in a child sandbox. No result below is represented as an execution of
the Claude Bash tool under that settings file.

The requested document was absent locally and returned 404 from GitHub's
`main` contents endpoint before this edit. Reading `main/CLAUDE.md` succeeded
as the repository-access control. The host-side task record is not present in
this checkout; the supplied contract defines this record's scope.

## Installed policy and production path

`settings/worker.json` enables the sandbox, requires availability, and forbids
unsandboxed commands. Its `sandbox.network` contains `allowedDomains` but
neither Unix socket option. Both options belong under `sandbox.network`, not
at the sandbox root.

The installed SDK's `sdk.d.ts:9892` states, verbatim:

> macOS only: Unix socket paths to allow. Ignored on Linux (seccomp cannot filter by path). Merged across settings sources. When managed settings or a --settings file set allowUnsandboxedCommands: false, or managed settings set network.allowManagedDomainsOnly: true, values from project settings (.claude/settings.json and .claude/settings.local.json) are ignored.

That comment describes `allowUnixSockets?: string[]` at line 9894. The comment
at line 9896 describes `allowAllUnixSockets` as disabling Unix socket blocking
on both platforms when true. These are SDK declarations, not empirical proof
of either setting's behavior on this host.

Production supplies the policy through `spawnWorker` in `src/lib/worker.ts`:
the `options` object at lines 3854–3861 passes the private settings object or
`args.settingsFile` as `settings`, with `settingSources: []`. The egress setup
at lines 3987–3993 spreads the existing `sandbox.network` and adds proxy ports.
Thus a socket option would have to reach this settings object; merely naming
it in a probe or in project settings is insufficient.

Using `validateWorkerSettings` from `src/lib/settings.ts:247`, three in-memory
copies of the current template were validated successfully:

| Label | Change to the template's `sandbox.network` | Validation |
| --- | --- | --- |
| Current settings | None | OK |
| allowUnixSockets(TMPDIR) | `allowUnixSockets: [process.env.TMPDIR]` | OK |
| allowAllUnixSockets(true) | `allowAllUnixSockets: true` | OK |

These copies were not written to settings files or passed to a Claude worker.
Validation establishes the accepted shape only.

## Measured bind result and controls

The direct worker bind result is **blocked during socket creation**:
`socket(AF_UNIX, SOCK_STREAM)` raises `PermissionError: [Errno 1] Operation not
permitted`. Consequently `bind(2)` is never reached. This is not an observed
`bind(2)` return value under the Claude settings.

| Probe in the enclosing worker | Observed result |
| --- | --- |
| Write/read a private file under worker TMPDIR | Success; read back `control` |
| `socket(AF_INET, SOCK_STREAM)` then bind to `127.0.0.1:0` | Both succeed |
| `socket(AF_UNIX, SOCK_STREAM)` then bind under worker TMPDIR | Socket creation fails with errno 1; bind not reached |
| `socket(AF_UNIX, SOCK_DGRAM)` then bind under worker TMPDIR | Socket creation fails with errno 1; bind not reached |
| Stream probe inside nested bubblewrap | Exit 1 at socket creation, same errno 1 |

The nested command used `bwrap --ro-bind / / --bind "$probe_dir" "$probe_dir"
--unshare-user --unshare-pid --proc /proc -- /usr/bin/python3 ...`. It is a
second execution context inheriting the enclosing filter, not an independent
host control or a reproduction of Claude's sandbox policy.

A request to run a temporary Unix socket control outside the enclosing
sandbox was rejected by the execution tool with `approval request failed`.
There is no successful unrestricted AF_UNIX control, so these failures cannot
establish which restriction a standalone Claude worker would encounter.

Minimal reproduction of the direct stream probe:

```python
import socket
import tempfile

with tempfile.TemporaryDirectory(prefix="w1-t16451-control-") as directory:
    stream = None
    stage = "socket"
    try:
        stream = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        stage = "bind"
        stream.bind(directory + "/bind.sock")
        print("bind result: success")
    except OSError as error:
        print(stage, error.errno, error.strerror)
    finally:
        if stream is not None:
            stream.close()
```

Observed output: `socket 1 Operation not permitted`. All temporary probe
directories were removed by their context managers.

## Requested comparison and daemon connect

The production socket producer is `startDaemonGitCredentialSocket` in
`src/lib/secret-boundary.ts:600`. It derives its path through
`daemonGitCredentialSocketPath` at line 406: normally
`<state-root>/git-credential/helper.sock`, with a short-path fallback when
necessary. It creates a 0700 parent and applies mode 0600 to the socket.
`startCredentialHelperSocket` at line 345 serves credential requests there.

This worker's permission profile denies access to the live state root
`/home/node/Remudero/state`. The live socket was not inspected or contacted.
No credential request was sent. A missing listener, a filesystem denial,
socket creation failure, and a refused `connect(2)` are different outcomes;
none can substitute for measuring a connection to a known listening daemon.

| Requested Claude configuration | Bind under worker TMPDIR | Connect to daemon `git-credential/helper.sock` |
| --- | --- | --- |
| Current `settings/worker.json` | Unmeasured in Claude; enclosing worker fails before bind | Unmeasured; live state access denied by this session's profile |
| allowUnixSockets(TMPDIR) | Unmeasured; SDK says this option is ignored on Linux | Unmeasured; cannot infer refusal from the SDK declaration |
| allowAllUnixSockets(true) | Unmeasured; enclosing filter prevents a discriminating control | Unmeasured; cannot infer permission from the SDK declaration |

The record therefore supplies no measured authorization to ship a socket
grant. Completing the comparison requires a Linux execution context that can
run the installed Claude sandbox without this enclosing AF_UNIX restriction
and is authorized to contact the daemon socket. For each configuration, that
measurement must distinguish `socket`, `bind`, and `connect` errors and verify
the listener independently. A successful unrestricted AF_UNIX control is
required before interpreting a refusal as a Claude sandbox result.

## Fresh-session remeasurement

Repeated on 2026-12-15 at 13:37:53 UTC, with worker
`TMPDIR=/tmp/rmd-codex-worker-eClWMJ`. The host kernel, installed SDK version,
SDK declaration at `sdk.d.ts:9892`, and cited production symbols and settings
handoff were rechecked against this checkout. The process again reported
`NoNewPrivs: 1`, `Seccomp: 2`, and `Seccomp_filters: 1`.

The fresh probe used a private `TemporaryDirectory` under this worker's
TMPDIR. Its observed output was:

```text
TMPDIR write/read: success
AF_INET SOCK_STREAM: bind success
AF_UNIX SOCK_STREAM: socket errno 1 Operation not permitted; bind not reached
AF_UNIX SOCK_DGRAM: socket errno 1 Operation not permitted; bind not reached
```

The temporary directory was removed after the sockets were closed. These
controls establish that ordinary TMPDIR access and TCP binding work in the
same process that fails to create Unix sockets. They do not identify Claude's
policy as the cause: that process was executed directly by the Codex command
tool, without either proposed setting applied.

All three settings objects again passed `validateWorkerSettings`:
current settings, allowUnixSockets(TMPDIR), and allowAllUnixSockets(true).
They were validated in memory, not executed. Repeating this validation does
not supply the missing bind or connect results.

An outside-sandbox AF_UNIX bind control was requested through the command
tool's `require_escalated` mechanism. The tool rejected the request with
`approval request failed`; the control never ran. No alternate path around
the enclosing restriction was used. The current permission profile also
explicitly denies the live daemon state root, so no attempt was made to
inspect or contact its `git-credential/helper.sock`.

The acceptance evidence remains incomplete:

- Current-settings bind: the enclosing worker fails before `bind(2)`;
  a Claude Bash execution under the current settings is still required.
- allowUnixSockets(TMPDIR) and allowAllUnixSockets(true): neither has a
  measured bind result. Their labels and schema validation are not proof of
  runtime behavior.
- Daemon connect: refusal or permission has not been measured under any of
  the three settings. An inaccessible path is not a measured `connect(2)`
  refusal, and connecting to an absent socket would not test isolation from
  a listening daemon.

The three acceptance greps find text in this document, but cannot establish
that these experiments ran. The document must not be used to approve a
socket grant or to claim completion of the requested comparison. Finishing
it requires an authorized Linux worker measurement outside this enclosing
AF_UNIX restriction, with a verified listening daemon state-dir socket.
