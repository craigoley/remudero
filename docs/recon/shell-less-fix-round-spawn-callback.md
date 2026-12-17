# Diagnose the missing spawn callback in the shell-less fix-round test

The writable Codex retry reaches the real provider adapter, then native-cache ancestor validation throws before argv construction or the fixture's child-process callback.

## Snapshot and scope

Measured on December 17, 2026, with Linux, Node `v24.24.0` (matching `.nvmrc`),
effective uid 1000, at `bf09ed3b77d6d95b09fc3bc27317cc51581c1e0b`.
The local `origin/main` was `1692af144d7a99bb7affc020619e46602a460248`, one commit ahead;
its only difference was a feedback YAML change. The source, fixture and setup cited
below were identical. This is a local reproduction, not a live CI measurement.
The requested report did not exist on either ref, so neither report-marker proof
already passed. The task record is host-side and absent from the checkout; the supplied title and
acceptance criteria define this report's scope.

## Confirmed retry path

confirmed-pre-callback-branch: `prepareWorkerNativeCache()` rejects `/` at `src/lib/worker-native-cache.ts:21–23` because its owner is uid 65534, neither root nor the worker's effective uid 1000.

The failing case is `W1-T15270 criterion 1: a writable Codex census turn is a
provider-fresh-only handoff at the provider boundary`, in
[test/fix-lane/a-shell-less-fix-round-repairs-its-precheck-refusal-in-the-same-round.test.ts](../../test/fix-lane/a-shell-less-fix-round-repairs-its-precheck-refusal-in-the-same-round.test.ts#L296).
These line numbers refer to the unchanged snapshot, before temporary diagnostics.

1. `fixRound` supplies a Codex mount and first result with provider `codex`, a session
   id and saved edits. Its `deps.spawn` records attempts before calling `retryWorker`
   on the census repair prompt (fixture lines 91–102). Thus two attempts do not prove
   two child processes started.
2. `runFixRung` accepts the counted refusal and saved edits, and dispatches a bounded
   follow-up with the first session id and `workerContinuation` context
   ([fix.ts:6285](../../src/cli/commands/fix.ts#L6285)). The retry reaches this dispatch;
   census preparation and branch-head checks did not withhold it.
3. `codexRetry` calls `spawnWorker`, explicitly providing `spawnCodexWorker` and the
   `containment.spawn` callback that assigns `seen.argv` (fixture lines 242–249).
   `workerExecutionForProvider` makes this writable continuation a fresh handoff
   ([worker.ts:2676](../../src/lib/worker.ts#L2676)). The explicit Codex mount takes
   the mount-affinity branch, which forwards the execution and bound containment
   to the adapter ([worker.ts:3432](../../src/lib/worker.ts#L3432)). The reproduction
   emits `worker.selection.assigned` with provider `codex`, model `gpt-6-luna`, and
   selection path `mount-affinity`.
4. On this POSIX writable, non-review, verified Git checkout,
   [spawnCodexWorker:4393](../../src/lib/worker-provider.ts#L4393) calls
   `prepareWorkerNativeCache()` before `spawnCodexWorkerInPrivateTemp`.
   The guard walks ancestors from filesystem root toward the cache leaf. Its first
   `lstatSync` sees `/` as a directory, mode `0755`, uid 65534; the foreign-owner
   clause throws. The filesystem/kernel metadata is the runtime producer of this
   input. The failure is not an injected spawn failure or fabricated ledger row.
5. The throw precedes executable resolution, `codexExecArgs` and the containment
   callback ([worker-provider.ts:7727](../../src/lib/worker-provider.ts#L7727),
   [7777](../../src/lib/worker-provider.ts#L7777)). The retry catch logs the error
   through `deps.say` and returns `kind: "not-spawned"`
   ([fix.ts:6298](../../src/cli/commands/fix.ts#L6298)). The fixture discards `say`
   at line 130. `seen.argv`, `seen.prompt` and `seen.result` stay unset; the later
   assertion at line 302 exposes only the missing argv.

The native-cache home is supplied by `homedir()`, not `config.root`, `codexHome`
or the router's redirected child HOME. The test preload sets the parent process
HOME to its own temporary directory
([tmp-hygiene.ts:239](../../test/setup/tmp-hygiene.ts#L239)). Consequently the tested
cache is under that temporary HOME. Changing the worker state root alone does not
avoid checking `/`. The independent non-test process below used `/home/node` and
failed on the same first ancestor.

## Focused reproduction and discriminator

reproduction-and-discriminator: the unmodified isolated case fails with argv unset; exposing `deps.say` names the native-cache error; simulating trusted ancestor ownership reaches the callback and passes the existing assertions; restoring the fixture returns the failure.

The file was verified with `ls -l` before running. All test runs were serial and
waited for runner exit. The focused command was:

```bash
env GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null \
  node --test --test-reporter=tap --import tsx \
  --import ./test/setup/tmp-hygiene.ts \
  --test-name-pattern='a writable Codex census turn' \
  test/fix-lane/a-shell-less-fix-round-repairs-its-precheck-refusal-in-the-same-round.test.ts
```

| Probe | Result |
| --- | --- |
| Unmodified fixture | Exit 1; tests 1, pass 0, fail 1; `the Codex adapter built a real argv`, actual `undefined`. |
| Temporarily expose `deps.say` | Exit 1; tests 1, pass 0, fail 1; diagnostic below precedes the same assertion. |
| Trusted ancestor metadata control | Exit 0; tests 1, pass 1, fail 0; all original assertions execute. |
| Metadata control plus per-path stat logging | Exit 0; tests 1, pass 1, fail 0; confirms temporary HOME cache creation after the root check. |
| Fixture restored byte-for-byte | Exit 1; tests 1, pass 0, fail 1; original argv assertion returns. |

For the diagnostic run, replace only `say: () => {},` in the fixture with
`say: (line) => { console.error("SPAWN_DIAGNOSTIC:", line); },`. It prints:

```text
SPAWN_DIAGNOSTIC: fix rung: census retry could not spawn: Error: Native cache has an untrusted directory: /
```

For the passing control, retain that diagnostic and temporarily add these imports:

```ts
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
```

At the beginning of the selected test, before `fixRound`, add:

```ts
const originalLstat = fs.lstatSync;
t.mock.method(fs, "lstatSync", (path, ...options) => {
  const info = originalLstat(path, ...options);
  if (info && (String(path) === "/" || String(path) === "/home")) {
    console.error("TRUSTED_ANCESTOR_CONTROL:", String(path), info.uid, "=> 0");
    return Object.assign(Object.create(Object.getPrototypeOf(info)), info, { uid: 0 });
  }
  return info;
});
syncBuiltinESMExports();
```

Only `/` triggered this substitution in the test: it printed
`TRUSTED_ANCESTOR_CONTROL: / 65534 => 0`. The extra `/home` condition was unused
because the preload's temporary HOME is under `/tmp`. Additional stat logging
showed the other ancestors owned by uid 1000 and the private cache directories
created there. No actual filesystem ownership or permissions were changed.
The original callback, argv construction, handoff and write assertions were kept.
The passing test checks `exec`, absence of `resume` and the old session id, cwd,
the single native-cache `--add-dir`, the writer permission profile, handoff prompt,
second edits, one push and `census_retry: cleared` (fixture lines 303–317).
This is a metadata simulation, not proof of containment against a live Codex child.

An independent process without the test preload confirms the same guard:

```bash
node --import tsx --input-type=module - <<'JS'
import { lstatSync } from 'node:fs';
import { prepareWorkerNativeCache } from './src/lib/worker-native-cache.ts';
for (const path of ['/', '/home', '/home/node']) {
  const info = lstatSync(path);
  console.log(path, info.uid, (info.mode & 0o7777).toString(8), process.geteuid());
}
try { prepareWorkerNativeCache(); } catch (error) { console.log(error.stack); }
JS
```

Observed `(owner, mode, euid)`: `/` and `/home` were `(65534, 755, 1000)`;
`/home/node` was `(1000, 755, 1000)`. The stack points to
`worker-native-cache.ts:23` with the same error. This settles the local first
pre-callback branch; the earlier December 15 report did not retain that error, so
its precise host ownership cannot be inferred from this run.

## Bounded next step

For the provider-boundary fixture, make native-cache filesystem preparation an
explicitly controlled prerequisite: a test-scoped metadata stand-in as demonstrated
above is sufficient to exercise the intended assertions on this host. Keep the
foreign-owner refusal covered separately in the native-cache guard suite. Capture
`deps.say` in the fixture and include its messages when argv is absent, so a future
preparation failure names its cause. The control is load-bearing: removing it
restores the failure. A disposable HOME alone is insufficient because every path
still traverses `/`.

If a production fix is considered, first establish whether uid 65534 ownership of
these ancestors is an intended deployment mount property and what trust policy
should apply. This report does not justify admitting arbitrary foreign-owned
ancestors. Production code and the fixture are unchanged in the saved diff.

## Report validation

Both acceptance markers resolve with the executor's basic-regex invocation:

```bash
grep -arn -- 'confirmed-pre-callback-branch:' docs/recon/shell-less-fix-round-spawn-callback.md
grep -arn -- 'reproduction-and-discriminator:' docs/recon/shell-less-fix-round-spawn-callback.md
```

The docs index was regenerated and `npm run --silent docs-index:check` passed.
`comment-load-signal` completed successfully and `source-size-ratchet` printed OK
with zero changed source files. Its automatic ref refresh was blocked by read-only
Git metadata, so it used the local `origin/main` named above.

Census membership was called through `censusMembershipCommand` with the two saved
paths supplied as `changedPaths`, because the harness owns committing them and the
CLI's default committed-range diff cannot see this new untracked report. It selected
`test/the-knowledge-gardener-pins-its-own-retirement-golden.test.ts` and also named
`test/docs-index.test.ts` and
`test/worker/a-harness-commit-that-changes-a-doc-carries-a-fresh-docs-index.test.ts`
as text readers. All three verified paths ran in one serial Node test invocation:
40 tests, 40 passes, zero failures, exit 0. Membership also printed unmodelled and
candidate suites without establishing that they join these docs paths; this is
validation of the selected suites, not a full CI-parity run.

All temporary fixture diagnostics and metadata controls were removed; the fixture
was checked byte-for-byte against its original content. Its expected failing
reproduction is separate from the 40 passing report-related checks.
