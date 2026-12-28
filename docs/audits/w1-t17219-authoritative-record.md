authoritative-record-verdict: FOUND

# W1-T17219 authoritative ops-catalog record

The authoritative record is pinned below, with its complete declared contract and the resolution of every direct evidence reference.

## Pinned provenance and path history

Inspected on 2026-12-28 through the authenticated GitHub connection, using GET
requests only:

- Repository: `craigoley/remudero-ops`.
- Ref read: `refs/heads/main`.
- Pinned commit: `af2a885c512183cd2fe753bf5f9dad6efe71bd4b`
  (committed 2026-12-28T00:47:28Z).
- Record path: `plan/tasks.d/W1-T17219-attribute-each-observed-sweep-fix-dispatch-failed-row-to-the-deployed-re.yaml`.
- Record blob: `7db6f1c909d26bedc2f125ce29a4872f86f280ec`, 2,624 bytes.
- [Pinned record](https://github.com/craigoley/remudero-ops/blob/af2a885c512183cd2fe753bf5f9dad6efe71bd4b/plan/tasks.d/W1-T17219-attribute-each-observed-sweep-fix-dispatch-failed-row-to-the-deployed-re.yaml).

The recursive Git tree at that commit returned `truncated: false`, 7,762 entries
and 4,666 task-shard blobs. Its W1-T17219 filename led to a contents GET at the
same commit; that response confirmed both `id: W1-T17219` and the blob above.
W1-T16081 and W1-T17015 filenames were positive controls in the same tree.
An initial bare-path probe, `plan/tasks.d/W1-T17219.yaml`, returned HTTP 404
and empty path history; those results concern that spelling only.

The exact shard's path history was read with
`GET /repos/craigoley/remudero-ops/commits?sha=af2a885c512183cd2fe753bf5f9dad6efe71bd4b&path=plan%2Ftasks.d%2FW1-T17219-attribute-each-observed-sweep-fix-dispatch-failed-row-to-the-deployed-re.yaml&per_page=100`.
It returned two commits, fewer than the page size:

| Revision | Commit time (UTC) | Record blob | Change |
| --- | --- | --- | --- |
| Original filing, ops PR #4736 | 2026-12-17T08:36:55Z | `eeb6072d985b061a9716c46de5c60b659a88ea09` | `47bb8703e66ebaea7296047ddc753392f54397f7`; status queued. |
| Status reconciliation, ops PR #4842 | 2026-12-17T22:37:30Z | `7db6f1c909d26bedc2f125ce29a4872f86f280ec` | `76812b65a6a0aad92dea8f70260e1f610c0cc743`; status merged. |

Contents reads at both history commits confirmed these blobs. Replacing only
`status: queued` with `status: merged` makes the original bytes identical to the
pinned record. Contract requirements and references did not change. The catalog's
status field is quoted as data; it is not evidence of W1-T17219's PR merge state.

## contract-fields-declared

The following quotes the complete shard, including all 15 declared top-level
fields: `id`, `priority`, `title`, `repo`, `depends_on`, `type`, `verify`,
`risk`, `status`, `attempts`, `files`, `design`, `acceptance`, `origin` and
`rationale`. Each acceptance entry declares both `claim` and `proof`. The one
whitespace-only blank line in `rationale` is rendered empty; field values are unchanged.

```yaml
- id: W1-T17219
  priority: 1
  title: "Attribute each observed sweep.fix.dispatch_failed row to the deployed revision live when it was written"
  repo: remudero
  depends_on:
    - W1-T17217
    - W1-T17218
  type: implement
  verify: auto
  risk: low
  status: merged
  attempts: 0
  files:
    - docs/forensics/sweep-fix-dispatch-failed.md
  design: |-
    NO-INVARIANTS: documentation-only edit to the forensics page; the rule from W1-T17218 is applied as written and no source, ledger writer or test changes.
    Read every deploy.ok and deploy.unhealthy_rollback row from the full ledger union, not the step-filtered 799-row extraction, which carries no deploy.* rows. Apply the rule under '## Deployed revision attribution rule' to each of the 799 sweep.fix.dispatch_failed timestamps. Expand a short revision with git rev-parse only when it resolves to exactly one commit; otherwise record that row as ambiguous short revision. Add an 'Attributed deployed revision' column to the Concrete row identities table for the rows named there, and add a count table of all 799 rows by attributed full sha, ambiguous short revision, or unknown with its reason. State 'deploy.ok rows read: N' and the ledger path read. If the full ledger is not reachable from this checkout, state that in the section and leave the tables unchanged. W1-T4528 (release tags) would turn this lookup into a tag read going forward; it is not a dependency.
  acceptance:
    - claim: "Each observed row is attributed a full sha, an ambiguous short revision, or unknown with its reason, or the page states the ledger is unreachable"
      proof: "grep: Attributed deployed revision in docs/forensics/sweep-fix-dispatch-failed.md"
    - claim: "The page states how many deploy.ok rows were read and the ledger path read"
      proof: "grep: deploy.ok rows read in docs/forensics/sweep-fix-dispatch-failed.md"
    - claim: "A short revision is expanded only when git rev-parse resolves it to exactly one commit; otherwise the row is recorded as ambiguous short revision"
      proof: "grep: ambiguous short revision in docs/forensics/sweep-fix-dispatch-failed.md"
  origin: "followup:W1-T15050-1797368928951:2026-12-15T21:43:06.848Z:0"
  rationale: >-
    From the 2026-12-15 follow-up on https://github.com/craigoley/remudero/pull/22401, ratified
    via rmd approve:

    follow-up harvest [research]: Identify the original triple and deployed revisions to resolve
    historical attribution. — from W1-T15050 (run W1-T15050-1797368928951,
    https://github.com/craigoley/remudero/pull/22401, head
    240153926f7da35e5f6b418f477ea70f38df5ed9)
```

Relative to the installed task fields in
`src/lib/plan.ts` (`Task` and `parseTasksFromYaml`) at public checkout
`32f54f368a91f50a85c5512d39fb99bcb0593f24`, the record does **not declare**:
`plan_refs`, `goal`, `ledger_evidence`, `after_check`, `ci_learning_prs`,
`band_meaning`, `expedite`, `ends_incidents`, `replaces_pinned`,
`dispatch_hold`, `operator_build`, `new_path_approval_ref`, `not_before`,
`needs_input`, `precondition`, `pr`, `principles`, `budget_usd`,
`hand_built`, `note`, `falsifier`, `amendment`, `author_class`, `risk_ruling`,
`prompt`, `context`, `retirement`, `superseded_by`, `rebuilds` or `moved_from`.
The loader's derived fields `expedite_invalid`, `narrativeUnavailable`,
`retired_status` and `sourcePath` are also absent from the YAML.
No loader default, inferred invariant, separate falsifier, ledger-extraction
specification or later requirement has been inserted into the quoted contract.

## evidence-reference-resolution

FOUND means the named resource or text was actually read. UNREADABLE identifies
a referenced resource whose underlying bytes this audit cannot access. An
ABSENT result would require a bounded search; no direct reference below is
classified absent. These resolutions cover the record's fields, design,
acceptance proofs, origin and rationale, without recursively auditing the
contracts of its dependencies.

All ops paths in this table were read through contents GETs at the pinned
ops commit above. Public paths were read from checkout
`32f54f368a91f50a85c5512d39fb99bcb0593f24`, which matched the locally stored
`origin/main` (0 ahead, 0 behind). This is not a live public-main freshness claim.

| Record reference | Resolution | Provenance and boundary |
| --- | --- | --- |
| `depends_on: W1-T17217` | FOUND | Ops `plan/tasks.d/W1-T17217-resolve-the-original-sweep-fix-dispatch-failed-triple-from-its-source-ru.yaml`, blob `cf6d1447eae6db9c08cda3b2e8dd90cddbf55380`; contents confirm the ID. |
| `depends_on: W1-T17218`, also named in design | FOUND | Ops `plan/tasks.d/W1-T17218-record-the-rule-that-attributes-a-ledger-timestamp-to-the-last-healthy-d.yaml`, blob `1b185f6baa93bf2d42a6f09c5276405dd818328a`; contents confirm the ID and attribution-rule requirement. |
| `docs/forensics/sweep-fix-dispatch-failed.md` in files and all three proofs | FOUND | Public blob `de59a9e85da968c19ae790a814c9f1a2c832c526`; read the page at the public pin. |
| Design's `## Deployed revision attribution rule` | FOUND | Same public page, line 113. The rule uses the latest healthy deploy and treats a later rollback or no prior healthy deploy as unknown. |
| Design's Concrete row identities table and `Attributed deployed revision` column; proof 1 | FOUND | Same page, table introduction at line 134, column at line 136 and attribution section at line 173. |
| `deploy.ok rows read: N` and ledger path; proof 2 | FOUND | Same page, lines 175–183 name the host ledger union and state `deploy.ok rows read: **130**`. This is a document receipt, not this audit's ledger measurement. |
| `ambiguous short revision` and uniqueness rule; proof 3 | FOUND | Same page, lines 190–194 describe `git rev-parse --disambiguate=<to>` plus commit-type checking and the ambiguous outcome; the count-table row is at line 211. |
| Full ledger union, `deploy.ok`, `deploy.unhealthy_rollback` and the step-filtered 799-row extraction | UNREADABLE | The shard specifies these logical inputs without an artifact URL or concrete ledger path. The public page supplies a receipt, but this run denies reads of the host state directory and supplies no raw extraction. Error class: access restriction / unavailable raw evidence. No ledger or archive was opened, no deployment rows were re-counted, and no attribution was recomputed. |
| W1-T4528 (release tags), explicitly not a dependency | FOUND | Public `plan/tasks.d/W1-T4528-a-release-decision-leaves-no-record-in-git.yaml`, blob `681feb255cbaf44f8768fc2c310a7a6fc8e02bc1`. Read the record: it carries `status: blocked` and `retirement: retired`. Its existence does not establish delivered release tags. |
| W1-T15050, the originating task | FOUND | Ops `plan/tasks.d/W1-T15050-name-the-error-shape-and-emit-path-of-sweep-fix-dispatch-failed-before-a.yaml`, blob `f1524ba46e0eebac845ab80a6cffb2aa44f4bdff`; contents confirm the ID and shared forensics path. |
| `https://github.com/craigoley/remudero/pull/22401` | FOUND | Authenticated PR metadata GET: `merged: true`, merged at 2026-12-15T21:56:41Z, head `240153926f7da35e5f6b418f477ea70f38df5ed9`, merge commit `2997bdc093b440c5890a430f7db19d867363cd40`; body carries the exact trailer `Remudero-Task: W1-T15050`. |
| Rationale's head `240153926f7da35e5f6b418f477ea70f38df5ed9` | FOUND | The PR metadata confirms it. Local `git show 240153926f7da35e5f6b418f477ea70f38df5ed9:docs/forensics/sweep-fix-dispatch-failed.md` read blob `59df7ddb148fa428b0b55e5da0d0312ac8ce1ce2`. That page records the 799-row extraction and says the original triple is unidentified. |
| Run `W1-T15050-1797368928951` and origin `followup:W1-T15050-1797368928951:2026-12-15T21:43:06.848Z:0` | UNREADABLE (underlying run/follow-up evidence) | These identifiers and the harvested research text are present in the pinned shard. PR #22401's head branch confirms the run identifier, but neither the run transcript nor the timestamped follow-up event is supplied as a readable artifact. The quote establishes what the catalog declares; it does not independently verify the private event or reconstruct its content. |

The three proof phrases above were located on the public page; this audit does
not judge W1-T17219's execution or certify the historical counts. Its contract
is sourced solely from the pinned ops shard, with the original shard used only
to check history. No private run transcript, host ledger or other host-side
record was used to rebuild it.

## Read-only boundary

`src/lib/ops-catalog-source.ts:127` retains
`export type OpsCatalogApi = (path: string) => Promise<unknown>;`.
Its `defaultOpsCatalogApi` issues `ghJsonAsync(["api", path], ...)` reads.
The source file was inspected and left unchanged; this audit used the
authenticated GitHub connector's GET-only fetch, contents and PR metadata tools.
The only saved changes are this note and the regenerated docs index.

