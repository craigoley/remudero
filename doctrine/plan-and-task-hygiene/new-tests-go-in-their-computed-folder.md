- **When you build a filed task, name the session branch `run-<taskId>-<epochMs>`.** → doctrine/plan-and-task-hygiene/name-the-session-branch.md
- **A new test goes in the `test/<folder>/` that `rmd test-place` computes from its imports — never directly** A test's folder is COMPUTED, not chosen: `placeTest` (`src/lib/test-placement.ts`,
  W1-T9874) scores the src modules a test reaches against `scripts/test-placement/subsystem-map.json` and returns
  one of its folders (`ci/gates`-style second levels included). W1-T9875 made every NEW-test minter use it, because
  a minter that keeps writing flat `test/<slug>.test.ts` drags the layout straight back: the inbox drafting rule
  and `draftMissingPathViolations` (`src/lib/inbox.ts`), the ci-friction, flow, flow-remedy, scout and
  selector-shadow gardeners (each through `newTestPath` in `src/lib/plan.ts`), and `plan.ts`'s scout and
  selector-shadow shape recognisers. A draft whose new test sits directly under `test/`, or in a folder the map
  does not name, is refused `draft-test-unplaced` (block); a minter whose placement has no signal falls back to the
  folder of the module its finding is about, never to flat `test/`. An existing test keeps its path, and a proof
  cites a moved test by its unique basename (`sameTestFile`, W1-T9862), so moving one strands no proof.
  To place a test you are writing, run `rmd test-place test/<your-test>.test.ts` and create it in the folder it
  prints. *(W1-T9875, plan letter E part 2; the operator's test/ restructure rulings of 2026-10-16)*

## Root-level test move record (recon)

W1-T14600 root-level test: the task record is unreachable in this checkout, so no root
`test/*.test.ts` path cited by that record is identified. The existing
`test/a-deferred-target-job-never-stops-core-selection.test.ts` names W1-T14600 in its header
and test titles; that association does not establish what the missing record cites.

W1-T14600 computed folder: placement of the record's test cannot be computed without its
identified path and file. `placeTest` in `src/lib/test-placement.ts` scores the modules reached
by a test, using its name, kind and test population, then maps the winning subsystem through
`scripts/test-placement/subsystem-map.json` and applies any second-level family. The map sends
`inbox-operator` to `test/inbox/`; the task identifier alone supplies no placement input.
Separately, running `testPlaceOutcome` over the existing candidate above computes `test/inbox/`
with high confidence: `inbox-operator` scores 8.12 via `escalation-catalogue`, with `daemon-loop`
as runner-up. That result places the candidate, not the unidentified file cited by the record.

W1-T14600 not a plan-only edit: moving a test file is a test-tree change. Any eventual move
must be filed as its own task with real `files:` paths and all four proof-path updates supplied
by that task's own shard; this recon section authorizes no move.

W1-T9880 is the inbox-test move wave, so another move into `test/inbox/` could collide with it.
Its cited shard, `plan/tasks.d/W1-T9880-move-the-inbox-tests-into-their-folder.yaml`, is absent
from this checkout. Existing inbox import-migration records refer to that wave, but cannot
establish its file membership. Because the W1-T14600 record's file is not identified and the
W1-T9880 shard is unavailable, coverage of that file by W1-T9880 remains unverified. The move
is withdrawn until the record is reachable and its file can be checked against W1-T9880.
