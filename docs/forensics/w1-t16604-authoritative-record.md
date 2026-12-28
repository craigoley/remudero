# W1-T16604 clock-signature growth-check record

This note recovers the six acceptance criteria for “Make the clock-signature check judge growth, not serialized text” and compares them with the named tests in the implementation repository.

## Outcome

Recovered the record from the local `craigoley/remudero-ops` catalog at its cached `origin/main` commit `c69e466c8f53a6ace5d929f50d429d6ca3550842`. The [pinned shard](https://github.com/craigoley/remudero-ops/blob/c69e466c8f53a6ace5d929f50d429d6ca3550842/plan/tasks.d/W1-T16604-make-the-clock-signature-check-judge-growth-not-serialized-text.yaml) has blob `97476fb3b8848e71518f58091af9064df3d3565f` and declares `W1-T16604` on line 1.

## Recovered acceptance

Verbatim `acceptance` block from catalog commit `c69e466c8f53a6ace5d929f50d429d6ca3550842`.

```yaml
  acceptance:
    - claim: "a baseline that lists the same rows in another key order passes --check"
      proof: "unit test: check exits zero when the baseline lists the same rows in another key order"
    - claim: "a baseline row whose count shrank is named as recordable and does not fail --check"
      proof: "unit test: check exits zero and names a shrunk baseline row as recordable, not as a failure"
    - claim: "--check names each grown row with its old and new counts and exits one"
      proof: "unit test: check exits one and names a grown row with its old and new counts"
    - claim: "growthRows is the judgement main() calls for --check and --no-record in place of the serialized-text comparison"
      proof: "grep: growthRows( in scripts/clock-signature-ratchet.mjs"
    - claim: "invariant:growth-still-refused — a brand-new file with a nonzero count, absent from the baseline, still makes --check exit one"
      proof: "unit test: check refuses a brand-new row that is absent from the baseline"
    - claim: "the committed clock-signature baseline lists its rows in the recorder's sorted key order with every count unchanged"
      proof: "unit test: the committed clock-signature baseline lists its rows in sorted key order"
```

## Criterion comparison

The numbers below follow the catalog order and the `W1-T16604 criterion N` labels in the [test file](../../test/ci/gates/make-the-clock-signature-check-judge-growth-not-serialized-text.test.ts). The file places criterion 5 before criterion 4.

| Catalog criterion | Named test | Comparison |
| --- | --- | --- |
| 1 | `W1-T16604 criterion 1: --check exits zero when the baseline lists the same rows in another key order` | Matches the proof substring and checks exit zero for both `--check` and `--no-record` with reordered rows. |
| 2 | `W1-T16604 criterion 2: --check exits zero and names a shrunk baseline row as recordable, not as a failure` | Matches the proof substring and checks exit zero plus the recordable messages for a shrunk row and a removed row. |
| 3 | `W1-T16604 criterion 3: --check exits one and names a grown row with its old and new counts` | Matches the proof substring and checks exit one and both counts for one grown row. The claim says “each grown row” and the fixture exercises a single row. The script reports every item returned by `growthRows`. |
| 4 | `W1-T16604 criterion 4: growthRows judges per file key and per count field, never serialized text` | The test calls `growthRows` directly. The catalog specifies a grep proof in the script, which matches the declaration and call sites. The shared `--check` and `--no-record` branch in `main()` calls `growthRows(current, baseline)` and uses its result to determine whether the check fails. |
| 5 | `W1-T16604 criterion 5: --check refuses a brand-new row that is absent from the baseline` | Matches the proof substring and checks exit one and the reported nonzero count for a file missing from the baseline. |
| 6 | `W1-T16604 criterion 6: the committed clock-signature baseline lists its rows in sorted key order` | Matches the proof substring. The test checks sorted keys and a successful `--check`. The catalog also requires every count to stay unchanged, which needs a comparison with the prior baseline. |

For criterion 6, the parsed `scripts/clock-signature-baseline.json` at implementation commit `d18c5e428e32130426d104f68f43edf4fa45dc0d` (#22837) had the same 91 entries and values as its parent `e36310bba9ea5223fa76106f0f6389ea31f281d5`. The parent's keys were out of order and the implementation commit's keys were sorted.
