# Redesign landing proof at PR #21181 head `121fe36824ab31a0f1b4163c9a65cebcd1c950fe`

The review of PR #21181 at this head records four `executed_pass` proofs and
omits their text. The currently stored PR body contains three test-file greps
and one production-wiring grep, and GitHub lists `a3bfc2b33b` as the final head.
The historical body text was unavailable. The signature-comment grep is the
proof that the gardener at `121fe368` emits for a public plan landing.
[Review at the pinned head](https://github.com/craigoley/remudero/pull/21181#issuecomment-7235958232) ·
[PR #21181](https://github.com/craigoley/remudero/pull/21181) ·
[Public proof generator](https://github.com/craigoley/remudero/blob/121fe36824ab31a0f1b4163c9a65cebcd1c950fe/src/lib/redesign-gardener.ts#L546-L584)

The public landing lives in `craigoley/remudero` under `plan/tasks.d/`. PR
#15910 is a merged landing with two instances of the exact proof format.
Its merge commit, `c9b1e34c62a033b932de515378eaa9d3d138222f`, is an ancestor
of the census head. WS-12's `craigoley/remudero-site` is the separate website
repository. The ops branch of the gardener takes an ops snapshot, selects a
YAML data line for its proof and submits the edited shard and snapshot pin to
the configured ops plan destination, `craigoley/remudero-ops` for PR #21181.
[Public landing PR #15910](https://github.com/craigoley/remudero/pull/15910) ·
[WS-12 in MASTER-PLAN.md](../../MASTER-PLAN.md) ·
[Ops proof and landing call](https://github.com/craigoley/remudero/blob/121fe36824ab31a0f1b4163c9a65cebcd1c950fe/src/lib/redesign-gardener.ts#L485-L559) ·
[Ops destination wiring](https://github.com/craigoley/remudero/blob/121fe36824ab31a0f1b4163c9a65cebcd1c950fe/src/lib/plan-gardener.ts#L489-L532)

## Match census

The two concrete proof strings below are verbatim from PR #15910. For each,
the named shard was extracted from the pinned PR #21181 commit and checked
with `grep -arn -- '<pattern>' <path>`. Each query returned one line.

```text
grep: # redesign: signature=4c7cd5b2884a8b21 in plan/tasks.d/W1-T10446-check-test-test-an-active-learning-is-reachable-by-some-file-test-ts.yaml
grep: # redesign: signature=7e16003d3361ceaf in plan/tasks.d/W1-T10463-check-test-test-ledger-account-dimension-test-ts-flaky.yaml
```

| Proof signature | Exact grep output | Classification |
| --- | --- | --- |
| `4c7cd5b2884a8b21` | `12:  # redesign: signature=4c7cd5b2884a8b21` | Comment |
| `7e16003d3361ceaf` | `12:  # redesign: signature=7e16003d3361ceaf` | Comment |

Both lines occur between YAML task fields. Their first non-whitespace
character is the YAML comment opener, and the entire match is in the comment.
[Pinned W1-T10446 shard](https://github.com/craigoley/remudero/blob/121fe36824ab31a0f1b4163c9a65cebcd1c950fe/plan/tasks.d/W1-T10446-check-test-test-an-active-learning-is-reachable-by-some-file-test-ts.yaml#L12) ·
[Pinned W1-T10463 shard](https://github.com/craigoley/remudero/blob/121fe36824ab31a0f1b4163c9a65cebcd1c950fe/plan/tasks.d/W1-T10463-check-test-test-ledger-account-dimension-test-ts-flaky.yaml#L12)

## Verdict

**stale-correct.** The measured public landing proofs have two comment matches
and zero code or YAML data matches. At the pinned head, the reviewer grades
an all-comment grep as `executed_stale`. The repair belongs in the generated
public landing proof. It should assert a changed YAML data line or use a unit
test that checks the claimed amendment or retirement.
[Reviewer's stale branch](https://github.com/craigoley/remudero/blob/121fe36824ab31a0f1b4163c9a65cebcd1c950fe/src/lib/review.ts#L4955-L4969)
