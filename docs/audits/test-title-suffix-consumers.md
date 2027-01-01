# Test-title suffix consumers

The five suffixes should be removed from the proposed title edits: they change runtime
identity as well as prose. Keep the clock explanation in comments. This audit makes
that recommendation; it does not edit tests or matching code.

## Trees and method

Read PR #25804 head `ac08d31588a5abea9e0910bfc6555420bfa89f13` with `git show`
and `git diff origin/main...ac08d31588a5abea9e0910bfc6555420bfa89f13 -- test/`.
The comparison is the local `origin/main`, equal to checkout HEAD
`c145bbe8bb1e485de636a8f65bec8d1810f7cc18` (behind/ahead: 0/0).
The audit file is absent from that tree, so its three acceptance greps do not
already pass there. No live host state, ledger, remote freshness or PR status was read.

The inventory below comes from source reads and searches over `src/` and `scripts/`
for `--test-name-pattern`, anchored regex construction, title equality, title-set
membership and compound file/title keys. Prose references were searched in both trees.
These are static control-flow conclusions, not claims that the five suites were run.
Dynamic inputs are traced to CI or author TAP, rather than treating a literal-title
search with no hits as evidence that the consumers cannot see those titles.
As a local control, all five title pairs were extracted from these git objects:
the source's escaped anchored regex matched each title against itself and rejected
both cross-version comparisons for every pair. This checks filter semantics, not
the execution of the test bodies.

## The five changes

Each PR title is the exact origin/main title below plus the suffix in the final
column (including its leading space). Line numbers are origin/main / PR head.

| Test file | Lines | Exact origin/main title | Appended suffix |
| --- | --- | --- | --- |
| `test/cost-governor.test.ts` | 560 / 560 | `W1-T317: daemonCommand's WIRED checkCostGovernor reads a REAL ledger, deferred over / clear under the daily ceiling` | ` (W1-T6035 file-clock fixture)` |
| `test/daemon-crashloop-wiring.test.ts` | 91 / 91 | `W1-T215 wiring: a boot into a live storm (6 prior boots in <10m) escalates through the REAL daemonCommand — daemon.crashloop_check breached:true and one daemon.crashloop.escalated marker with the window evidence, delivered:false with no gh` | ` (W1-T6035 file-clock fixture)` |
| `test/run-task.test.ts` | 8307 / 8306 | `daemonCommand: builds the real daemon deps (sweep + sweepLight wiring) then a present STOP returns exit 0 before any dispatch/sweep/gh (W1-T254)` | ` (W1-T6035 file-clock fixture)` |
| `test/host-update-reclaim.test.ts` | 735 / 736 | `an EXPIRED credential WARNS, naming how long ago — the check that cost four restarts` | ` (W1-T6035: expiry follows the script clock)` |
| `test/fleet-heartbeat.test.ts` | 125 / 127 | `daemon liveness is the MAX ts over daemon.-prefixed steps — not the last line, not another step` | ` (W1-T6035: timestamps follow the heartbeat clock)` |

The cited `test/run-task.test.ts:8306` is the declaration at the PR head.
In this checkout and `origin/main` it is at **8307**. The origin/main text is exactly
the unsuffixed run-task title in the table, including the existing `(W1-T254)`;
there is no wording difference, only the line shift and the PR's added suffix.
All five are top-level tests; none has a ` > ` parent in its title.

## Anchored execution and verdicts

An escaped `^old title$` matches zero suffixed titles. Conversely, a failing PR
produces the suffixed title, so `^suffixed title$` matches zero old titles on main.
Neither direction is a regex-metacharacter accident: parentheses are escaped.
A filter for the same version of a title still matches normally.

### Base reproduction: src/run-task.ts

