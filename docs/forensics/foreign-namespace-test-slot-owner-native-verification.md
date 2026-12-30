# Foreign-namespace test-slot owner native verification

Recorded 2026-12-30 UTC against checkout
`fe2e220716c2449f6d4c1959df3f5685ffef39d9`.
Result: **native contract verification NOT_RUN**. This session exposes an Azure
Linux kernel through a container, without a user systemd scope launcher or a
writable cgroup hierarchy. Successful namespace probes below are kernel evidence
of namespace creation only; they do not prove reservation retention or release.
Azure VM identity and access to the host's initial PID namespace were not established.

## Checkout verification

Read `CLAUDE.md` and `AGENTS.md` before probing. The report path is absent from
local `origin/main` (`830acc5e7fda3eb82177e04fe7e7a3b5cfa1e053`), which is one
commit ahead of HEAD. Thus none of the three report text proofs exists there.
The named base commit was read from this checkout, including its cgroup and age
judge definitions; prerequisite integration is not runtime evidence.

Rechecked the cited surfaces at HEAD:

| Surface | Observed location and behavior |
| --- | --- |
| Cgroup identity | `src/lib/test-slot.ts:1714`, `probeCgroupIdentity`: dedicated scope, host, UID, boot, cgroup namespace and pinned dev/ino guards; populated 1 is live, populated 0 is complete ended evidence. |
| Age judgment | `src/lib/test-slot.ts:2653`, `judgeTestSlotHoldAge`: missing evidence and exact owner-lane command. |
| Private record branch | `src/lib/test-slot.ts:3562` (adjacent to cited 3561): private records use owner-lane recovery before the shared-record aged logic. A private directory does not imply a shared-format reservation. |
| Retained UNKNOWN | `src/lib/test-slot.ts:3578`, `retainUnknown`: one aged diagnostic per observed reservation. |
| Additional release evidence | `src/lib/test-slot.ts:3591`, `probeAgedNamespace` (the cited 3593 is inside it): PID namespace and process-start observations also participate. Cgroup mismatch alone does not guarantee indefinite retention after natural exit. |
| Owner release | `scripts/test-slot-owner-release.mjs:9` imports `releaseTestSlotForOwner`; `runOwnerRelease` calls it at line 41 with exact CLI identity fields. |
| Namespace sweep | `scripts/test-slot-namespace-sweep.mjs:7` imports `sweepEndedNamespaceTestSlots`; `runNamespaceSweep` is declared at line 14 and calls the sweep at line 20. |
| Identity suite | `test/ci/suites/a-foreign-namespace-test-slot-owner-is-proven-ended-by-its-cgroup-identity.test.ts`: imports at line 9; live at 76, ended at 90, unavailable/mismatch at 111, replacement at 133, real current-process readers at 204. Lifecycle cases inject evidence. |
| UNKNOWN suite | `test/ci/suites/an-unobservable-test-slot-owner-stays-unknown-and-says-how-to-recover-it.test.ts`: imports at 9 and 13; aged recovery at 71, mismatch at 154, FIFO at 185. These are fixture evidence. |
| Doctor | `src/lib/doctor.ts:403`, `judgeTestSlotHolds`: aged holds produce WARN `test-slot-holds` and the recovery command. |

The sandbox mechanism named by `src/lib/test-slot.ts:2081` is Codex's
**bubblewrap (`bwrap`)**. Reading `src/lib/worker-provider.ts` does not establish
that all current workers use a fresh PID namespace: its Codex path delegates to
the installed Codex sandbox (`codex-linux-sandbox`, comment at 4159), while
`openWeightCheckSandboxArgv` at 6287 uses `--unshare-user` and `--unshare-net`,
without `--unshare-pid`. The explicit bubblewrap PID probe below demonstrates the
requested isolation mechanism, not the fleet's installed sandbox configuration.

## Environment observations

Commands and output from the initial shell probe:

```text
$ date -u +%FT%TZ
2026-12-30T02:25:34Z
$ uname -a
Linux 728f8afc65a3 7.0.0-1017-azure #17~24.04.1-Ubuntu SMP PREEMPT Thu Sep 24 18:46:57 UTC 2026 x86_64 GNU/Linux
$ id
uid=1000(node) gid=1000(node) groups=1000(node)
$ findmnt -n -o TARGET,FSTYPE,OPTIONS /sys/fs/cgroup
/sys/fs/cgroup cgroup2 ro,nosuid,nodev,noexec,relatime,nsdelegate,memory_recursiveprot
$ cat /proc/self/cgroup
0::/
$ command -v systemd-run bwrap unshare
/usr/bin/bwrap
/usr/bin/unshare
$ systemd-run --user --scope --quiet /bin/sleep 0
/bin/bash: line 1: systemd-run: command not found
```

A Python subprocess probe of the absolute executable confirmed the missing
launcher without PATH ambiguity:

```text
$ /usr/bin/systemd-run --user --scope --quiet /bin/sleep 0
[Errno 2] No such file or directory: '/usr/bin/systemd-run'
exit=NOT_STARTED
$ stat -c 'dev=%d ino=%i mode=%A uid=%u' /sys/fs/cgroup
dev=31 ino=15710707 mode=drwxr-xr-x uid=65534
exit=0
$ cat /sys/fs/cgroup/cgroup.events
populated 1
frozen 0
exit=0
os.access(/sys/fs/cgroup, W_OK)=False
```

