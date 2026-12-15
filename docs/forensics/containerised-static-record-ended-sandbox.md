# Decide which process can prove a containerised static-record writer ended, and name the remedy

The process that waits for the exact writer it launched can prove that writer exited.

## SPAWNER-PROOF

The static record names the Node process that calls admission. `staticAdmission`
defaults to `process.pid` and writes that PID, its namespace, its kernel start
and the boot ID to the record. It installs an exit hook and returns a release
function that removes its own record. [src/lib/test-slot.ts:3191–3208](../../src/lib/test-slot.ts#L3191-L3208)

| Synchronous caller | Who launches the writer and what they observe |
| --- | --- |
| `runHeldTypecheck` | `npm run typecheck` launches a lifecycle shell that runs the Node writer, `scripts/typecheck.mjs`. The shell waits for Node and reports its status, or the shell can exec Node, in which case npm waits for the writer directly. npm 11.21.3 on this checkout starts the lifecycle command through `@npmcli/run-script/lib/run-script-pkg.js:66–84` and handles its child's code and signal on `close` in `@npmcli/promise-spawn/lib/index.js:39–61`. The Node writer takes the static admission on the warm path. [package.json:34](../../package.json#L34) · [scripts/typecheck.mjs:5–7](../../scripts/typecheck.mjs#L5-L7) · [src/lib/typecheck-run.ts:273–300](../../src/lib/typecheck-run.ts#L273-L300) |
| `typecheckStep` | The Node process running `rmd preflight` is the writer. Its ordinary launcher is the `tsx` CLI that `bin/rmd` execs. The installed `tsx/dist/cli.mjs:55` observes the Node child's `close` and propagates its exit status. The default preflight and the CI-parity typecheck call `typecheckStep` in-process. A caller starting the CLI entry directly would itself have the child to wait for. [bin/rmd:123](../../bin/rmd#L123) · [src/run-task.ts:21797–21800](../../src/run-task.ts#L21797-L21800) · [src/lib/commit-message.ts:582–601](../../src/lib/commit-message.ts#L582-L601) · [src/lib/commit-message.ts:718–724](../../src/lib/commit-message.ts#L718-L724) · [src/lib/ci-parity.ts:1822–1829](../../src/lib/ci-parity.ts#L1822-L1829) |

In both paths the writer itself launches the measured compiler through
`spawnSync`. Its direct child is the Node measurement wrapper, which
spawns and waits for the compiler command. The writer observes the wrapper's
result and releases admission in `finally`. The wrapper's result is evidence
about the work. The writer's own parent observes the writer's exit. [src/lib/typecheck-run.ts:188–191](../../src/lib/typecheck-run.ts#L188-L191) · [src/lib/typecheck-run.ts:310–326](../../src/lib/typecheck-run.ts#L310-L326) · [src/lib/commit-message.ts:472–484](../../src/lib/commit-message.ts#L472-L484) · [src/lib/commit-message.ts:615–619](../../src/lib/commit-message.ts#L615-L619) · [src/lib/typecheck-buildinfo.ts:459–495](../../src/lib/typecheck-buildinfo.ts#L459-L495) · [src/lib/typecheck-buildinfo.ts:538–552](../../src/lib/typecheck-buildinfo.ts#L538-L552)

If npm's lifecycle shell is killed before it collects Node's status, npm's
child notification establishes only the shell's exit. A parent cleaning up
after a crash needs a wait result for the actual writer or proof that the
writer's entire launch scope has ended.

## NESTED-PROC-MEASURED

**Yes.** On Linux `7.0.0-1017-azure` with util-linux `2.38.1`, a non-initial
PID namespace with its own procfs listed a live member of a nested PID
namespace. The outer user namespace supplied the privileges to mount procfs
and create the nested namespace. Each PID namespace mounted its own procfs.
The outer waiter read the nested member while it slept, then waited for the
launcher and checked the same entry again.

```sh
unshare --user --map-root-user --pid --fork --mount-proc sh -eu <<'OUTER'
printf 'outer pid=%s ns=%s\n' "$$" "$(readlink /proc/1/ns/pid)"
awk '/^NSpid:/' /proc/1/status
unshare --pid --fork --mount-proc sh -eu -c '
  printf "nested pid=%s ns=%s\n" "$$" "$(readlink /proc/1/ns/pid)"
  awk "/^NSpid:/" /proc/1/status
  exec sleep 3
' &
launcher=$!
for attempt in $(seq 1 100); do
  children=$(cat "/proc/$launcher/task/$launcher/children" 2>/dev/null || :)
  set -- $children
  if [ "$#" -eq 1 ] && [ "$(cat "/proc/$1/comm" 2>/dev/null)" = sleep ]; then
    member=$1
    break
  fi
  sleep 0.02
done
: "${member:?missing nested sleep}"
printf 'outer procfs contains /proc/%s, ns=%s\n' "$member" "$(readlink "/proc/$member/ns/pid")"
awk '/^(State|PPid|NSpid):/' "/proc/$member/status"
wait "$launcher"
test ! -e "/proc/$member/status"
printf 'launcher reaped, /proc/%s/status absent\n' "$member"
OUTER
```

```text
outer pid=1 ns=pid:[4026533255]
NSpid:  1
nested pid=1 ns=pid:[4026533257]
NSpid:  1
outer procfs contains /proc/6, ns=pid:[4026533257]
State:  S (sleeping)
PPid:   4
NSpid:  6  1
launcher reaped, /proc/6/status absent
```

The live entry's namespace link matched the nested PID 1, and its two
`NSpid` values show how the two mounts number the same process. This visibility
comes from ancestry. A sibling's processes are outside the outer mount's
view. [pid_namespaces(7)](https://man7.org/linux/man-pages/man7/pid_namespaces.7.html)

## REMEDY

**Have the writer's spawner release its record after a confirmed child exit.**
For both entry points, use a repository-controlled launcher that binds one
record nonce to the exact child it starts. Hand the nonce to the writer on a
private launch channel before admission publishes the record. The launcher
waits for that child and releases only the matching record, using the existing
inode and byte recheck at unlink. If an abnormal writer exit can leave its
compiler running, the launcher must wait for its contained work to drain
before releasing the memory reservation. [src/lib/test-slot.ts:3191–3208](../../src/lib/test-slot.ts#L3191-L3208) · [src/lib/test-slot.ts:3219–3229](../../src/lib/test-slot.ts#L3219-L3229)

Use that child-exit evidence in place of the container-root absence branch in
both static-record readers. The current branch verifies the projection
publisher and checks for the record's namespace in the resulting listing. Its
host and boot checks establish no parent-child relationship between the
publisher and the writer. The proposed launcher makes a statement about its
own child only. For W1-T15112, only an initial-namespace waiter may judge an
arbitrary other namespace ended by scanning for absence. [src/lib/test-slot.ts:849–855](../../src/lib/test-slot.ts#L849-L855) · [src/lib/test-slot.ts:3080–3085](../../src/lib/test-slot.ts#L3080-L3085) · [src/lib/test-slot.ts:3149–3168](../../src/lib/test-slot.ts#L3149-L3168) · [src/lib/test-slot.ts:3291–3305](../../src/lib/test-slot.ts#L3291-L3305)

If the launcher dies first, the writer can still release its own record when
it finishes normally. If it later dies without releasing, the parent never
confirms the exit. The record can remain charged until a waiter with authoritative
evidence reclaims it, such as a complete initial-namespace scan proving the
recorded writer start is absent. [src/lib/test-slot.ts:999–1025](../../src/lib/test-slot.ts#L999-L1025) · [src/lib/test-slot.ts:3203–3208](../../src/lib/test-slot.ts#L3203-L3208) · [src/lib/test-slot.ts:3294–3297](../../src/lib/test-slot.ts#L3294-L3297)
