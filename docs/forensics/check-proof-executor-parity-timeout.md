# Check-proof executor parity timeout

Focused December 20 reruns isolate the 60000 ms baseline timeout; the 180000 ms controls complete.

Historical measurements below: `0c6054132a0879b6696b38eec78e78da08c49933`, Node v24.23.0, Linux.

## REPRODUCTION-LOG

The target file and its two name-filtered candidates exist at the measured head.
The findings file was absent before this investigation. The supplied task contract
is the acceptance source; its separate host-side record is not mounted here.
At measurement start, the branch reference and locally stored `origin/main`
reference both resolved to the SHA above. This does not establish remote
freshness or claim that the shared remote-tracking reference cannot advance.

Runs execute one outer test runner at a time, with the repository's `tsx` and
temporary-fixture setup imports. Times are wall-clock milliseconds measured with
Python's monotonic clock, through runner exit, including module loading and cleanup.
An individual assertion or child duration is a different measurement.

The launcher measured the exact argv listed below as follows. CPU load was
started before this interval and stopped after it; fixture cleanup performed by
the runner is inside the interval. The launcher did not impose an outer deadline.

```python
started = time.monotonic_ns()
with open(log_path, "w") as out:
    result = subprocess.run(argv, env=env, stdout=out, stderr=subprocess.STDOUT)
elapsed_ms = (time.monotonic_ns() - started) // 1_000_000
exit_status = result.returncode
```

| Evidence | Run | Exit | Elapsed ms | Final TAP | Timed-out assertion |
| --- | --- | ---: | ---: | --- | --- |
| S1 | standalone, original suite | 0 | 167897 | tests 10, pass 10, fail 0 | none |
| S2 | standalone, observed spawns | 0 | 116327 | tests 10, pass 10, fail 0 | none |
| S3 | standalone, context explicitly unset | 0 | 131444 | outer tests 1, pass 1, fail 0; inner tests 10, pass 10, fail 0 | none |
| L1 | loaded, two CPU processes | 0 | 239064 | tests 10, pass 10, fail 0 | none |
| L2 | loaded, three CPU processes | 1 | 338626 | tests 10, pass 9, fail 1 | ACCEPTANCE #1 baseline |
| L3 | loaded, three CPU processes, context explicitly unset | 1 | 298979 | outer tests 1, pass 0, fail 1; inner tests 10, pass 9, fail 1 | ACCEPTANCE #1 baseline |

S1's baseline assertion took 56852.954266 ms. S2's four nested proof spawns
completed in 31385, 31112, 27181 and 19723 ms, with exit 0, no signal, and
complete TAP summaries (`# tests 2`, `# fail 0`) on every spawn.
S3's child spawns took 35776, 25676, 29596 and 31386 ms, also all exit 0 with
complete two-wrapper TAP summaries. No test title matches the fixture name, so
these successful proof executions correctly produce `no-match`.
L1's child spawns took 54763, 50454, 61932 and 64772 ms. All four returned exit 0
with complete TAP summaries. The last two are positive controls showing that
healthy executions of this exact fixture can exceed the baseline's 60000 ms bound.

E1: L2 baseline proof spawn: timeout=60000, elapsed_ms=60293, code=ETIMEDOUT, status=null, signal=SIGKILL, final_summary=absent, parent_NODE_TEST_CONTEXT=absent, child_NODE_TEST_CONTEXT=absent.

E2: L2 next proof spawn, same fixture: timeout=180000, elapsed_ms=94470, status=0, signal=null, TAP="# tests 2; # fail 0; # duration_ms 93971.530772", CLI_no_match_assertion=pass.

E1 belongs to `ACCEPTANCE #1 baseline` at test line 157. This is a killed
subprocess, not merely an error message containing the words "proof timeout".
The next two policy-bound spawns in L2 took 97087 and 77021 ms, also exit 0 with
complete two-wrapper TAP summaries. All nine other outer assertions passed.
No candidate-file test body is expected to match this fixture; the timed-out
outer assertion is identified by its unique 60000 ms spawn option and final TAP
failure header. The inner candidate active at the instant of the kill was not
recorded, and is not inferred from nearby interleaved output.

E3: L3 baseline proof spawn with NODE_TEST_CONTEXT explicitly unset: timeout=60000, elapsed_ms=60123, code=ETIMEDOUT, status=null, signal=SIGKILL, final_summary=absent; subsequent timeout=180000 spawns completed in 83970, 84713 and 63755 ms with status=0 and complete TAP summaries.

