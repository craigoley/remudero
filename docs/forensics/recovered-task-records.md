# Recovered task records and cited rulings

The ops catalog preserves the original requirements for W1-T14400, W1-T14929, and W1-T13396.

W1-T16831 has its own page: [record location and recovered criteria](w1-t16831-record-location.md).

Run `W1-T16470-1797208293010` examined W1-T14400 and W1-T14929. Its
[held-worktree retirement report](held-worktree-retirement-record.md) recovered
their merged PR acceptance text. The originating task shard names both tasks
and traces the root-filesystem question to the follow-up from W1-T13396.

The source locators below are Git object locators in the `remudero-ops` task
catalog at `15f135ee03e3f9474c7321351530275717020c11`. At that same revision,
the originating shard is
`plan/tasks.d/W1-T16470-recover-the-w1-t14400-and-w1-t14929-task-records-and-record-whether-any.yaml`
(lines 13–31). The requirements and citations below come from the three original
shards.

## Recovered record 1 — requirements, cited rulings, and source locator

**W1-T14400** — An idle hand worktree on the Azure host is preserved, then retired, as on the Mac.

**Original requirements**

- For a linked worktree under the configured hand roots that is past the
  retention window and held by no process, write the uncommitted patch, an
  unpublished-commit bundle, and a manifest to a preserved folder on the state
  disk. Use the Mac preserve format so the same restore steps work.
- Read back the patch and bundle before running `git worktree remove`. Keep the
  branch. Restore the saved work with `git worktree add` and the patch.
- Keep held and recent worktrees. Keep and report the worktree if saving fails
  (`nothing-unsaved-is-removed`).

**Cited rulings and references**

