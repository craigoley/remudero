# Shifted heartbeat control and publish failure

The heartbeat interval passed at every measured shift. The historical failure occurred at the shell exit assertion in the separate publish subtest.

## Focused rerun on 2026-12-20

FOCUSED-RERUN-DISPOSITION: At `229201b1db0f364b4fae12a4b2908de794fb1dee`, both named subtests passed at 0, +0.001, +2 and +8 days in the unmodified fixture.

The checkout and its local `origin/main` were at that SHA (0 commits ahead and 0 behind).
The historical revisions `22128687a34d0a33da4eb40d878bfd50e75f8980` and
`ad9f5904d575bb6f0240114dd3beffa5685a7c7f` have identical heartbeat suite, Bash script,
clock and isolation preloads, gardener control and adapter. At the rerun revision the
shell's publish pipelines and the suite itself are still identical to those two revisions.

Node v24.24.0, tsx 4.23.15 and Bash 5.2.15 ran on Debian 12 with Linux 7.0.0-1017-azure.
Each invocation ran sequentially with a fresh private `TMPDIR` and with
`GIT_CONFIG_GLOBAL` and `GIT_CONFIG_SYSTEM` set to `/dev/null`. With `private_tmp` set to
that fresh directory and `shift` set in turn to `0`, `0.001`, `2` and `8`:

```sh
interval="^the beat publishes high-event and file-refault deltas over the beat, and the tuner's last word$"
publish='^a published beat keeps the raw counters so the next beat can take a delta$'
TMPDIR="$private_tmp" FK_SHIFT_DAYS="$shift" GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null \
  node --test --test-reporter=tap --import tsx --import ./test/setup/tmp-hygiene.ts \
  --import ./scripts/clock-shift.mjs --test-name-pattern "$interval|$publish" \
  test/the-beat-publishes-each-daemons-memory-high.test.ts
```

| Shift (days) | Exit | TAP tests / pass / fail | Interval | Publish |
| --- | --- | --- | --- | --- |
| 0 | 0 | 2 / 2 / 0 | Pass | Pass |
| +0.001 | 0 | 2 / 2 / 0 | Pass | Pass |
| +2 | 0 | 2 / 2 / 0 | Pass | Pass |
| +8 | 0 | 2 / 2 / 0 | Pass | Pass |

All four runs reported zero cancelled, skipped and todo tests. The interval test passed
``assert.ok(dt >= 300 && dt <= 305, `interval ${beat.mem_interval_s}`)`` (suite line 153).
The publish test passed the Bash exit assertion (suite line 125) and reached its snapshot
assertions (lines 182–186), including the retained raw counters and the unchanged dry-run
sample. The historical `1 !== 0` at line 125 would stop that subtest before those assertions.

The existing gardener test “the heartbeat fixture keeps its interval assertions under the
census control and future shift” also passed on this revision (exit 0, `# tests 1`,
`# pass 1`, `# fail 0`). Its real adapter ran the full heartbeat file at +0.001 and +8 days
and required a nonzero test count with every reported test passing at each shift.

### Clock control

CLOCK-BOUNDARY: The preload shifted Node's current-time and numeric filesystem-stat reads. The Bash fixture used epoch 1800000000 and previous sample 1799999700, giving 300 seconds.

A separate Node process per shift used the same three preloads and a fresh private `TMPDIR`.
It bracketed `Date.now()` and `+new Date()` with `/bin/date +%s%3N` readings and asserted that
both Node readings, minus the requested offset, fell inside the real-time bracket. On a
new file, it also asserted that numeric `statSync().mtimeMs` minus the bigint stat's
`mtimeNs / 1e6` equalled the offset to within 0.01 ms.

| Shift (days) | `Date.now()` minus first shell reading (ms) | Shell bracket width (ms) | Numeric minus bigint mtime (ms) |
| --- | --- | --- | --- |
| 0 | 2 | 25 | 0 |
| +0.001 | 86401 | 6 | 86400 |
| +2 | 172800001 | 5 | 172800000 |
| +8 | 691200025 | 48 | 691200000 |