L2 and L3 each recorded identical argv across all four proof spawns (the inline
judge URL is elided in the observer). The changed outer timeout option is 60000
versus 180000, rather than a different candidate set or test-name filter. The
two candidates are `test/fix-branch-checkout-serialization.test.ts` and
`test/fix-rung-no-task.test.ts`; they import `src/run-task.ts` and register their
tests before the runner can apply the name filter. The name is produced by the
existing test's split constant at line 37; all four assertions execute that same
fixture. No synthetic proof implementation or replacement child was injected.

Exact runner commands (all at the SHA above and from this checkout's root):

```sh
# S1
node --test --test-reporter=tap --import tsx --import ./test/setup/tmp-hygiene.ts test/check-proof-executor-parity.test.ts
# S2
node --test --test-reporter=tap --import /tmp/w1-t16194-yn9wtxtt/observe.mjs --import tsx --import ./test/setup/tmp-hygiene.ts test/check-proof-executor-parity.test.ts
# S3
node --test --test-reporter=tap --import /tmp/w1-t16194-yn9wtxtt/unset.mjs --import tsx --import ./test/setup/tmp-hygiene.ts test/check-proof-executor-parity.test.ts
# L1
taskset -c 7 node --test --test-reporter=tap --import /tmp/w1-t16194-yn9wtxtt/observe.mjs --import tsx --import ./test/setup/tmp-hygiene.ts test/check-proof-executor-parity.test.ts
# L2 (same runner argv, three load processes rather than two)
taskset -c 7 node --test --test-reporter=tap --import /tmp/w1-t16194-yn9wtxtt/observe.mjs --import tsx --import ./test/setup/tmp-hygiene.ts test/check-proof-executor-parity.test.ts
# L3 (three load processes and context unset in the worker)
taskset -c 7 node --test --test-reporter=tap --import /tmp/w1-t16194-yn9wtxtt/unset.mjs --import tsx --import ./test/setup/tmp-hygiene.ts test/check-proof-executor-parity.test.ts
```

The measurement launcher set `TMPDIR=/tmp/w1-t16194-yn9wtxtt/tmp` and inherited
the remaining environment. Its incoming `NODE_TEST_CONTEXT` was absent for all
six runs. The test runner itself sets `child-v8` on its worker, so merely
unsetting the launcher's environment would not test the worker-level hypothesis.
S3 additionally used the preload below to delete the key inside that worker.

L1 ran alongside two processes, each launched with the exact argv below, then
terminated and waited for after the outer runner exited. The runner and load
processes inherited CPU 7 affinity; this confines the added contention to one CPU
of the available eight. The cgroup CPU quota was `max 100000`; the effective CPU
set and process affinity allowed CPUs 0-7. These are controlled synthetic load
runs, not a replay of an original CI machine or its process population.

```sh
taskset -c 7 nice -n 10 node -e 'while(true){}'
```

L2 increased this to three instances after L1 did not time out. All three were
still alive when the runner exited; `wait4` measured 53317, 53319 and 53325 ms of
CPU time respectively. They were terminated and reaped after measurement.
L3 repeated that three-process profile with the context-unset preload. All three
load processes remained alive through runner exit and consumed 54600, 54611 and
54621 ms of CPU respectively; they too were terminated and reaped.

One invalid launcher attempt is retained as X1: elapsed 4 ms, exit 9, no tests
or TAP summary. Its exact command was the following; Node reported
`--import requires an argument`. The argument ordering was corrected before S2.
X1 is not a completed suite run and is excluded from timeout-rate denominators.

```sh
node --test --test-reporter=tap --import --import /tmp/w1-t16194-yn9wtxtt/observe.mjs tsx --import ./test/setup/tmp-hygiene.ts test/check-proof-executor-parity.test.ts
```

The diagnostic preload below wraps the real `execFileSync` and rethrows the same
error object. It records duration, timeout option, exit/signal/error and summary
lines without replacing the executor or its child environment. The inline judge's
large data URL is shortened only in the diagnostic argv. S1 has no preload.
Node escapes `#` as `\#` in diagnostic TAP comments; these were unescaped when
reading the recorded JSON.

`/tmp/w1-t16194-yn9wtxtt/observe.mjs`:

```js
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const real=cp.execFileSync;
console.error('OBS-CONTEXT '+JSON.stringify({pid:process.pid,context:process.env.NODE_TEST_CONTEXT??null}));
cp.execFileSync=function(file,args,opts){
 if(!args?.includes('--test')) return real.apply(this,arguments);
 const start=performance.now();
 const info={file,args:args.map(a=>a.startsWith('--test-reporter=data:')?'--test-reporter=<inline judge>':a),timeout:opts?.timeout,parentContext:process.env.NODE_TEST_CONTEXT??null,childContext:opts?.env?.NODE_TEST_CONTEXT??null};
 console.error('OBS-START '+JSON.stringify(info));
 try {const out=real.apply(this,arguments);console.error('OBS-END '+JSON.stringify({...info,elapsed_ms:Math.round(performance.now()-start),status:0,signal:null,summary:String(out).split('\n').filter(l=>/^# (tests|fail|duration_ms)/.test(l))}));return out;}
 catch(e){console.error('OBS-END '+JSON.stringify({...info,elapsed_ms:Math.round(performance.now()-start),status:e.status??null,signal:e.signal??null,code:e.code??null,summary:String(e.stdout??'').split('\n').filter(l=>/^# (tests|fail|duration_ms)/.test(l)),tail:String(e.stderr??'').slice(-600)}));throw e;}
};
syncBuiltinESMExports();
```

`/tmp/w1-t16194-yn9wtxtt/unset.mjs`:

```js
import './observe.mjs';
delete process.env.NODE_TEST_CONTEXT;
console.error('OBS-UNSET '+JSON.stringify({context:process.env.NODE_TEST_CONTEXT??null}));
```

## TIMED-OUT-RATE

Two of six completed suite invocations contained a timed-out proof spawn:
**2/6 overall (33.3%), 0/3 standalone, 2/3 loaded**. The two-process load profile
was 0/1; the heavier three-process profile was 2/2, including 1/1 with the context
explicitly unset. X1 never launched tests and is excluded, rather than counted
as a successful non-timeout run. These are observed rates under the recorded
profiles, not an estimate of CI's incidence or a claim of deterministic failure
under arbitrary load.

There are 20 directly observed proof spawns across S2, S3, L1, L2 and L3:
two actual timeouts and eighteen exit-0 completions with final TAP summaries.
Both timeouts are the baseline assertion; all fifteen observed policy-bound
CLI spawns finish. S1 is uninstrumented and is included only in suite-level
counts. The completed child summaries, successful no-match assertions, the
control suite S1, and the measured load-process CPU usage establish that these
counts saw real executions and active load.

## proofTimeoutMs-COMPARISON

At this head, `test/check-proof-executor-parity.test.ts:157` passes the literal
`60_000` to `execWhitelistedProof`. `plan/policy.yaml:49-54` declares operating
value 180000, floor 60000 and maximum 300000. The preceding W1-T2742 comment
documents the increase from 60000 to 180000; the floor is not the operating value.
`src/lib/review.ts:2363-2364` reads that policy for the default executor timeout.
The CLI uses `checkProofTimeoutMs` (`src/lib/check-proof.ts:31-34,618-627`),
which reads the same field, falling back to 60000 only if policy loading fails.
S2 observed the actual subprocess timeout options: 60000 for the baseline and
180000 for each of the three CLI name-filtered calls. No fallback warning appeared.

The manifest premise has drifted: `scripts/test-tier-manifest.json:1728` records
**85000**, not 80000, for this suite. This is a per-file duration estimate.
`tierForDuration` and `tierFiles` (`scripts/test-tier-manifest.mjs:407-409,458-467`)
classify it as slow against `thresholdMs: 5000`; `weightedDurationMs` at lines
429-432 uses it as a shard allocation weight. It is not an 85000 ms kill switch.
The slow-tier runner separately supplies a 180000 ms per-test hang bound
(`slowTierHangBoundArgs`, lines 141-145). These direct reproduction commands do
not invoke that tier runner. S2's nested runner actually received
`--test-timeout=480000`; its enclosing synchronous spawn still received the
60000 or 180000 option above. These are distinct deadlines.
Each timed-out spawn, E1 in L2 and E3 in L3, hit the literal 60000 ms outer
deadline, not the 180000 ms live policy or the nested 480000 ms per-test bound.
The longest observed policy-bound child, 97087 ms in L2, completed normally.

The actual hard timeout is passed to `execFileSync` by
`spawnPreparedProofSync` (`src/lib/review.ts:3033-3048`), with
`killSignal: "SIGKILL"`. Its `ETIMEDOUT` is rethrown at line 4408 before the
nonzero-exit parser can reinterpret it. Separately, `nameFilteredOutcome`
(lines 4773-4796) can throw `NameFilteredProofIncompleteRunError` when a TAP
summary is missing, even without a kernel timeout. E1 records the former path's
actual error code and signal, rather than attributing a timeout from message text.

## NODE_TEST_CONTEXT-VERDICT

**Refuted as the cause of the measured timeout.** The explicitly unset loaded
run L3 still times out at 60000 ms (E3), while its three policy-bound children
complete. Both S3 and L3 log `OBS-UNSET {"context":null}` inside the test worker;
the observer confirms an absent key in the environments supplied to every proof
child. S3 supplies the standalone unset control; L3 repeats the failing load
profile with the variable unset.

S2's observer saw the outer test worker start with `NODE_TEST_CONTEXT=child-v8`.
Every observed proof child received an environment without that key; the suite
also deleted it in the calling process for each proof execution.
The current production path is `defaultProofSpawner` -> `prepareProofChild` ->
`proofChildEnv` -> `buildProofEnv` (`src/lib/review.ts:3018-3031,2918-2936,2854-2861,2409-2424`).
The allowlist at lines 2389-2398 excludes this key and excludes the rest of the
parent environment by default. The test's historical comment at lines 109-118
describes an older inheritance path, not this head's child environment.

S3 explicitly unset the variable in the launcher and the worker. The measured
run finished in 131444 ms, exit 0; all four proof children retained complete TAP
summaries. Clearing the worker's variable also changed its own default reporter:
its ten passing assertions appear as commented spec output, inside one passing
outer file wrapper. This is why S3's outer TAP reports `# tests 1`, while its
inner spec summary reports ten tests. It does not indicate a missing proof-child
summary: those children explicitly receive `--test-reporter=tap` and all report
`# tests 2` and `# fail 0`.

## ROOT-CAUSE-CLASS

`literal-bound-below-policy` — evidence lines E1, E2 and E3. The baseline is killed
at its literal 60000 ms bound, while the same fixture completes above 60000 ms
under the actual 180000 ms policy in the same loaded run. CPU contention exposes
the mismatch; the live policy still accommodates the measured healthy workload.
This attributes the failure reproduced here. No original CI failure log was
supplied, so this is not a claim to have replayed that historical environment.

## FOCUSED-RERUN-DISPOSITION: baseline deadline reproduced under bounded contention

December 20, 2026, measured source HEAD
`82da797eabf72478048515c116a5af49ae127443`, Node v24.24.0, Linux.
Cached `origin/main` was `2596db40ff3bc0c7bbed1dbf5055bcbefbc59b86`:
this checkout was one commit behind. A read-only diff confirmed no differences
in the parity suite, review executor, check-proof command or timeout policy.
Before editing, the focused-disposition marker was absent from that cached
main's report; `ROOT-CAUSE-CLASS` was present as a positive search control.
The supplied title and acceptance criterion are this task's contract; the
separate host-side record is not mounted in this checkout. That criterion cites
no source line. Historical source locations above belong to their measured
revision; current locations were checked independently below.

### Commands and observation method

The three test files were verified to exist before running. A fixed-string
`git grep -lF` of the runtime-assembled fixture name still returned exactly
`test/fix-rung-no-task.test.ts` and
`test/fix-branch-checkout-serialization.test.ts`. Neither contains a matching
test title. Only the two existing `ACCEPTANCE #1` assertions were selected;
these are focused runs, not full ten-assertion parity-suite runs.
One outer runner executed at a time; F2 started only after F1 exited.

```sh
# F1, started 2026-12-20T17:37:33Z, no added CPU workers
TMPDIR=/tmp/w1-t17544-focused/tmp node --test --test-reporter=tap --import /tmp/w1-t17544-focused/observe.mjs --import tsx --import ./test/setup/tmp-hygiene.ts --test-name-pattern 'ACCEPTANCE #1' test/check-proof-executor-parity.test.ts
# F2, started 2026-12-20T17:40:25Z, three added CPU workers
TMPDIR=/tmp/w1-t17544-focused/tmp taskset -c 7 node --test --test-reporter=tap --import /tmp/w1-t17544-focused/observe.mjs --import tsx --import ./test/setup/tmp-hygiene.ts --test-name-pattern 'ACCEPTANCE #1' test/check-proof-executor-parity.test.ts
# Each of F2's three load workers, started before its measurement interval
taskset -c 7 nice -n 10 node -e 'while(true){}'
```

The launcher used Python `subprocess.run`, redirected stdout and stderr to a
per-run TAP file, and measured `time.monotonic_ns()` through runner exit, as in
the historical launcher above. There was no outer launcher deadline. F1 inherited
CPU affinity 0-7; F2 and its descendants inherited CPU 7 affinity. Effective
cpuset was 0-7 and cgroup `cpu.max` was `max 100000`. F2 added exactly three CPU
workers, each at niceness 10. All were alive when the runner exited; their
`wait4` user-plus-system CPU measurements were 23953, 23955 and 23955 ms.
The launcher terminated and reaped all three after measurement. Shared host
activity was neither controlled nor measured; F1 means no *added* load, not idle.

The diagnostic preload delegated to the real `execFileSync`, preserved its
arguments and environment, and rethrew the original error. Its complete source
is retained here so the temporary file is not needed to repeat the observation:

```js
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const real = cp.execFileSync;
cp.execFileSync = function(file, args, opts) {
  if (!args?.includes('--test')) return real.apply(this, arguments);
  const started = performance.now();
  const info = {file, args: args.map(a => a.startsWith('--test-reporter=data:') ? '--test-reporter=<inline judge>' : a), timeout:opts?.timeout, parentContext:process.env.NODE_TEST_CONTEXT??null, childContext:opts?.env?.NODE_TEST_CONTEXT??null};
  console.error('OBS-START '+JSON.stringify(info));
  function end(out, extra) { console.error('OBS-END '+JSON.stringify({...info, elapsed_ms:Math.round(performance.now()-started), ...extra, summary:String(out??'').split('\n').filter(l=>/^# (tests|pass|fail|duration_ms)/.test(l))})); }
  try { const out=real.apply(this,arguments); end(out,{status:0,signal:null}); return out; }
  catch(e) { end(e.stdout,{status:e.status??null,signal:e.signal??null,code:e.code??null}); throw e; }
};
syncBuiltinESMExports();
```

The observed child executable was `/usr/bin/ionice`, with prefix
`-c 2 -n 7 /usr/bin/nice -n 10 node --test --test-concurrency=1`.
Both assertions used identical child argv, including `--test-reporter=tap`,
`--test-force-exit`, `--test-timeout=480000`, the inline judge reporter,
the `tsx` and temp-hygiene imports, the same name filter, and the two candidates
listed above. Only the enclosing spawn timeout differed. The observer abbreviated
the inline judge URL in its diagnostic output; it passed the real URL unchanged.
Incoming launcher `NODE_TEST_CONTEXT` was absent, and every observed proof call
recorded both parent and supplied child context as null. No policy-fallback
warning appeared.

### Measured results and positive controls

| Run | Runner exit | Wall ms through exit | Final outer TAP | Timed-out assertion |
| --- | ---: | ---: | --- | --- |
| F1, no added load | 1 | 171762 | tests 2, pass 1, fail 1 | ACCEPTANCE #1 baseline |
| F2, three CPU workers | 1 | 237190 | tests 2, pass 1, fail 1 | ACCEPTANCE #1 baseline |

| Proof child | Configured spawn timeout ms | Actual elapsed ms | Exit status | Signal / error | Final child TAP |
| --- | ---: | ---: | --- | --- | --- |
| F1 baseline | 60000 | 60090 | null | SIGKILL / ETIMEDOUT | absent |
| F1 CLI control | 180000 | 89668 | 0 | none | tests 2, pass 2, fail 0 |
| F2 baseline | 60000 | 60202 | null | SIGKILL / ETIMEDOUT | absent |
| F2 CLI control | 180000 | 165489 | 0 | none | tests 2, pass 2, fail 0 |

Outer TAP durations were 171605.021271 ms (F1) and 236943.331221 ms (F2).
Successful child TAP durations were 89517.237247 ms and 165188.279305 ms.
TAP durations and observer spawn durations measure different intervals.
Both outer runners reached exit with complete summaries. The baseline failure
header and stack explicitly identify `test/check-proof-executor-parity.test.ts:157`
calling `execWhitelistedProof`, then `spawnPreparedProofSync` at
`src/lib/review.ts:3059`, with `spawnSync /usr/bin/ionice ETIMEDOUT`.
This identifies the timed-out invocation independently of nearby output.
Which candidate was active when killed was not recorded.

Both CLI assertions passed their actual exit-0, pinned-candidate and `no-match`
checks. Their two-test child summaries are file-wrapper results: zero named
fixture tests are expected. These controls show the real fixture can complete
above 60000 ms and correctly return `no-match` under the operating policy.
Active load is separately established by worker liveness and measured CPU use.
There were two timed-out focused invocations out of two, one per profile;
at child level, two timeouts out of four spawns. This small selected sample is
not an incidence estimate or evidence that every parity-suite run fails.

### Attribution and limits

At the measured HEAD, the baseline passes literal `60_000` at test line 157.
`plan/policy.yaml:49-54` specifies value 180000, minimum 60000 and maximum
300000. `defaultProofTimeoutMs` at `src/lib/review.ts:2382-2383` and
`checkProofTimeoutMs` at `src/lib/check-proof.ts:616-628` read that field.
`spawnPreparedProofSync` at `src/lib/review.ts:3058-3073` supplies the timeout
and `SIGKILL` to the real synchronous child. The observed options confirm the
runtime path: baseline 60000, CLI 180000. Both kills hit the former, neither
the live policy nor the distinct nested 480000 ms test deadline.

Disposition: the focused reproduction supports `literal-bound-below-policy`
for these measured failures. Bounded CPU contention lengthened the successful
control, but added contention is not necessary: F1 also timed out. Sequential
controls are not simultaneous counterfactuals; cache state, scheduler delays,
fixture admission and other host activity were not isolated. No cold-cache,
uninstrumented repeat or fresh environment repeat was performed here. The
observer's overhead was not separately quantified. These observations therefore
do not identify the internal source of startup delay, establish deterministic
failure at a load level, or retrospectively attribute the original December 5
failure whose raw output remains unavailable. The historical December 16
conclusion above remains scoped to its own experiment. No executor, policy or
test-bound change is made by this report.


Document validation: regenerated `docs/docs-index.json`; `docs-index:check`,
`comment-load-signal`, `source-size-ratchet` and `git diff --check` passed.
The size signal used cached main after its automatic refresh was denied.
Census membership was evaluated with the two actual working-tree paths supplied
to `censusMembershipCommand`, since its default reads only committed changes.
The selected census suite `test/the-knowledge-gardener-pins-its-own-retirement-golden.test.ts`
and text readers `test/docs-index.test.ts` and
`test/worker/a-harness-commit-that-changes-a-doc-carries-a-fresh-docs-index.test.ts`
ran in one runner with concurrency 1: exit 0, tests 40, pass 40, fail 0,
TAP duration 36580.57806 ms. Selection also reported unmodelled candidates and
three unplaced suites (`config-reader-seams`, `enforcement-data-carveout`,
`source-text-assertion-census`); these were not run. This is scoped document
validation, not a full-suite or complete census-coverage claim.

## CENSUS-ATTRIBUTION

December 27, 2026: **UNKNOWN** for run `W1-T13416-1797835149056`.
The supplied run-filtered ledger extract contains zero bytes and zero rows.
Its extraction summary reports 1 live source, 0 plain archives and 30 gzip
archives read, no unread archives, and no matching steps. The extraction window
is `[2026-12-26T12:27:30.980Z, 2026-12-27T12:27:30.980Z)`; `newestTs` is null.
This establishes absence from the supplied window, not absence of a historical
failure. With no rows, there is no positive row control or timestamp establishing
coverage of the original failure.

Missing fields: the failed child's identity (executable/argv or source call
site), its configured timeout/deadline in ms, and its termination record
(elapsed ms, error code, exit status and signal). Without the child identity,
the reported 60-second failure cannot be assigned to a particular bound.
The suite name alone does not distinguish an enclosing census runner, a proof
spawn inside it, or an instrument-surface derivation child.

