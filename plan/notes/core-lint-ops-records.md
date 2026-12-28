# Ops core-lint and changed records

## Exact entrypoint and invocation

The ops entrypoint named by `OPS_RECORD_LINT` is
`scripts/core-lint-changed-records.mts`, resolved inside the
`craigoley/remudero-ops` checkout, not inside the core harness checkout.
The caller is `src/lib/ci-project-preflight.ts`: line 15 defines the path,
lines 48–53 resolve it and require read access, and lines 123–145 implement
the `project:core-lint-changed-records` step (named at line 130).

The script is missing from this repository at base
`638e94f916dd46c54ed9e978438262e4f605dd1a` and at locally stored
`origin/main` (`54518ae3d0a0bb198ab7be23a5ef4d46d7da2279`).
`git ls-tree <ref> scripts/core-lint-changed-records.mts src/lib/ci-project-preflight.ts`
lists only the caller at both refs, with the same caller blob
`adcbf056db822a232bfa351b716a0956edd5ac7f`. The following describes the
verified caller contract; the missing script's internal lint rules, additional
roots, and treatment of record contents cannot be inferred from it.

Let `OPS_ROOT` be the absolute ops checkout root and `CORE_ROOT` the absolute
installed harness root. The caller launches `process.execPath` (its running
Node executable) with this exact argument vector:

```text
["--import", "tsx", "<OPS_ROOT>/scripts/core-lint-changed-records.mts", ...absoluteChangedRecordPaths]
```

The working directory is `CORE_ROOT`; the supplied environment entries are
`CORE_ROOT=<harnessRoot>` and `OPS_ROOT=<opsRoot>`. A shell representation of
that invocation, from the harness root, is:

```sh
CORE_ROOT="$CORE_ROOT" OPS_ROOT="$OPS_ROOT" "$NODE" --import tsx "$OPS_ROOT/scripts/core-lint-changed-records.mts" "${records[@]}"
```

Here `NODE` denotes `process.execPath` and `records` contains the absolute
changed record paths as separate arguments. These two checkout roots are the
lint roots supplied by the caller; the absent script's interpretation of them
has not been verified.

The caller selects records by running the following Git argument vector in
the ops checkout (lines 132–137):

```text
["diff", "--name-only", "--diff-filter=AM", "-z", "--end-of-options", "<from>..<to>", "--", "plan/tasks.d/*.yaml", "plan/tasks.d/*.yml"]
```

The default range is `origin/main..HEAD`; an explicit `deps.range` supplies
`from` and `to` instead. Selection uses the default catalog layout, rather
than an ops checkout's layout override. Only added and modified records
matching those pathspecs are selected; deletions are excluded. The caller
splits the NUL-delimited output, removes empty entries, joins each relative
path to the ops root, and appends the resulting paths directly to the Node
arguments. It does not pass record contents or pipe them on stdin. Empty
diff output skips the lint step entirely.

`runProjectPreflight` runs commit policy steps before this lint step and
includes its result in the overall success check (lines 157–166). A failed
lint result fails preflight; Git or invocation exceptions also produce a
failed lint step. A missing/unreadable script makes profile resolution
unavailable before this step can run (lines 51–52, 103–104).

## Base-run result

A read-only core-lint run at
`638e94f916dd46c54ed9e978438262e4f605dd1a` could not be completed because
the entrypoint is absent from that core repository tree. The direct check
`git show 638e94f916dd46c54ed9e978438262e4f605dd1a:scripts/core-lint-changed-records.mts`
exited 128 with:

```text
fatal: path 'scripts/core-lint-changed-records.mts' does not exist in '638e94f916dd46c54ed9e978438262e4f605dd1a'
```

The caller at that commit resolves the script from a separate ops checkout;
the script and ops catalog at that revision were not available in this
checkout. No base lint was executed and no violations were measured. This is
an unavailable run, not a clean lint result.
