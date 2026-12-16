# W1-T9939 failed-check follow-up rows: evidence unavailable

The requested cohort could not be examined in this worker checkout. Its ledger row identities,
failed-check evidence, causal groups and production repair scope remain unmeasured.

## Examination coverage

Rows examined: 0. The requested count is 31; that count has not been independently verified.
No ledger row IDs were available to enumerate. This is an incomplete examination, not a finding
that the cohort is empty.

The supplied inline contract was read. No separate W1-T15830 record was found in the checkout's
plan files. The inline contract cites no production file:line locations to re-verify. The earlier
examination reported that searches
for `W1-T15830`, `W1-T9939`, `31 follow-up`, `failed-check rows` and `failed-check follow-up` in
`docs/`, `plan/`, `learnings/`, `src/`, `scripts/` and `doctrine/` returned no matches. The same
search corpus contains `src/lib/ledger-evidence.ts`, which was opened and read; this confirms
repository visibility, not visibility of the host ledger corpus.

The target findings file was already present at this retry's start. The earlier examination
reported that it created the file. The acceptance proofs have not been verified against
`origin/main`; no already-satisfied or merged-task claim is made.

The retry re-read `CLAUDE.md`, `AGENTS.md`, the recurrence investigation doctrine and the installed
staging implementation in `src/lib/ledger-evidence.ts`. It checked the staging directory again:
it remains absent. A targeted search of `plan/`, `docs/audits/`, `learnings/` and that staging
implementation found the task and cohort names only in this audit, not a separate task record
or the requested ledger records. These searches establish no coverage of the host ledger.

The reported filed-proof failure is consistent with the incomplete examination: its required
count is 31, while the observed count remains zero. Changing the count to pass that proof would
misrepresent the examination. The count and missing row identities remain unresolved until the
actual records are available through the authorized staging boundary.

## Shared cause

Undetermined. Without the individual failures, neither one shared mechanism nor separate causal
groups can be established. Missing evidence does not establish that no single cause fits.
The recurrence doctrine requires preserving individual dispositions and evidence gaps rather
than inferring a root cause from a recurrence count.

## Production files

Undetermined. No production repair paths are nominated without failed-check observations.
The evidence staging implementation described below is an existing access mechanism, not an
identified cause of the 31 failures or an established repair target.

## Evidence read

No failed-check evidence was available to quote. The observations below document the access
limit only; they are not substitutes for failed-check logs.

Checking the expected staging directory returned:

```text
ls: cannot access '.rmd-evidence': No such file or directory
```

The installed implementation in `src/lib/ledger-evidence.ts` explains the intended boundary:

> A worker cannot read the instance state directory (it also holds service tokens)

It defines `LEDGER_EVIDENCE_DIR = ".rmd-evidence"` and stages task-specific ledger NDJSON plus a
summary containing the selection window, selectors, source counts, unread archives and newest
timestamp. The directory was absent in this checkout. The active permission profile denies
reading the operator state directory; no attempt was made to bypass that restriction.

Completing the examination requires an authorized extract identifying all 31 rows and carrying
their actual failed-check evidence, with enough ledger-union coverage information to verify
the cohort. Until those records are available, row attribution, causal diagnosis and repair
scope remain unresolved.

## Review disposition

The current examination re-opened the audit and the installed staging implementation, then
checked for the extract directory and searched `plan/`, `docs/audits/` and `learnings/` for the
task and cohort identifiers. The directory is absent; the identifier matches are in this audit.
These checks establish an unavailable input, not an empty ledger selection. No host ledger
source was opened, so there is no positive control, observation window or newest row timestamp
with which to verify the proposed cohort.

All four substantive acceptance criteria remain unmet:

1. No individual ledger row IDs have been read; the 31-row examination cannot be claimed.
2. No individual failure observations support a common cause or a partition into causal groups.
3. No failure has been traced to production code, so no repair file list is established.
4. No failed-check output has been read; the access observations above are not failure evidence.

The expected authorized inputs are `.rmd-evidence/W1-T15830.ledger.ndjson` and
`.rmd-evidence/W1-T15830.summary.json`. The installed staging implementation writes these names
for this task. Their absence does not identify why staging did not occur. An extract must
identify the exact 31-row selection and include the actual failure evidence or authorized
references from which it can be read. Its coverage summary must establish which ledger forms
were read, unread archives, selectors, observation window and newest timestamp. Until those
inputs are supplied and examined, the failed-check conclusions remain unmeasured.
