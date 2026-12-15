# Linux worker Unix socket measurement

On Linux the current worker settings and allowUnixSockets(TMPDIR) both refuse every Unix socket; allowAllUnixSockets(true) allows the bind and also lets a worker obtain a token from the daemon's credential socket.

## Results

Measured on Linux on 2026-12-15 through the Bash tool of the installed Claude CLI, inside its own sandbox.

| `sandbox.network` setting | Unix socket bind result under the worker TMPDIR | Connect to the daemon's `git-credential/helper.sock` |
| --- | --- | --- |
| Current `settings/worker.json` | Refused: `socket(AF_UNIX)` returns EPERM, so `bind(2)` is never reached | Refused: `socket(AF_UNIX)` returns EPERM; the daemon served 0 requests |
| allowUnixSockets(TMPDIR) | Refused: the same EPERM at `socket(AF_UNIX)` | Refused: the same EPERM; 0 requests served |
| allowAllUnixSockets(true) | Allowed: stream and datagram sockets bind | Allowed: the worker connected and received a 56-byte reply holding a token; 1 request served |

Stream and datagram sockets gave the same result under each setting.

## What this means for a grant

- allowUnixSockets has no effect on Linux. A grant limited to the worker's TMPDIR cannot be expressed there.
- allowAllUnixSockets(true) is not a narrower substitute. It removes the block for every path, and a worker that can open the
  daemon's socket file can ask it for a git credential. File permissions do not prevent this: the socket is mode 0600, and the
  worker runs as the same user.
- This record changes no setting and approves no grant.

## Why the setting is ignored

The installed SDK says so at `sdk.d.ts:9892`, above `allowUnixSockets?: string[]`:

> macOS only: Unix socket paths to allow. Ignored on Linux (seccomp cannot filter by path).

The probe's `/proc/self/status` agrees. Both refusing settings ran with `Seccomp: 2` and two filters. allowAllUnixSockets(true)
ran with `Seccomp: 0` and no filter.

## Method

- **Host:** a GitHub-hosted runner, Linux `7.0.0-1020-azure` x86_64, uid 1001, Node `v24.23.0`, bubblewrap `0.11.1`. The run was
  [49599049658](https://github.com/craigoley/remudero/actions/runs/49599049658), at commit
  `dde02d337498c12ac99712346155edda85bed7f8` on a measurement branch that is not for merging.
- **CLI:** `@anthropic-ai/claude-agent-sdk` `0.3.337`, Claude Code `2.1.337`, from this repository's lockfile.
- **Settings:** `renderWorkerSettings` rendered `settings/worker.json`, and `startWorkerEgressProxy` supplied the proxy ports. Each
  run then added only the setting named in its row under `sandbox.network`, with `settingSources: []`.
- **Model:** none. A local stub answered the CLI's API requests with one Bash call that ran the probe. No real credential was used.
- **Daemon socket:** `startDaemonGitCredentialSocket` served `<state>/git-credential/helper.sock` from a temporary state directory,
  with a minter that returned a dummy string and counted its calls.

In the same process, the probe wrote and read a file under TMPDIR, bound a TCP socket on `127.0.0.1`, and bound a stream and a
datagram Unix socket in a new directory under TMPDIR. It then checked that `helper.sock` was visible and sent it a git credential
request.

## Controls

- Outside the sandbox, before and after the three runs, every step succeeded, including the credential request. The listener was
  therefore working whenever the sandbox refused it.
- Inside the sandbox, the file and TCP steps succeeded and `helper.sock` was visible under all three settings. The refusals are
  specific to Unix sockets and are not a missing path or a general failure.

## Limits

- The production host was not measured. The runner uses the same CLI and settings, but a different kernel build and no container.
- The socket was the production server on a temporary state directory, not the live daemon's.
- Ubuntu's `bwrap-userns-restrict` AppArmor profile had to be unloaded on the runner. With it loaded, the CLI's `apply-seccomp`
  helper could not start, and no command ran at all under the two settings that install the filter. allowAllUnixSockets(true) gave
  the same result with and without the profile.
- A worker inside another sandbox cannot repeat this. The earlier attempts ran under an enclosing filter that already refused
  `socket(AF_UNIX)`, whatever the Claude settings were.