The shard cites the 2026-11-22 Azure operator space scan
(`operator-session#azure-space-scan-2026-11-22`) as the observation behind the
work. Its plan references are W1-T5707 (state-disk parent sweep) and W1-T12495
(reclaim alongside a live fleet). The shard states the save-and-read-back
invariant in its own design. [W1-T5707 record on core main](https://github.com/craigoley/remudero/pull/9496),
[W1-T12495 record on core main](https://github.com/craigoley/remudero/pull/18354).

**Source locator**

`15f135ee03e3f9474c7321351530275717020c11:plan/tasks.d/W1-T14400-an-idle-azure-hand-worktree-is-preserved-then-retired.yaml`
(lines 11–12 for citations and 23–34 for requirements).

## Recovered record 2 — requirements, cited rulings, and source locator

**W1-T14929** — The host janitor finds idle linked worktrees through each home clone's worktree list.

**Original requirements**

- Read each home clone's `git worktree list --porcelain` to find linked
  worktrees, including those outside the configured sweep roots. Keep the
  clone's own checkout, protected roots, and live, locked, or open-PR trees
  (`home-checkouts-kept`).
- Once an eligible linked tree passes the retention window, use W1-T14400's
  preserve-and-retire path with a manifest, verified bundle, patch, and
  untracked tar archive.
- If the linked worktree's Git admin directory is gone, archive the tree as a
  tar excluding `node_modules` before removing it.

**Cited rulings and references**

The rationale cites the 2026-10-01 rule keeping the home checkouts `rmd-mint`
and `rmd-op` unswept. The design keeps that protection for the checkouts and
applies W1-T14400's save procedure to their eligible linked worktrees. The
origin citation is the 2026-11-26 operator worktree scan
(`operator-session#worktree-deep-scan-2026-11-26`).
[Home-checkout rule in the cleanup script](https://github.com/craigoley/remudero/blob/828e86e7cb6f2301d470634e1f4adaeaa17f50a7/deploy/rmd-host-cleanup.sh#L181-L186).

**Source locator**

`15f135ee03e3f9474c7321351530275717020c11:plan/tasks.d/W1-T14929-the-host-janitor-finds-linked-worktrees-through-each-home-clone.yaml`
(lines 4 and 10 for the dependency and origin, 16–22 for the cited rule, and
23–36 for requirements).

## Recovered record 3 — requirements, cited rulings, and source locator

**W1-T13396** — Root-filesystem discovery and opt-in reclamation of hand worktrees.

**Original requirements**

- Derive candidates from the Git worktree lists of known checkouts and common
  Git directories already seen by the sweep. Admit real linked worktrees on
  the root filesystem outside configured roots and the `.claude/worktrees`
  sweep. Exclude live and protected checkouts. An unreadable or malformed
  listing yields no candidates from that checkout and logs `KEEP`.
- With `RMD_CLEANUP_DERIVED_WORKTREES_ACT` unset, empty, or `0`, report the
  derived set, each decision, and would-reclaim bytes for `node_modules` and
  coverage. Leave files, directories, and Git registrations untouched.
  Reject other values except `1`. Add the switch to the installed cron line
  only when the installer's environment sets it to `1`. Preserve the existing
  cron line with the switch unset.
- With the switch set to `1`, use the existing retention and worktree rules.
  For an eligible idle, unheld, unmounted tree, prune real `node_modules` and
  coverage first and log each `PRUNE`. Preserve the directory, registration,
  and every other file when remote publication of `HEAD` is unproved, and log
  the reason (`an-unpublished-head-keeps-its-tree`). Whole-tree removal is
  reserved for clean, published, finished trees and goes through Git.
- Keep dependencies and log `KEEP` if there is a recent write, open file,
  container mount, failed or malformed listing, symlinked dependency
  directory, dependency seed, inbound dependency link from another tree,
  nested repository or bundle, or a different filesystem. `DRY_RUN=1` writes
  nothing regardless of the switch (`doubt-keeps-the-dependencies`).
- Handle already covered roots once per pass under their existing rules
  regardless of the switch (`covered-roots-are-handled-as-today`).
- Before implementing, reproduce the discovery gap with an idle linked
  worktree and a real `node_modules` outside the existing roots. The design
  also asks the builder to report whether the existing dependency-seed check
  covers inbound links and identify where the host launcher gets the
  installer's environment for setting the switch.

**Cited rulings and references**

The design records the operator's ruling that the janitor must run on the real
host in dry-run mode before it deletes anything in the newly covered trees.
After installation, the operator uses the cron line's environment, reviews the
derived-set and per-folder reclaim and removal reports, and confirms which
checkouts register the previously missed trees before enabling the switch.
It cites W1-T8863 for the existing six-hour retention window. The shard also
lists W1-T12454, W1-T12256, and W1-T10507 as plan references and cites the
2026-11-17 operator triage (`operator-session#issue-triage-2026-11-17`) as the
source of the host observations. [W1-T8863 retention ruling on core main](https://github.com/craigoley/remudero/pull/11306).

**Source locator**

`15f135ee03e3f9474c7321351530275717020c11:plan/tasks.d/W1-T13396-the-host-janitor-reclaims-idle-hand-worktrees-on-the-root-disk.yaml`
(lines 11–16 for origin and references, 23–33 for acceptance, and 47–58 for
design and rulings).

## Recovered record 4 — W1-T16731

W1-T16731 source locator:

`craigoley/remudero-ops@4b6dbe3a4d74ae5bb36223c25496e42c2dadcffe:plan/tasks.d/W1-T16731-map-which-iso-stamped-json-fixtures-under-test-and-contracts-are-loaded.yaml`

The [original filing](https://github.com/craigoley/remudero-ops/blob/4b6dbe3a4d74ae5bb36223c25496e42c2dadcffe/plan/tasks.d/W1-T16731-map-which-iso-stamped-json-fixtures-under-test-and-contracts-are-loaded.yaml)
was added on 2026-12-12 in ops PR #3960. The authenticated catalog tree read
at `c6571db18313d380cb0b05b39441bdf0b9e2e730` located the shard
(`truncated: false`); its path history led back to that filing. Both revisions
were read, and the title, files, design, and acceptance text are identical.

Recovery anchors: run `W1-T16731-1797456032533` and core head
`bd107823e96475d117223dd2b3b7903f2a9e443f`. The core commit was read
locally: it is the #22575 caller-census test fix, not the task filing. The
requirements below come from the original ops shard, not from that fix or
an inferred inventory. The seed observations are transcribed historical
instructions, not fresh measurements.

**Original title (verbatim)**

> Map which ISO-stamped JSON fixtures under test/ and contracts/ are loaded by tests, sizing the census false-positive set before any scan widening

**Original declared files (verbatim)**

```yaml
files:
  - docs/forensics/json-fixture-iso-map.md
```

**Original scope and design (verbatim)**

```text
CREATES: docs/forensics/json-fixture-iso-map.md
SCOPE: research only. Change no test, source, fixture or census file. scripts/expiring-fixture-census.mjs stays unwidened; it parses .ts and .mjs source via SWC and does not read JSON today.
ENUMERATE: git ls-files 'test/**/*.json' 'contracts/*-fixtures.json'. Record the real count from git. The architect's Glob found 60 under test/**/*.json, not the 61 the harvest states, so the git output is authoritative.
SEED (architect grep, re-verify before relying on it): the ISO regex \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2} matches in three test/ files: test/fixtures/rest-pulls-list/pulls-state-closed.json (19 stamps, loaded by test/rest-list-merged-at.test.ts), test/fixtures/account-usage/claude-json.json (2 stamps, loaded by seven test files), test/fixtures/onboard/expected-inventory.json (1 stamp, loaded by test/onboard-inventory.test.ts). One contract fixture also matches: contracts/automation-flow-v1-fixtures.json (38 stamps), reached through contracts/automation-flow-v1.json by the test/contract-manifest-*.test.ts files and openapi/daemon.yaml.
CLASSIFY each ISO-bearing file's stamps as exactly one of: threshold-live (a loader ages the stamp against Date.now() or a clock, the census defect), exempt-by-design (tests staleness itself, or the outcome does not depend on the disposition, with its reason stated), or inert (the stamp is never compared against a clock). Cite the loader line for every threshold-live row.
SIZE: report the false-positive set as the threshold-live rows, with the total per class and, where computable, the date each would go red.
```

W1-T16731 original acceptance criteria:

The five claims and their proof strings are transcribed verbatim from the
original filing; they describe W1-T16731's inventory, not new criteria for
this recovery.

```yaml
acceptance:
  - claim: the map records the real tracked-JSON total under test/ and contracts/*-fixtures.json from git ls-files, not the harvest's 61
    proof: "grep: tracked JSON total in docs/forensics/json-fixture-iso-map.md"
  - claim: every ISO-bearing test/ JSON file has a row naming its stamp count and the test that loads it by path
    proof: "grep: test/rest-list-merged-at.test.ts in docs/forensics/json-fixture-iso-map.md"
  - claim: contracts/automation-flow-v1-fixtures.json is mapped through its manifest contracts/automation-flow-v1.json rather than listed as unloaded
    proof: "grep: automation-flow-v1.json in docs/forensics/json-fixture-iso-map.md"
  - claim: "every ISO-bearing row carries exactly one classification: threshold-live, exempt-by-design or inert"
    proof: "grep: threshold-live in docs/forensics/json-fixture-iso-map.md"
  - claim: the map states the false-positive set size, the threshold-live rows, and the total per class
    proof: "grep: false-positive set in docs/forensics/json-fixture-iso-map.md"
```

## Recovered record 5 — W1-T15613

**Source locator**

`craigoley/remudero-ops@60293d8b7e184f171f3755ad4559afe35a16b5a9:plan/tasks.d/W1-T15613-make-the-process-cwd-census-fail-closed-for-a-foreign-owner-pid-namespac.yaml`
(blob `c7428ad89e6635803c5bc90043f1f13d3b2abcf6`).

The [ops shard](https://github.com/craigoley/remudero-ops/blob/60293d8b7e184f171f3755ad4559afe35a16b5a9/plan/tasks.d/W1-T15613-make-the-process-cwd-census-fail-closed-for-a-foreign-owner-pid-namespac.yaml)
was read on 2026-12-23 through authenticated GitHub API reads at the catalog's
`main` commit above. The `plan/tasks.d` tree listing at that commit was complete
(`truncated: false`) and held one shard for this ID. The shard's own id line is:

```yaml
- id: W1-T15613
```

The text below is transcribed from that shard. It is not reconstructed from core
PR #22758, its merged diff, or the run ledger. It is the shard as of the pinned
commit and includes the 2026-12-18 scope amendment; earlier revisions of the
shard were not read.

**Original title (verbatim)**

> Make the process cwd census fail closed for a foreign owner pid namespace

**Original declared files (verbatim)**

```yaml
files:
  - src/lib/process-cwd-census.ts
  - test/ci/gates/make-the-process-cwd-census-fail-closed-for-a-foreign-owner-pid-namespac.test.ts
  # scope-amendment (operator approved 2026-12-18, core #22758): the worktree reaper passes its own pid-namespace
  # reader to the census, so one pass compares one namespace source
  - src/lib/worker.ts
```

**Original scope and design (verbatim)**

```text
@not-a-rule-suite: this is a behavior test for the process cwd census, not a CI rule-suite or census-roster test.
CREATES: test/ci/gates/make-the-process-cwd-census-fail-closed-for-a-foreign-owner-pid-namespac.test.ts
RESEARCH ANSWER (source-based, not measured on a live host): `/proc` exposes processes in the census process's pid namespace, so a process in a sibling container sharing the worktrees root may be invisible. The existing census has clear, occupied, and unknown outcomes; bounded scans and unreadable proc/cwd paths already fail closed. Preserve those outcomes and the `onUnreadable` side effect for existing cases.
Add injected owner-lock and own-pid-namespace readers; the owner-lock port is named readOwnerPidNs. No owner lock, a matching namespace, or an unreadable own namespace preserves the existing census answer. A different recorded namespace returns unknown with reason `foreign_pid_namespace`; it must never return clear. A namespace-less owner lock (written before W1-T14319, off Linux, or unreadable) keeps the existing census answer, so the worktree reaper still reaps aged dead-owner debris (W1-T156, W1-T175, W1-T381); operator ruling 2026-12-18, core #22758. The reaper in src/lib/worker.ts passes the pid-namespace reader it already uses to the census, so both read one namespace.
INVARIANT legacy-census-preserved: absent, namespace-less or same-namespace owner locks and an unreadable own namespace retain the prior census result, while a foreign owner lock cannot produce clear.
```

W1-T15613 original acceptance criteria:

The claims, proof strings, `kind` line and its comment are unchanged from the
shard. They describe W1-T15613's census change, not new criteria for this
recovery.

```yaml
acceptance:
  - claim: "A foreign owner pid namespace returns unknown with reason foreign_pid_namespace."
    proof: "unit test: a sibling namespace owner lock makes the census unknown, never clear"
  - claim: "A namespace-less owner lock keeps the existing census answer, so an aged dead-owner worktree it guards is still reaped."
    kind: guard # keeps origin/main's behaviour by design (operator ruling 2026-12-18), so it passes at the base too
    proof: "unit test: a namespace-less owner lock keeps the prior census answer"
  - claim: "The decline description names foreign_pid_namespace and the recorded owner namespace."
    proof: "unit test: the decline row names foreign_pid_namespace and the lock's namespace"
  - claim: "Absent or same-namespace locks and an unreadable own namespace preserve the existing census behavior."
    proof: "unit test: legacy census behavior is preserved without a foreign namespace"
  - claim: "invariant:legacy-census-preserved - absent, namespace-less or same-namespace owner locks and an unreadable own namespace retain the prior census result, while a foreign owner lock cannot produce clear."
    proof: "unit test: an unreadable own namespace keeps the prior census result"
```
