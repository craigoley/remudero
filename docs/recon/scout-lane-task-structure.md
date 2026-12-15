# Scout-lane task structure

The W1-T9269 and W1-T9271 shards in `plan/tasks.d/` use the same filing shape for two recurring ledger steps.

| Field | W1-T9269 | W1-T9271 |
| --- | --- | --- |
| `title` | `THE SCOUT'S UNCOVERED RECURRING SYMPTOM` followed by the step, 19 rows across the trailing window, and the lack of a task citing it | Same shape, with the step and 9 rows |
| `repo`, `type`, `author_class` | `remudero`, `implement`, `machine` | `remudero`, `implement`, `machine` |
| `verify`, `risk`, `depends_on` | `human`, `low`, `[]` | `auto`, `low`, `[]` |
| `origin` | `scout:test.garden_filing_failed` | `scout:gate.garden_filing_failed` |
| `files` | `test/scout-test-garden-filing-failed.test.ts` | `test/scout-gate-garden-filing-failed.test.ts` |
| `acceptance` | One claim to fix the cause of `test.garden_filing_failed` so it stops recurring. A `grep:` proof matches the test declaration titled `W1-T9269: test.garden_filing_failed no longer recurs` in the declared file. | Same claim and proof shape for `gate.garden_filing_failed`, with test title `W1-T9271: gate.garden_filing_failed no longer recurs` in the declared file. |
| `rationale` | Seven-day window, with 2 rows in the older half and 17 in the newer half | Seven-day window, with 1 row in the older half and 8 in the newer half |
| `priority`, `attempts` | `2.64`, `0` | `3.18`, `0` |
| Recorded `status` and `retirement` | `blocked`, `retired` | `merged`, with the `retirement` field absent |
| `risk_ruling` | `high`, `escalate`, confidence `0.93` | `low`, `proceed`, confidence `0.7` |

Both `note` fields identify the scout gardener as the filer and describe post-merge measurement. Both rationales record the lack of a covering task or scorecard and say the rows did not identify the writer. The `risk_ruling` fields also record reasons, a judgment timestamp, and a pin. Sources are the two catalog shards. [W1-T9269](../../plan/tasks.d/W1-T9269-scout-test-garden-filing-failed.yaml) · [W1-T9271](../../plan/tasks.d/W1-T9271-scout-gate-garden-filing-failed.yaml)

## Copy for new scout-lane tasks

- Use the exact ledger step in `origin: scout:<step>` and in the title. For a fix, carry over the title shape and record the actual counts for both halves of the window, the coverage check, and the evidence locating the writer.
- Use the machine-authored `implement` shard shape, record actual dependencies, and declare the writer paths and regression test for a fix. The current `scoutShard` generator files a writer-location investigation when it cannot locate the writer. [Scout gardener](../../src/lib/scout-gardener.ts)
- Pair one cause-focused claim with a named regression test that exercises the failure and asserts the corrected behavior. The siblings' `grep:` proofs locate declarations. An executable `unit test:` proof can check the regression behavior.
- Set `verify` and `risk` from the new task's evidence and scope. The sibling risk rulings reflect their individual reviews.