The clock preload takes its offset from `FK_SHIFT_DAYS` (`scripts/clock-shift.mjs:25–26`).
Explicit `new Date(1800000000 * 1000)` yielded `2027-01-15T08:00:00.000Z` at every shift.
That explicit value supplies the fixture's ISO stamp, and the same fixed epoch supplies
the prior sample via `fixtureNow - 300` (suite lines 25–26 and 73–79). The fixture launches
Bash with its stub directory first on `PATH` (lines 104–111). The stub returns the fixed
epoch for `+%s` and `-u +%s`, and the fixed ISO stamp for `-u +%Y-%m-%dT%H:%M:%SZ`.
Other forms delegate to `/bin/date`, including parsing and formatting explicitly supplied
timestamps (lines 87–91). In the copied shell, `NOW_EPOCH` comes from the stub, while
`MEM_PREV_EPOCH` is read from the fixture's snapshot. The shell subtracts those two
values at `scripts/fleet-heartbeat.sh:1236–1242`. The inherited `FK_SHIFT_DAYS`
changes the Node preload's inputs. The Bash operands come from the stub and snapshot.

### Publish pipeline diagnosis

For a second pass, a temporary Node preload instrumented the shell text as the test copied
it into the fixture. It logged the interval operands after the subtraction and captured
`stages=("${PIPESTATUS[@]}")` immediately after each publish pipeline, inside the command
substitution. It then returned failure if either stage failed, preserving the
`pipefail` decision. At all four shifts both named subtests passed again (exit 0,
`# tests 2`, `# pass 2`, `# fail 0`). Each trace recorded
`now=1800000000 prev=1799999700 dt=300 iso=2027-01-15T08:00:00Z` and stage pairs
`blob=0,0` and `tree=0,0`.

The publish pipelines at `scripts/fleet-heartbeat.sh:2375–2380` send the payload and the
tree entry from Bash `printf` to `git hash-object -w --stdin` and `git mktree`, respectively.
The fixture's `git` stub (suite line 84) prints `fixture-sha` and exits without consuming
stdin. A writer can finish while the pipe still has a reader. If the stub closes the read
end first, the writer receives SIGPIPE and `pipefail` makes the assignment fail.

To force that ordering, the diagnostic selected only the publish subtest at shift 0
and added `sleep 0.2` before the selected pipeline's `printf`. Each paired run kept
the same delay and had the fixture stub drain stdin with `cat >/dev/null` for
`hash-object` and `mktree` before printing its usual SHA. All runs used separate
private temporary roots. Stage pairs list writer status first and stub status second.

| Delayed writer | Stub drains stdin | Blob stages | Tree stages | Exit | TAP tests / pass / fail |
| --- | --- | --- | --- | --- | --- |
| Blob | No | 141, 0 | unreached | 1 | 1 / 0 / 1 |
| Blob | Yes | 0, 0 | 0, 0 | 0 | 1 / 1 / 0 |
| Tree | No | 0, 0 | 141, 0 | 1 | 1 / 0 / 1 |
| Tree | Yes | 0, 0 | 0, 0 | 0 | 1 / 1 / 0 |

Both failing runs reached `assert.equal(result.status, 0, ...)` at suite line 125 and
reported `1 !== 0`. The delayed blob writer produced “could not write the payload blob,”
matching the historical +8-day run. The delayed tree writer produced “could not build the
payload tree,” matching the historical +2-day run. Status 141 is Bash's 128 + SIGPIPE
(signal 13). The temporary instrumentation and stub controls were discarded after the runs.

The fixture's pipe timing can account for the earlier passing study, the two different publish
errors, and the consistently passing interval. The diagnostic reproduced both failure
signatures with zero clock shift and cleared them by keeping the reader open. The historical
transcripts lack individual pipeline statuses, so their precise stage exits remain unmeasured.

## Original passing study

The heartbeat suite passed at every requested shift on the December 16 revision.

### Revision and premise checks

Measured on 2026-12-16 at `22128687a34d0a33da4eb40d878bfd50e75f8980`, with Node
`v24.24.0`, Debian 12 and Linux `7.0.0-1017-azure`. The checkout HEAD and locally stored
`origin/main` ref both named that SHA before investigation; this does not establish live remote
freshness. This document was absent, so its four acceptance greps did not already pass locally.
The host-side task record is unavailable in the checkout; the supplied contract was used, and
its source references were checked against the files here before editing.

