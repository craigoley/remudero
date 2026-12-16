# Unclosed helper calls compared to end of file

CHECK-SITE: `src/lib/ci-remedy-execution.ts:closing` (used by `assertionsOf`, called by `rewrittenTestExpectations`); read from the PR 21079 head `c1ffab8bb41ed0974676a07f54a6c9913e280ff5` via its raw source URL. `closing` returns the final token index when it finds no matching closer.
MEASURED-AT: `c1ffab8bb41ed0974676a07f54a6c9913e280ff5` for source inspection only; the corpus measurement was not performed.
SWEPT-TEST-FILES: not measured. The workspace source lacks this reader, and the permitted shell instructions prohibit git/gh; the raw source read did not provide a runnable copy of the reader and its complete dependencies.
UNCLOSED-HELPER-CALL-FILES: not measured; no zero is claimed.
ADD-ONLY-FALSE-CHARGES: not measured; no files were modified, including in-memory comparison inputs.
POSITIVE-CONTROL: not run; no planted unclosed helper call was passed through the target sweep.
GUARD-COVERAGE: not measured. The PR diff endpoint could not be read because the sandbox blocked `patch-diff.githubusercontent.com`; therefore the add-only guard's file walk and behavior on a planted case are unknown.

## Follow-ups

research: Run the reader and add-only guard from PR 21079's head against the tracked test corpus, append a harmless in-memory line to every reported candidate, and include a planted unclosed-call control; the source inspection alone cannot establish whether any real file is charged or whether the guard catches the case.

Command used: `curl -L --fail --silent --show-error https://raw.githubusercontent.com/craigoley/remudero/c1ffab8bb41ed0974676a07f54a6c9913e280ff5/src/lib/ci-remedy-execution.ts | sed -n '280,330p;520,680p'` (source inspection only; no corpus measurement).