Source checks at `2d3ac7f27fbdf173db260a71001aa1a5aae7a646` distinguish
the possible bounds without attributing the missing event:

- The former literal `60_000` at parity test line 157 was replaced by
  `checkProofTimeoutMs()` in ancestor commit
  `e646a9430cd45569f1744fb62d5b8c9bb2977184`. The current call is at
  `test/check-proof-executor-parity.test.ts:158`; line 157 now starts its `try`.
- `INSTRUMENT_CHILD_TIME_BOUND_MS = 60_000` is now at
  `scripts/census-precheck.mjs:349` (formerly line 345). Its use at line 435
  bounds the `instrument-surface-census.mjs` derivation child, not the parity
  suite.
- The census suite backstop is `CENSUS_SUITE_CHILD_TIME_BOUND_MS = 120_000`
  at `scripts/census-precheck.mjs:556`. `censusSuiteChildBound` at line 799
  can instead select a deadline from completed runtime history. Neither the
  current backstop nor an unavailable historical runtime identifies the bound
  used by the missing failed child.

The earlier reproduced baseline failures in this document concern other runs
and revisions; they do not supply attribution for the named census failure.

## FIVE-RUN-TIMING

Measured source HEAD: `2d3ac7f27fbdf173db260a71001aa1a5aae7a646`,
Node v24.24.0, Linux, December 27, 2026. The prerequisite timeout change is
present in this tree. At inspection, cached `origin/main` was
`e232a59d8db4e56ec8debdad3aa4cf67c9112ed1` (0 ahead, 1 behind);
the parity suite, executor, check-proof implementation and timeout policy had
no differences between those revisions. Both new headings were absent from
that cached main's document; the existing `ROOT-CAUSE-CLASS` heading provided
a positive search control. No remote freshness is claimed.

