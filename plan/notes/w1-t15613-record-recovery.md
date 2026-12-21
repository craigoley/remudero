# W1-T15613 — Make the process cwd census fail closed for a foreign owner pid namespace

The lookup outcome for W1-T15613 was **found**. `findTaskInCatalogs` missed
the public `origin/main` plan and found the record in the mounted ops catalog's
`origin/main` snapshot. `opsTaskRecordContract` returned five acceptance criteria.

## Recovered acceptance criteria

```yaml
acceptance:
  - claim: "A foreign owner pid namespace returns unknown with reason foreign_pid_namespace."
    proof: "unit test: a sibling namespace owner lock makes the census unknown, never clear"
  - claim: "A namespace-less owner lock keeps the existing census answer, so an aged dead-owner worktree it guards is still reaped."
    kind: guard
    proof: "unit test: a namespace-less owner lock keeps the prior census answer"
  - claim: "The decline description names foreign_pid_namespace and the recorded owner namespace."
    proof: "unit test: the decline row names foreign_pid_namespace and the lock's namespace"
  - claim: "Absent or same-namespace locks and an unreadable own namespace preserve the existing census behavior."
    proof: "unit test: legacy census behavior is preserved without a foreign namespace"
  - claim: "invariant:legacy-census-preserved - absent, namespace-less or same-namespace owner locks and an unreadable own namespace retain the prior census result, while a foreign owner lock cannot produce clear."
    proof: "unit test: an unreadable own namespace keeps the prior census result"
```
