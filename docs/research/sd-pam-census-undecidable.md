# Does systemd’s (sd-pam) member block the orphan-session census?

The availability check ran on 2026-12-16 from 16:07:36 to 16:08:16 UTC.
There was no observation window on a Linux host with a running systemd user manager.

## What the worker could observe

- The worker was in a container with `/.dockerenv` present and PID 1 reporting
  `codex-linux-san` in `/proc/1/comm`. `/run/systemd` and the system D-Bus socket
  were absent, and neither `loginctl` nor `systemctl` was installed. The worker
  had no usable connection to the deployment host.
- The worker’s process listing contained no `(sd-pam)` entry. No host
  `/proc/<pid>/cgroup` path or `session-N.scope` membership was observable.
- No closing session’s `loginctl` state or `KEEP session` / `ORPHAN session`
  output was captured from a host `DRY_RUN=1` pass. There were zero observed
  host passes, so member survival and consecutive-pass timestamps are unknown.

## What would make the session stay

In [the session reaper](../../deploy/rmd-session-reaper.sh), `scope_members`
reads `/proc/[0-9]*/cgroup` and deduplicates PID and scope pairs whose paths end
in `/session-[[:alnum:]]+\.scope`. The orphan pass takes a fresh census after
process handling and counts those pairs by scope. Once a closing session passes
the systemd unit checks, `members[u] > 0` keeps it whenever a process remains
in its scope. The count uses cgroup membership regardless of process name.
The `(sd-pam)` exemption in the earlier process pass governs signalling only.

verdict: UNOBSERVED
