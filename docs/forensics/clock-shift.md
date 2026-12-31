# Forensics: scripts/clock-shift.mjs

Every measured fact, incident and design argument the comments in `scripts/clock-shift.mjs` used
to carry, archived VERBATIM when that file's comments were compacted to the plain-language
standard (`docs/comment-standard.md`).

Nothing here is a rule. The shift's behaviour lives in the code, and each block below is quoted
exactly as it stood on `origin/main` at `f148a1303173cb5789e36cc70aee8b78d90ca57f`, under a heading
naming the symbol it explained. The code keeps a one-line `// Why:` pointer wherever that history
still matters.

---

## module header

`scripts/clock-shift.mjs:1-42` at `f148a1303173cb5789e36cc70aee8b78d90ca57f`, 42 comment lines.

```
/**
 * scripts/clock-shift.mjs — run a suite IN THE FUTURE, to find wall-clock-sensitive fixtures.
 *
 * WHY THIS EXISTS. On 2026-08-02 at exactly 12:00:00Z, `main` went red and every open PR inherited
 * it, because `ci` runs the whole suite and `ci-gate` aggregates. A fixture hardcoded
 * `lastActivityAt: "2026-07-19T12:00:00Z"`; `staleDays` is 14; fourteen days later the disposition
 * flipped from `mergeable` to `stale` and three tests began asserting against the wrong value. A PR
 * whose `ci` ran at 09:30Z passed; one at 13:40Z did not. Nothing changed but the wall clock.
 *
 * ── WHY A PROBE AND NOT A LINTER ────────────────────────────────────────────────────────────────
 * `test/` holds 18,111 date literals across 89 files, and the literal count is a BAD risk measure. A
 * test that injects a clock pins both sides of the comparison and can never drift; the literal is
 * only a bomb when compared against a real `Date.now()`, and that is a data-flow property no grep
 * can decide. The first syntactic filter proved it by flagging an 18,304-line static ledger corpus
 * (where the dates ARE the subject) and a date-formatting test.
 *
 * So this asks the question directly: **does the suite still pass in the future?**
 *
 * ── HOW ─────────────────────────────────────────────────────────────────────────────────────────
 *   FK_SHIFT_DAYS=400 node --test --import tsx --import scripts/clock-shift.mjs <file>
 *
 * `Date.now()` and no-arg `new Date()` move forward; `Date.parse` and `Date.UTC` are left INTACT so
 * literals still resolve to their real instants. A suite that passes at +0 and fails at +N is
 * wall-clock sensitive by construction. Read-only: it writes nothing.
 *
 * ── WHAT IT CANNOT SEE, measured rather than assumed ────────────────────────────────────────────
 * It shifts the clock of THIS node process only. Three suites fail under it for reasons that are NOT
 * fixture bombs, and each names a distinct blind spot:
 *
 *   test/prune-liveness.test.ts   compares a real FILESYSTEM MTIME against a shifted `Date.now()`.
 *                                 mtimes are not shiftable, so a just-created directory reads as 400
 *                                 days old. In production both advance together, so it cannot fire.
 *   test/emissions.test.ts        reads the REAL on-disk ledger through a `Date.now()`-derived window
 *                                 cutoff; shifted, the window lands in the future and excludes every
 *                                 real line.
 *   test/serve.glance.test.ts     drives a Playwright page whose BROWSER has its own unshifted clock,
 *                                 so server-rendered shifted times disagree with it ("in 9600h1m").
 *
 * A failure under this probe therefore means "wall-clock sensitive", not "broken" — READ IT before
 * converting anything. Over-converting is its own defect: a derived date in a test about parsing a
 * specific timestamp would destroy the test.
 */
```

On 2026-10-06, W1-T6035 (#9669) superseded the prune-liveness example and the mtime lines above.
The probe now shifts timestamps returned by Node's stat APIs alongside `Date.now()`.

## ShiftedDate constructor

`scripts/clock-shift.mjs:52-54` at `f148a1303173cb5789e36cc70aee8b78d90ca57f`, 3 comment lines.

```
      // ONLY the no-arg form moves. `new Date("2026-07-19T12:00:00Z")` and `new Date(ms)` must keep
      // resolving to exactly what they say, or a literal would shift along with the clock and the
      // probe would answer nothing.
```

## Isolation first (W1-T14780)

The usage line above, quoted from an older revision, omitted the test preload. A run that followed it, without
`--test` too, had neither live-ledger guard signal (`RMD_TEST_LIVE_DENY_ROOT`, `NODE_TEST_CONTEXT`), and suites
that call `main()` appended five `cli.invoked` rows dated 2027-10-14 to the live ledger. A non-zero shift now
refuses to load unless `test/setup/tmp-hygiene.ts` ran first. The command is:

    FK_SHIFT_DAYS=400 node --test --import tsx --import ./test/setup/tmp-hygiene.ts --import scripts/clock-shift.mjs <file>

## Child processes and bigint stats (W1-T17723)

The header's old TRAP paragraph read: "a CHILD PROCESS's clock (git, find, docker) and a Playwright browser's do not
move". Seven suites that passed on every real day were reported as time bombs by the clock sweep for that reason:
the cadence suite compared a git commit time with the shifted `Date.now()`, the two recycle suites ran a shell
`date` against ledger rows stamped at the shifted now, and any suite that read `statSync(f, { bigint: true })`
got a time a shift away from its number-form twin. The preload now moves each of those:

- Once shifted, it appends `--import=<its own file URL>` to `process.env.NODE_OPTIONS` (once), so a Node child and
  that child's children load it. A child given the preload through `NODE_OPTIONS` but without the isolation marker
  (`RMD_TEST_LIVE_DENY_ROOT`) stays unshifted rather than throwing. A process given `--import <this file>` on its own
  command line still refuses without the marker (W1-T14780).
- Bigint stats move `atimeMs`, `mtimeMs`, `ctimeMs`, `birthtimeMs` by the shift and the `Ns` fields by the shift
  times 1,000,000, as BigInt.
- A `date` shim is placed first on `PATH`. It adds the shift only when no instant is named (`-d`, `-r`, `-s`, `-f`
  or a cluster holding one); the real `date` is baked in by absolute path, and `FK_SHIFT_DAYS` is read each time it
  runs, so a child that overrides or drops it moves with it.
- Two suites read the shifted date through this shim with `date -u`:
  `test/host-update-reclaim.test.ts` uses `realNowMs` for the `deploy/host-update.sh` clock, and
  `test/fleet-heartbeat.test.ts` uses `fixtureClock`. The fleet-heartbeat suite cites the shim by path, not by task id.
- A git child's own clock still does not move. A suite that commits and then compares the commit time with now sets
  `GIT_COMMITTER_DATE` from its own clock when it commits (the cadence suite does).

The invariant is unchanged: `Date.parse`, `Date.UTC` and a dated `new Date(...)` keep their real instants, in the
parent and in a child, so a fixed date literal still ages. Falsifier:
`test/infra/a-shifted-clock-reaches-child-processes.test.ts`.
