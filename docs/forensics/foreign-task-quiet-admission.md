# Foreign-task quiet-admission hold

The live cause is indeterminate: the available source and public PR evidence do not identify
the foreign task or the admission decision that held it.

Evidence inspected on 2026-12-16, approximately 13:13–13:15 UTC. Source revision:
`9a2d679c97b00b7b7350db69edb24f926e360122`. The GitHub `branches/main` API returned that
same SHA during this inspection. This is a point-in-time investigation, not a claim about
the deployed daemon's loaded revision or a historical admission window.

## Source and repository mapping

source-level: the mapping is a possible filter, but does not establish the reported hold.
The current source distinguishes repository filtering, quiet hours, PR pressure and repository
maintenance. Their similar language does not make them the same decision.

- `src/cli/commands/daemon.ts:1677` resolves the daemon target from the command arguments and
  checkout context; line 2776 supplies the resulting `target.repo` to dispatch.
- `src/lib/drain.ts:815` compares normalized task and target repository names. An absent name
  on either side bypasses the guard. Lines 912–914 filter a mismatch as `foreign-repo` before
  dependency resolution. This establishes what a mismatched production task record can do;
  the missing task identity and daemon target prevent applying it to this incident.
- `src/cli/commands/daemon.ts:859` defines `daemonTargetCheckoutRoot`: self uses the engine
  checkout; another target uses the configured root's `repos/<repo>` clone. The repository
  decision cache at line 758 is keyed by normalized owner/repository. These definitions
  cannot prove which checkout or worktree a particular live run actually used.
- `src/cli/commands/daemon.ts:2957` supplies quiet hours from `isQuietHours(config.root)`.
  `src/lib/drain.ts:2257` records that hold as `drain.quiet_hours`, returning
  `quiet_hours_deferred`. No marker reading was available here.
- The recon citation at `src/lib/object-reaper.ts:971` still exists in
  `decideRepositoryMaintenance`. Its literal `full GC requires quiet admission` defers
  repository maintenance when a complete survey has a Git failure marker and active lanes
  exceed `policy.maxActiveLanes`, after cadence and disk checks. It does not itself identify
  a held task. The caller supplies lane and queue readings at lines 1203–1204. Neither those
  readings nor a matching maintenance decision row was supplied to this investigation.

Thus source-level mapping neither proves nor rules out a mapping problem for the unknown
task. In particular, the full-GC string is not evidence that GC held implement admission.

## PR-board, credit and background work

pr-board: a read-only GitHub connector request to
`GET /repos/craigoley/remudero/pulls?state=open&per_page=100` returned open PRs, including
[#22515](https://github.com/craigoley/remudero/pull/22515), created at 13:13:19 UTC and
carrying a `run-W1-T16260-...` head. This is a positive control that the public board was
reachable and had recent work. It is not the daemon's admission-time board snapshot. No
foreign-target board was identified, and no board-wide count or threshold verdict is claimed.
The production wiring separately supplies the queue governor and whole-board backoff input
at `src/cli/commands/daemon.ts:2946` and line 2963; a current public board alone cannot
reconstruct their earlier runtime values.

credit: GitHub issue search with `repo:craigoley/remudero is:pr is:merged "W1-T16180"`
returned `total_count: 0`, `incomplete_results: false`. The identical search for
`W1-T16179` returned [#21848](https://github.com/craigoley/remudero/pull/21848), with a
merge timestamp of 2026-12-06T23:16:47Z and the exact task trailer in its body. This
controls search visibility for a known merged task. It does not prove absence of credit:
search indexing is not an exhaustive merged-PR census, branch-derived credit was not
enumerated, and W1-T16180 names this investigation rather than the unidentified foreign
task. No live credit-store, override or target-specific merge-credit reading was available.

background-work: the open PR is evidence of pending PR work, not evidence of a running
worker. No authorized live process census, lane occupancy, maintenance survey, job registry
or admission-time ledger extract was available. Active lanes, queue activity, retries and
background jobs therefore remain unknown. Public PR timestamps cannot establish any of them.

## Coverage and absence controls

absence-controls: all absence statements below are bounded to the corpus actually inspected.

| Question | Coverage and positive control | Supported result |
| --- | --- | --- |
| Is the requested report already present at the inspected revision? | Local report path absent; `docs/forensics/README.md` exists; live main SHA matched local HEAD. | The four report greps cannot already pass at that revision. |
| Is a task-record filename available locally? | Enumerated 5,350 YAML files in `plan/tasks.d/`; W1-T2860 is present as a directory-enumeration control; no W1-T16180 filename. | No matching local filename; not an absence claim about the host-side catalog. |
| Is this investigation found in merged public PR search? | Zero search hits; same query shape returns merged #21848 for W1-T16179. | No indexed hit in that repository at read time; not proof of no merge or credit. |
| Was the public open board observable? | Open-PR endpoint returned #22515 with a recent creation timestamp. | Some pending public PR work was visible; no inference about another repository or historical WIP pressure. |
| Were live admission or background rows absent? | No ledger corpus was opened: the host state path is denied by this worker's permission profile. No archive counts, newest-row timestamp or positive control can be established. | Unavailable, never zero; no live absence claim. |

The supplied task contract is the acceptance authority for this report; its host-side record
was not opened. No private catalog fields, credentials or runtime payloads are reproduced.
The supplied contract cites no implementation lines; the recon's line 971 was rechecked above.
Source evidence covers this one revision only. Public API observations cover their read times
only. The incident's task id, repository and decision timestamp remain unspecified, so even
the newest public observation cannot establish coverage of the incident window.

## Supported disposition

conclusion: indeterminate. A repository mismatch could yield `foreign-repo`; quiet hours,
PR pressure and full-GC maintenance have distinct producers and reasons. None can be selected
as the live cause without the foreign task's identity and a matching admission decision.
The permitted evidence supports retaining those alternatives, not changing admission policy.