The heartbeat control is the **second**, not third, test in
`test/gardeners/the-memory-tuner-fixture-shares-a-clock-with-its-shell.test.ts:16`.
Its loop at line 17 uses `DEFUSE_CONTROL_SHIFT_DAYS` and `8`; line 18 calls
`runSuiteShiftedMeasured` on `test/the-beat-publishes-each-daemons-memory-high.test.ts`.
Lines 19–21 require named tests, `passed === true`, and `pass === tests`.
The third test, at line 25, concerns review summaries instead. The heartbeat subject still
exists, but the claimed failure must be re-established rather than inferred from its ordinal.

### Isolated reproduction and bracket

Read `CLAUDE.md`, `AGENTS.md`,
`doctrine/investigation-discipline/clock-shift-enoent.md`, and the isolation command in
`docs/forensics/clock-shift.md` before running. Each invocation used its own empty private
`TMPDIR`, outside the shared temporary root's other fixtures, and all test runs were sequential.
The test path and all three preload paths were verified to exist before execution.

FK_SHIFT_DAYS=8 reproduction: private TMPDIR; exit 0; TAP `# tests 6`, `# pass 6`, `# fail 0`, `# cancelled 0`, `# skipped 0`, `# todo 0`; no first failing assertion exists in this output.

The exact runner arguments were:

```sh
TMPDIR="$private_tmp" FK_SHIFT_DAYS=8 node --test --test-reporter=tap \
  --import tsx --import ./test/setup/tmp-hygiene.ts \
  --import ./scripts/clock-shift.mjs \
  test/the-beat-publishes-each-daemons-memory-high.test.ts
```

Here `$private_tmp` denotes a newly created directory for that invocation, not the machine's
shared TMPDIR. The following reproduces the sequential run order and cleans up each private root:

```python
import os
import subprocess
import tempfile

for shift in [8, 1, 2, 4, 7]:
    with tempfile.TemporaryDirectory(prefix="heartbeat-shift-control-") as private_tmp:
        result = subprocess.run([
            "node", "--test", "--test-reporter=tap",
            "--import", "tsx", "--import", "./test/setup/tmp-hygiene.ts",
            "--import", "./scripts/clock-shift.mjs",
            "test/the-beat-publishes-each-daemons-memory-high.test.ts",
        ], env={**os.environ, "TMPDIR": private_tmp, "FK_SHIFT_DAYS": str(shift)},
           capture_output=True, text=True)
        print(f"shift={shift} exit={result.returncode}")
        print(result.stdout)
        print(result.stderr)
```

| Shift (days) | Exit | TAP tests | Pass | Fail | Cancelled / skipped / todo |
| --- | --- | --- | --- | --- | --- |
| 1 | 0 | 6 | 6 | 0 | 0 / 0 / 0 |
| 2 | 0 | 6 | 6 | 0 | 0 / 0 / 0 |
| 4 | 0 | 6 | 6 | 0 | 0 / 0 / 0 |
| 7 | 0 | 6 | 6 | 0 | 0 / 0 / 0 |
| 8 | 0 | 6 | 6 | 0 | 0 / 0 / 0 |

BRACKET(1,2,4,7,8): all five shifts report tests=6, pass=6, fail=0 and exit=0; no failure threshold is observed in this bracket.

The +8-day TAP footer was:

```text
1..6
# tests 6
# suites 0
# pass 6
# fail 0
# cancelled 0
# skipped 0
# todo 0
```

No failing assertion can truthfully be quoted. The interval assertion at
`test/the-beat-publishes-each-daemons-memory-high.test.ts:153` is, verbatim:

```ts
  assert.ok(dt >= 300 && dt <= 305, `interval ${beat.mem_interval_s}`);
```

It **passed** in the second named TAP subtest, "the beat publishes high-event and file-refault
deltas over the beat, and the tuner's last word". It is not an inferred failure from nearby TAP
output. Only the named heartbeat suite ran in each bracket invocation.

A separate process with the same three preloads and private TMPDIR verified that the +8-day
shift was active: `Date.now()` minus a real `/bin/date +%s` result was `691200423` milliseconds
(eight days plus subsecond sampling). Explicit `new Date(1800000000 * 1000)` still yielded
`2027-01-15T08:00:00.000Z`. Thus the passing bracket did not result from a missing shift.

The production `runSuiteShiftedMeasured` adapter was also invoked sequentially at the control
shift `0.001` and at `8`, from an unshifted Node caller with a private TMPDIR. It used its real
default executor, not an injected fake. Both calls returned:

```jsonl
{"shift":0.001,"passed":true,"pass":6,"tests":6}
{"shift":8,"passed":true,"pass":6,"tests":6}
```