`plan/policy.yaml:49-54` sets `proofTimeoutMs.value` to **180000 ms**.
`checkProofTimeoutMs` at `src/lib/check-proof.ts:655-667` reads that value;
the baseline passes it into `execWhitelistedProof`. The suite's existing
`W1-T18616 criterion 2` test observes the timeout supplied to the real default
spawner and compares it with the loaded policy. The full suite includes this
runtime assertion on each invocation. No source, test, policy or bound was
changed for these measurements.

Exact command, repeated sequentially with no name filter or diagnostic preload:

```sh
node --test --test-reporter=tap --import tsx --import ./test/setup/tmp-hygiene.ts test/check-proof-executor-parity.test.ts
```

The launcher sets `TMPDIR` to its own private temporary directory and otherwise
inherits the environment. Python `time.monotonic_ns()` measures wall time
immediately before `subprocess.run` through its return after runner exit, with
stdout and stderr redirected to a per-run TAP log. Wall ms is the integer floor
of elapsed nanoseconds divided by 1,000,000; final TAP duration is also retained
below as a distinct interval. No outer launcher deadline or synthetic CPU load
is added. Shared host activity is uncontrolled. No other test runner is launched
by this worker during the five invocations.

| Run | Start UTC | Wall ms through exit | Exit | Timeout count | Final TAP duration ms |
| --- | --- | ---: | ---: | ---: | ---: |
| 1 | 2026-12-27T12:31:27.794240Z | 40139 | 0 | 0 | 39464.389397 |
| 2 | 2026-12-27T12:32:07.939417Z | 11095 | 0 | 0 | 11009.737622 |
| 3 | 2026-12-27T12:32:19.036155Z | 26604 | 0 | 0 | 26475.259481 |
| 4 | 2026-12-27T12:32:45.641697Z | 18072 | 0 | 0 | 17954.243874 |
| 5 | 2026-12-27T12:33:03.714741Z | 13124 | 0 | 0 | 12991.513076 |
| Total | Five completed invocations | 109034 | All 0 | 0 | — |

Each runner reached exit with the complete final TAP summary: `tests 12`,
`suites 0`, `pass 12`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0`.
Thus all 60 outer test results passed. Timeout count means failed child/test
timeouts, not occurrences of the word "timeout" in passing test titles.
No log contains `ETIMEDOUT`, `testTimeoutFailure` or a "timed out" diagnostic;
all five real-spawner policy assertions passed and no policy-fallback warning
appeared. These passing assertions and complete summaries are positive controls
that the zero counts cover actual executions. **Observed result: 0/5 suite
invocations timed out at the 180000 ms policy bound.** No executor-cause
investigation is triggered by this sample. This is not a reproduction or
attribution of the historical census event, nor an estimate under every host load.

Raw per-run TAP logs and launcher results are retained locally under the ignored
`.rmd-evidence/W1-T18617-timing/` directory; they are not committed. The table
and complete summary counts above are the durable report of these measurements.
