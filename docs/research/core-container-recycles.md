# What recycled the core container in October 2026

The core daemon booted 107 times in the October window and changed containers 35 times.

The window runs from 2026-10-12 00:00 UTC through 2026-10-17 16:34:06 UTC.
Thirteen container changes came within 30 minutes of the preceding boot.

The replay read all three ledger forms in the October 11–18 rotation slice
(17 gzip files, zero plain rotations and the live file). The predecessor
at October 11 23:36:43 UTC shows the first in-window boot stayed in the
same container. The newest recorded sweep was at October 17 16:34:05 UTC.
The original filing used 100 gzip files and reported 36 changes and 14
close pairs from the same 107 boots. Its daily counts differ only on
October 16, where it reported five changes and the retained rows show four.
The original per-boot export would let us locate that difference.

| UTC day | Boots | New container | New container within 30 min |
| --- | ---: | ---: | ---: |
| October 12 | 23 | 11 | 6 |
| October 13 | 27 | 7 | 4 |
| October 14 | 17 | 3 | 1 |
| October 15 | 15 | 6 | 2 |
| October 16 | 13 | 4 | 0 |
| October 17 through 16:34 | 12 | 4 | 0 |
| Total | 107 | 35 | 13 |

The 30-minute evidence window follows the filing's measurement method.
The classifier uses the latest preceding container kickstart or checkout
placement in that window. These rows support the attribution and leave some callers unknown. A freshness, heap or
memory exit must come from the outgoing daemon run to explain a
same-container boot. A new container keeps its own attribution even
when the outgoing run wanted a freshness restart.

The 35 replacements split into 22 with a container kickstart, eight
with checkout placement only and five with no matching recycle row.
Sixty-nine same-container boots followed a freshness exit. The remaining
three lack a recognized exit row.
The October 16 22:27 replacement is in the placement group. The original
filing also found a deploy refusal seconds earlier that said the swap
had succeeded and a later reclaim had failed. Check that outcome when
reconciling this case with the aggregate kickstart count.

## October 17 overlaps

Every replacement that day followed an outgoing run's restart decision.
The last decisions below are the latest rows in each outgoing lifetime.
The timestamps establish order. They leave the cause of the overlap open.

| New boot UTC | Last restart decision UTC | Checkout placement UTC | Latch drain at the boundary |
| --- | --- | --- | --- |
| 00:25:18 | 00:18:20 | 00:24:18 | Open |
| 02:33:15 | 02:23:22 | 02:32:24 | No open latch recorded |
| 05:13:12 | 05:10:23 | 05:12:31 | Completed at 05:12:09 |
| 07:00:00 | 06:58:25 | 06:59:24 | No open latch recorded |

## Where a replacement is recorded

Source read at `f09fbf00c2`. The October replay uses the rows available
at the time. Current code gives future comparisons more evidence.

| Entry point | Evidence |
| --- | --- |
| Deploy tick, including image and creation drift | The deployer passes `deploy-tick` to the recycle script. It records `deploy.drain_handoff`, then `deploy.kickstart` or `deploy.restart_refused`. [Deployer](../../src/lib/deployer.ts) |
| Host watchdog through its rendered relaunch helper | The helper passes a `watchdog:` caller and records the result in the revival log. The watchdog also has a direct revival path when the container is missing. [Host unit installer](../../deploy/install-host-units.sh) |
| Direct operator invocation of the recycle script | The script writes `recycle.invoked` and `recycle.ended` with the same run ID. Unnamed invocations use the caller value `unattributed`. Pair the invocation with the outcome before crediting a caller with a swap. [Recycle script](../../deploy/recycle-container.sh) |
| Host update, fleet heartbeat, Codex mount helper and orphan-pause release | The current host update and mount helper prepare the launcher inputs. The heartbeat observes the supervisor. The orphan-pause helper can release the old drain and records that release. These paths provide context for the launcher audit. [Host update](../../deploy/host-update.sh) · [Heartbeat](../../scripts/fleet-heartbeat.sh) · [Codex mount helper](../../deploy/codex-sessions-mount.sh) · [Pause release](../../deploy/release-orphan-recycle-pause.sh) |
| Serve policy replacement | This replaces the serve container. A nearby serve-policy row does not establish what replaced the core daemon. [Serve policy](../../src/lib/serve-policy-convergence.ts) |

## Smallest change

First replay a recent window with the invocation and outcome rows and check
how often a named, completed recycle arrives while a freshness drain is
already open. The four October overlaps warrant that measurement. They
leave the direction of causation unresolved.

If the overlap persists, one option is for a confirmed recycle to take
ownership of an existing freshness drain. That can avoid a second drain
and preserves the existing fallback if the recycle refuses or fails.
It needs a clear handoff acknowledgment. A second option lets an image
advance that is already due to recycle wait briefly before requesting a
freshness exit. That avoids starting two drains but may extend how long a
daemon runs older code when the replacement is delayed.

The operator chooses when a replacement qualifies, how long a freshness
restart can wait, when it resumes after a failed swap, and whether any
remaining unnamed caller needs explicit attribution. The 30-minute
measurement window sets none of those policies. Approved changes belong
in separate implementation tasks.

Run the read-only report against a core ledger directory with
`node --import tsx scripts/core-boot-causes.mts --state <directory> --since <ISO date> --through <ISO date>`.
Use the file counts and newest relevant row to check coverage before using
the per-day totals.