`buildBaseReproductionProbe` (`src/run-task.ts:2633`) builds every named filter
at **2772** as escaped `--test-name-pattern=^${title}$`. Its producer is
`failingTestTitles(pr.ciFailures)` at 2662, which parses CI TAP failure titles and
locations in `src/lib/base-reproduction.ts:142–152`. The production sweep installs
the probe at `src/cli/commands/sweep.ts:794`; the effects adapter passes it through
at `src/lib/sweep.ts:6848`. The material producer is GitHub job-log evidence:
`src/lib/tick-read-worker.ts:1765–1782, 1835–1840` retains it in `logTail`, and
2867/3011 carries the failures into the PR view's `ciFailures`.
`src/lib/sweep.ts:30706` passes that PR to the probe. Thus a CI failure of one of these renamed tests can
supply the new title while the probe checks the old main tree. Fresh/revert and
trial-merge modes deliberately omit named filters (2662); this mismatch concerns
the ordinary named main probe, after any cache lookup.

A completed, successful zero-match named run is detected by
`nameFilteredOutcome(output)` at **2780** (the parser excludes file wrappers,
`src/lib/review.ts:4682–4711`). The probe clears `named` and reruns the **whole file**
at 2781–2782. The zero match itself is neither `absent` nor green: the fallback
provides the answer. At 2800–2806, pass becomes `passes`, fail becomes `fails`,
and an unresolved `no-match` becomes `unrunnable` with “proof executed no matching
test”; thrown/setup failures also become `unrunnable`. Main retries a first failure,
so a passing retry becomes `passes` with the failed-once reason. The separate
`absent` outcome at 2761 is for a missing file, not a renamed title.
`decideBaseReproduction` (`src/lib/base-reproduction.ts:170–179`) reduces these to
`clear`, `reproduced`, `partial` or `unrunnable`. A passing whole-file fallback can
therefore yield clear, but does not establish a pass of the requested old identity.

### Hand shipping: src/lib/hand-ship.ts

`rerunHandShipTest` (**357–377**) constructs both anchored variants at **363**:
the exact failure title and its ` > ` separators replaced by spaces. After an
`absent` result, a nested title also gets the anchored parent filter at **376**.
For these five top-level tests the two exact variants deduplicate and there is
no parent retry; appending the suffix makes the other version match zero tests.

The runtime producer is the author preflight's failed-step TAP: the default
preflight reads its diagnostics and calls `failedTests(tap, head)` at **471–477**.
`runHandShip` deduplicates those failures with `testKey` at **113**, then
`compareFailures` (**81–94**) reruns the same failure identity on head and merge
base. The default rerun (**488–507**) passes it to `rerunHandShipTest`; `main`
means the comparison merge-base checkout here, not necessarily current origin/main.

The exact result sites are:

| Site | What a title mismatch does | Verdict |
| --- | --- | --- |
| `passedTest`, **342–352** | Reconstructed TAP stack joined by ` > ` must equal the requested full title; the renamed pass is not accepted. | No green from that pass. |
| `testKey`, **55**, used at **369** | A failure must have exactly the same file/title pair; a renamed failure is not this requested red. | No red from that failure; a nonzero run without the requested failure becomes `unmeasured`. |
| Anchored `run`, **363–372** | A completed zero-match run with exit 0 reaches `absent` when it has the required positive `# tests` and `# cancelled 0` summary. A file-wrapper pass is not `passedTest` of this title. | Internal `absent`. If the summary instead says zero tests or lacks the required completion fields, **368** returns `unmeasured` first. |
| Final reduction, **374–377** | These top-level titles have no parent fallback. | Internal `absent` becomes **green on main**, **unmeasured on head**. An earlier `unmeasured` stays unmeasured on either tree. |

A missing file similarly becomes main green/head unmeasured at **360**.
With a real red suffixed head and an unmatched old merge-base title classified
green, `compareFailures` calls the result `only-head` / “caused by the change”
at **87–90**, even if the old-named test has the same underlying failure.
The positive-summary guard matters: zero matches do not unconditionally mean green.

## Other exact-title consumers

These sites compare complete identities rather than anchoring a runner filter.
“No match” here means failed identity lookup, not a Node test count. The production
inputs are identified to distinguish cross-version effects from same-run matching.