The root cgroup is shared infrastructure; its population and identity are only
environment observations. No process was moved into it and no mutation was
attempted. A first Python wrapper stopped on a PATH lookup PermissionError;
the absolute-path probe above resolved the question. No scope was started.

## Foreign PID namespace verification

**Live-silent slot retention: NOT_RUN. Naturally-ended cgroup-identity reclaim:
NOT_RUN. FIFO continuity across that release: NOT_RUN.** The required dedicated
scope cannot be created with the missing launcher and read-only hierarchy.
No owner reservation or waiter was started; no acquisition result is inferred.

The following smaller kernel probe did run. Python `tempfile.mkdtemp` created
`/tmp/rmd-codex-worker-lxAIq4/rmd-t11811-m8glemnr`, then `mkdir(mode=0o700)`
created its `slots` directory. Each child below received
`RMD_TEST_SLOT_DIR=/tmp/rmd-codex-worker-lxAIq4/rmd-t11811-m8glemnr/slots`.
The parent and children were observed in a single shell invocation, because
separate tool invocations need not have the same PID namespace.

```text
slot_dir_mode=0o700
$ readlink /proc/self/ns/pid /proc/self/ns/cgroup
pid:[4026533412]
cgroup:[4026532396]
exit=0
$ bwrap --unshare-user --unshare-pid --ro-bind / / --proc /proc -- sh -c 'printf "RMD_TEST_SLOT_DIR=%s\n" "$RMD_TEST_SLOT_DIR"; readlink /proc/self/ns/pid /proc/self/ns/cgroup; sleep 0.1'
RMD_TEST_SLOT_DIR=/tmp/rmd-codex-worker-lxAIq4/rmd-t11811-m8glemnr/slots
pid:[4026533605]
cgroup:[4026532396]
exit=0
```

This establishes a foreign PID namespace with the same cgroup namespace and a
bounded, naturally ending child. It does not establish a dedicated scope,
detached descendant, silent heartbeat, host waiter, or slot lifecycle. The probe
uses no `--die-with-parent`, signal, timeout kill, or cancellation.

## Namespace mismatch and owner-lane recovery

**Mismatch UNKNOWN retention: NOT_RUN. One aged diagnostic with missingEvidence
"cgroup namespace differs" and actionable recovery: NOT_RUN. Doctor WARN
`test-slot-holds`: NOT_RUN. Owner-lane release after natural exit: NOT_RUN.**
These require an actual reservation in a dedicated scope. Running doctor against
an empty private directory would not establish its aged-hold behavior, so it was
not substituted for the required observation. No fabricated identity or injected
probe was used as kernel evidence.

The same private-directory probe did establish cgroup namespace isolation:

```text
$ unshare --user --map-root-user --cgroup sh -c 'readlink /proc/self/ns/pid /proc/self/ns/cgroup; sleep 0.1'
pid:[4026533412]
cgroup:[4026533606]
exit=0
slot_directory_entries=[]
```

The cgroup namespace differs from the parent above. The child ended by its own
bounded sleep. Namespace inode numbers may be reused after namespace destruction;
these numbers are not cgroup directory dev/ino generation measurements.

The installed owner-lane CLI is
`node --import tsx scripts/test-slot-owner-release.mjs --slot-dir <private-dir> --slot <n> --nonce <ownerNonce> --pid <pid> --start <processStart>`.
Its five flags are required; exit 0 means released. It must run as the owner UID
inside the owner's PID namespace with terminal work evidence. No invocation was
made without an actual reservation. Maintaining a recovery lane in the owner
namespace is a prerequisite for the full experiment; namespace creation alone
does not supply one after PID namespace init exits.

## Cgroup generation reuse

**Create/remove/recreate at one cgroup path: NOT_RUN. First dev/ino: not measured.
Second dev/ino: not measured. Reuse: UNKNOWN.** The visible cgroup2 mount is
read-only and inaccessible for writes to UID 1000. No attempt was made to remount,
mutate a shared cgroup, or replace this experiment with ordinary filesystem inodes.
The single root dev/ino observation above is not a generation test.

W1-T11807's identity basis is **unverified on this kernel**, neither proven safe
nor demonstrated unsafe by this run. There is no observation of a waiter
acquiring while populated 1, a host waiter failing to resolve an actual recorded
dedicated scope, or reused cgroup dev/ino. None of those falsifiers was exercised.

## Safety and disposition

No live slot directory was read or modified. No reservation was created, no
process was signalled, and no daemon, live ledger, scope, or shared cgroup was
changed. All namespace children completed in the foreground with exit 0 after
their own bounded sleep. The private scratch directory was empty of slot records
and removed after this evidence was saved.

The full contract remains unverified. Completing it requires a worker execution
surface with the user scope launcher, a delegated writable cgroup subtree, and
the fleet's actual sandbox configuration observable from the host. Source and
fixture checks above describe current implementation only; they do not replace
any of the NOT_RUN kernel observations.
