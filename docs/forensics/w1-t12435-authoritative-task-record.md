# W1-T12435 authoritative task record

The ops catalog holds the authoritative record for W1-T12435.

## Current record

The canonical path in `craigoley/remudero-ops` is
`plan/tasks.d/W1-T12435-scout-gardener-overseer-escalated.yaml`.
The file on ops `main` matched the copy at revision
`03f0d4b9ab16f29cca72753be5028129455e1d81` when checked.
[Pinned ops record](https://github.com/craigoley/remudero-ops/blob/03f0d4b9ab16f29cca72753be5028129455e1d81/plan/tasks.d/W1-T12435-scout-gardener-overseer-escalated.yaml)

```text
ops blob: 8a20fd5ab54dc5c81cc5f7f47295356e739feec9
verify: human
status: blocked
moved_from: remudero@8cc17d77cb818eeb1f850aee8bd43735ded5f643
```

The fields above come directly from the current ops record. The originating run
and its follow-up are separate evidence. The record remains authoritative in ops
after its removal from the public core plan.

## Move receipt

Public PR #20708 merged on November 24, 2026, as
`86cdfd8ae6abf0312122083de9abe4a37b930262`. That commit deleted the YAML
from the public core plan because the authoritative copy had already landed at
the same relative path in ops commit
`95d5bd7a5e1c276b807228c7d0add0fe823cfc3e`. The path remains absent on
public `main`. The PR's
`Remudero-Moved-To` trailer names the destination, path, and original public
blob. Its reservation trailer records `fe22eeab2fc89672c8ef70e91ceddcd7f320587d`.
[Merged move PR #20708](https://github.com/craigoley/remudero/pull/20708)

```text
public source blob: e18740cc710118dd843baba192c2d3eb38336a44
ops import blob: 21b090d5078d76da8b8b3520714b46ef0ac1923d
```

The receipt's blob matches the public file at the revision named by
`moved_from`. The imported YAML adds that provenance line. Removing just
that line from the import reproduces the public file byte for byte, which
explains why the receipt and the imported file have different hashes.
[Public source record](https://github.com/craigoley/remudero/blob/8cc17d77cb818eeb1f850aee8bd43735ded5f643/plan/tasks.d/W1-T12435-scout-gardener-overseer-escalated.yaml)
· [Ops import](https://github.com/craigoley/remudero-ops/blob/95d5bd7a5e1c276b807228c7d0add0fe823cfc3e/plan/tasks.d/W1-T12435-scout-gardener-overseer-escalated.yaml)

## Acceptance proof discrepancy

The filed proof expects the public source SHA from the move receipt in the
`ops blob` field. GitHub's contents API for ops `main` returned
`8a20fd5ab54dc5c81cc5f7f47295356e739feec9` for the canonical path.
The public source, initial ops import, and current ops record each have a
distinct blob SHA, as shown above.