| Source site | Runtime producer and suffix effect |
| --- | --- |
| `scripts/preflight-author.mjs:1297–1304` | Completed base TAP is compared with head TAP by identical file and title. A suffixed head failure cannot be `also-red` via its old base title; with complete named output and no file-level ambiguity it becomes `only-head`, otherwise `unattributed`. |
| `src/cli/commands/fix.ts:646–660` | Baseline passed-title set and candidate failure TAP use exact title membership; retry failures also require exact title and file-level flag. A renamed candidate failure misses the old baseline pass and is not added to `regressed` by that identity. Same-title retries still work. |
| `src/lib/base-reproduction.ts:157–159, 192–199`; `src/run-task.ts:2663, 2816` | Recorded probe `tests` arrays and the host named-cache key use full CI titles. An old named pass cannot answer a new suffixed title; cache lookup falls through to a new probe. Whole-file/failing cached answers retain their existing semantics. |
| `src/lib/host-parity.ts:85–110, 249, 266–271` | Declared `file::title` identities are compared with runner failure identities. Renaming a declared test makes the old declaration appear healed and the new failure undeclared. None of the five titles is among the current declarations. |
| `src/lib/flake-incident-gardener.ts:212, 296, 605` | Retry observations are grouped by full file/title; incident origins and evidence selection preserve that pair. The suffix starts a separate group and does not join old-title evidence. |
| `scripts/census-precheck.mjs:1280–1300, 1350–1372` | Platform-skip declarations and runner skip names are compared exactly (with TAP escaping in the reader map). Stale names fail skip classification; source and output from the same renamed tree still agree. |
| `scripts/clock-sweep.mjs:378–393` | Parsed failure titles must equal literal declaration titles to locate failure bodies. Old output against renamed source yields no bodies for that identity; current source/output still agree. |
| `src/lib/retro-preflight.ts:478–490` | Diagnostic excerpt retention compares parsed TAP names to full or byte-bounded names from the failing-test list. A stale identity loses its preferentially retained block; normal same-output parsing stays consistent. |
| `src/lib/proof-test-titles.ts:45–49` | Declaration-derived patterns include `^pattern$` and paired Vitest start/end patterns. An old literal declaration alone does not render the new suffixed label. Dynamic declarations and composed names have separate candidates; ordinary fixed-string candidate discovery can also resolve an old prefix in renamed source. |
| `src/lib/ci-remedy-execution.ts:364–398` | Source-parsed expectation titles are paired exactly before assertion-based fallbacks. A suffix misses the first pairing, but unchanged assertions can still pair across titles; it is not automatically an expectation change. |
| `src/lib/ci-friction-gardener.ts:1289, 1406` | Spec reporter repeated titles must equal the named failure to bind its location; retry evidence deduplicates full titles. A suffix consistently emitted by one runner still binds; cross-version evidence retains separate strings. |

By contrast, ordinary proof execution in `src/lib/review.ts:1861–1876` uses an
escaped **unanchored substring** filter. Its fixed-string file discovery at
3869 and 3896 also accepts a title prefix. `src/lib/fix-reproduction-check.ts:65–67`
accepts `declared.includes(title)`. An old-title proof can therefore continue to
resolve and execute a suffixed test through these paths. That does not make the
anchored main probes or exact historical identities suffix-insensitive.

## The no-references claim

The W1-T6035 finding's claim holds for the three prose citations, in both the
PR head and this checkout, with path drift corrected:

- The old `plan/tasks.yaml` reference is now in
  `plan/tasks.d/W1-T4805-the-test-suite-cannot-write-to-live-github.yaml:23`.
  It says “daemonCommand: builds the real daemon deps … present STOP”.
- `test/setup/no-live-remote.ts:5` uses that same shortened incident description;
  it does not choose a test by this title. The omitted directory in the finding
  must not be read as `src/lib/no-live-remote.ts`.
- The old `docs/daemon.md` is `docs/forensics/daemon.md:2012–2013`.
  It quotes only “daemonCommand: builds the real daemon deps (sweep + sweepLight wiring)”,
  split over two lines, without the rest of the title. This citation is shortened,
  although it does not literally contain an ellipsis.

It does **not** hold as a repository-wide no-exact-consumers conclusion.
The anchored filters in `src/run-task.ts:2772` and `src/lib/hand-ship.ts:363`
consume full titles supplied by production failure logs without spelling out the
five old titles as literals. They demonstrate the finding's stated filter/history
risk in existing code. Keeping the unsuffixed identities avoids a changed comparison
result merely because a comment explanation was appended to a test name.