The call was `runSuiteShiftedMeasured(process.cwd(),
"test/the-beat-publishes-each-daemons-memory-high.test.ts", shift)`, imported through
`node --import tsx --input-type=module` from `./src/lib/gate-gardener.ts`.
`runShiftedChild` at `src/lib/gate-gardener.ts:533` creates another private root at line 536
and passes `FK_SHIFT_DAYS` to the child at line 544. The adapter at line 657 reaches the same
measured runner. These runtime results satisfy the existing control's three assertions at both shifts.

### Clock producers and deciding evidence

The clock data path in the installed source is:

- `scripts/clock-shift.mjs:25` reads `FK_SHIFT_DAYS`; lines 42 and 46 shift no-argument
  construction and `Date.now()`. Lines 52–53 also install the filesystem clock wrapper;
  lines 60–63 shift stat timestamps. The historical module-header excerpt in
  `docs/forensics/clock-shift.md` predates that filesystem support.
- `beatOnce` in `test/the-beat-publishes-each-daemons-memory-high.test.ts:25` sets
  `fixtureNow = 1_800_000_000`. Line 26 constructs an explicitly dated ISO value, which the
  preload leaves unchanged. Lines 73–79 write the previous sample at `fixtureNow - 300`
  by default. The Node wall clock supplies neither operand of the shell's interval.
- The same suite's date stub at lines 87–91 recognizes exactly `+%s`, `-u +%s`, and
  `-u +%Y-%m-%dT%H:%M:%SZ`. It returns the fixed epoch or ISO value, forwarding all other
  forms to `/bin/date`. Lines 104–111 launch bash with that stub first on PATH and a private
  child TMPDIR. Merely inheriting `FK_SHIFT_DAYS` does not patch bash or `/bin/date`.
- `scripts/fleet-heartbeat.sh:126` and line 127 obtain `NOW_ISO` and `NOW_EPOCH` through
  the stub. Line 1242 computes `MEM_DT=$((NOW_EPOCH - MEM_PREV_EPOCH))`, namely
  `1800000000 - 1799999700 = 300` for the interval test. The numeric bounds at suite line
  153 therefore compare a fixed duration, not a date against shifted now.
- The heartbeat's GNU date calls at lines 110, 828 and 832 parse explicit ISO stamps or
  format an explicit `@epoch`; they do not ask for current time. Their BSD fallback forms
  likewise parse or format explicit values. The current-time reads at lines 869, 993 and
  2447 use `date +%s`, which this fixture also pins. The shell clock remains fixed under
  all requested Node shifts.

The shift reaches Node's wall clock and filesystem-stat view, but not the heartbeat shell's
clock. This confirms the supplied suspicion about the bash date stub while qualifying "only
the Node process" to include the installed filesystem wrapper.

CLASSIFICATION(non-reproduced): the deciding +8-day TAP line is `# fail 0`; doctrine/investigation-discipline/clock-shift-enoent.md:15–16 requires a failing date assertion for a time bomb or ENOENT/unreadable on a fixture-created path for the temp sweep; neither occurs, and a passing flat bracket does not establish an independent defect.

H1 (temp sweep) has no observed ENOENT or unreadable fixture path. `makeTempDir` at
`src/lib/tmp.ts:52` creates a directory; it does not invoke a sweep. This suite drives bash,
not `daemonCommand`. Furthermore, the installed test-context refusal at `src/lib/tmp.ts:178`
declines an implicit-root sweep in a marked test process. H2 (time bomb) has no failing date
comparison: both interval operands remain pinned. H3 (independent defect) would require an
actual failure on a path without a clock read; there is no such failure here. Assigning any
of the three classes would invent evidence.

### Ownership and verdict

VERDICT(no-fix-at-this-head): the control is owned by test/gardeners/the-memory-tuner-fixture-shares-a-clock-with-its-shell.test.ts:16–21 and its interval fixture by beatOnce at test/the-beat-publishes-each-daemons-memory-high.test.ts:23–91; no defect or justified fix location is established in the suite, test/helpers/fleet-heartbeat-harness.ts, or src/lib/tmp.ts.

