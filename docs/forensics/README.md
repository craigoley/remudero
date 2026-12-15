# Forensics

This directory holds the measured forensic detail compacted out of source-file comments. Every
page here is a verbatim archive of comment blocks removed from one source file, kept whole so no
incident, measurement or design argument is lost when the code's own comments are shortened. The
source file keeps a one-line `// Why:` pointer wherever that history mattered, and those pointers
cite the page here.

## PR 20124 main repair

**Keep PR 20124 closed as redundant.** Main reverted `3a6fe5dd57cf` in `b17638178d`,
and the repair lane closed PR 20124 without merging on November 22, 2026.
[Revert #20136](https://github.com/craigoley/remudero/pull/20136) ·
[PR closure](https://github.com/craigoley/remudero/pull/20124#issuecomment-7074577318)

Compared with `origin/main` at `4a9f902e2cb2`, the only remaining candidate from the PR's
`3433470fc9` head is a typing fix in `test/a-paired-dispatch-trial-shares-one-grader.test.ts`.
The PR types the fixture as `WorkerResult` and casts its runtime receipt to
`WorkerResult["harnessContract"]`. That fix is absent from main. The revert removed
`harnessContract` from `WorkerResult`, so main's existing
`WorkerResult & { harnessContract: unknown }` fixture can carry the receipt and the PR's cast
would reference a missing property.

The revert also removed `buildWorkerHarnessContract`, so the PR's comment edit has no target.
Its other test edit moves the existing byte check into a separate test with a clearer message.
Main already enforces the same limits. The compression test's Babel count at the comparison
SHA is 104,854 comment bytes and 1,252 comment lines, below the strict bounds of 104,858 bytes
and 1,357 lines.
