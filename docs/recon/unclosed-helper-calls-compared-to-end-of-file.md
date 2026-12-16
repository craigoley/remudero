# Unclosed helper calls compared to end of file

CHECK-SITE: unavailable — the checked-out `src/lib/ci-remedy-execution.ts` does not contain the reported `closing` / `assertionsOf` reader or the `rewrittenTestExpectations` comparison; PR 21079 at `c1ffab8bb41ed0974676a07f54a6c9913e280ff5` could not be read here.
MEASURED-AT: not measured — neither the relevant `origin/main` change nor the named PR head was readable in this worker. The named head was the requested fallback, not a measurement revision.
SWEPT-TEST-FILES: not measured — without the check's own call-span reader, a corpus sweep would use the wrong parser and cannot answer the question.
UNCLOSED-HELPER-CALL-FILES: not measured — no zero is claimed; the previous report's 42 files came from the unrelated `assertionStatements` reader and do not answer this question.
ADD-ONLY-FALSE-CHARGES: not measured — no file was tested with the target check's comparator.
POSITIVE-CONTROL: not run — no planted unclosed helper call was passed to the target reader and comparator.
GUARD-COVERAGE: not measured — the all-test-files add-only guard from PR 21079 could not be located in the checkout or read at the named head. Its file walk and behavior on the planted case are unknown.

## Follow-ups

research: Retrieve PR 21079's diff or a checkout containing `c1ffab8bb41ed0974676a07f54a6c9913e280ff5`, then rerun the corpus with its own reader, comparator, add-only guard, and a planted unclosed-call control; this report leaves the question unanswered because neither source was accessible.

Command used: no corpus-measurement command was run; the required reader and guard were unavailable. The prior report's command uses `assertionStatements` / `droppedAssertions` and is intentionally not repeated as evidence for this question.