The relevant date stub and previous-sample setup live in the suite itself. The shared
`test/helpers/fleet-heartbeat-harness.ts:15–16` supplies only `REAL_SCRIPT` to this suite;
its `runBeat` helper does not execute on this path. `src/lib/tmp.ts` supplies fixture creation.
These ownership boundaries identify where a later, demonstrated fixture-clock mismatch would
belong: the suite's `beatOnce`, rather than the unrelated shared runner or temp-sweep policy.
They do not justify drafting a fix now.

W1-T3065 ("the temp sweep cannot see its debris"), referenced as an open task in the supplied
context, is context only, not a dependency or an established cause of this result; its live
status was not checked. No suite, helper, script or policy was changed by this diagnosis.

Criterion (a)'s required failure and verbatim failing assertion are premise-rotted at the
measured HEAD. Criterion (b) has a complete measured bracket. Criterion (c)'s mandatory
failure class and criterion (d)'s mandatory defect-fix location cannot be established without
the missing failure. The original failing revision, command, environment and TAP transcript
are needed before a later fix can be justified; no historical cause is claimed here.

## DIAGNOSIS(ad9f5904d575bb6f0240114dd3beffa5685a7c7f)

AD9F5904_DIAGNOSIS: The +0.001-day run passed. The +2- and +8-day runs each failed the publish subtest, with different errors from the shell's publish path.

Measured on 2026-12-20 from a `git archive` of the proposed commit, with its embedded SHA
verified by `git get-tar-commit-id`. The runner used Node `v24.24.0` and the host's installed
tsx `4.23.15` on Debian 12 and Linux `7.0.0-1017-azure`. The runs were sequential, each with
a fresh, empty private `TMPDIR`. After each run, a separate process with the same preloads
checked that shifted `Date.now()` fell within the real `/bin/date` sampling bounds plus
the requested offset (`86400`, `172800000`, and `691200000` ms respectively).

```sh
TMPDIR="$private_tmp" FK_SHIFT_DAYS="$shift" node --test --test-reporter=tap \
  --import tsx --import ./test/setup/tmp-hygiene.ts \
  --import ./scripts/clock-shift.mjs \
  test/the-beat-publishes-each-daemons-memory-high.test.ts
```

AD9F5904_TAP_ASSERTION: +0.001 days NOT REPRODUCED. At +2 and +8 days, the first failure was subtest 4 and the same shell exit-status assertion observed `1 !== 0`.

### +0.001 days, NOT REPRODUCED (exit 0)

```text
1..6
# tests 6
# suites 0
# pass 6
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 24058.276232
```

### +2 days (exit 1)

```text
not ok 4 - a published beat keeps the raw counters so the next beat can take a delta
```

```text
    fleet-heartbeat: BEAT NOT PUBLISHED — could not build the payload tree


    1 !== 0
```

```text
1..6
# tests 6
# suites 0
# pass 5
# fail 1
# cancelled 0
# skipped 0
# todo 0
# duration_ms 18718.480805
```

### +8 days (exit 1)

```text
not ok 4 - a published beat keeps the raw counters so the next beat can take a delta
```

```text
    fleet-heartbeat: BEAT NOT PUBLISHED — could not write the payload blob


    1 !== 0
```

```text
1..6
# tests 6
# suites 0
# pass 5
# fail 1
# cancelled 0
# skipped 0
# todo 0
# duration_ms 14536.550592
```

Both failure stacks point to the same assertion in
`test/the-beat-publishes-each-daemons-memory-high.test.ts:125`, quoted verbatim below.

```ts
    assert.equal(result.status, 0, `${result.error ?? ""}\n${result.stderr}`);
```

AD9F5904_DOCTRINE_CLASS: Independent defect in the observed publish runs. The shell exited 1 while building the payload tree at +2 days and while writing the payload blob at +8 days.

The [clock-shift doctrine](../../doctrine/investigation-discipline/clock-shift-enoent.md)
distinguishes a failing date assertion from an `ENOENT` or unreadable fixture path. The interval
subtest passed at all three shifts. Both failures came from the Git pipelines in `publish_beat`
at lines 2375 and 2379 of `scripts/fleet-heartbeat.sh`. The fixture's Git stub at suite line 84
prints `fixture-sha` without reading stdin. Both pipelines feed data to that stub under
`pipefail`. TAP identifies each failed pipeline and gives the shell's final exit status.
Which command failed within each pipeline remains undetermined. A separate unshifted run
selected just the publish subtest and passed (exit 0, `# tests 1`, `# pass 1`, `# fail 0`).
