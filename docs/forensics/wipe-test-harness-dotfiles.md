# Do harness dotfiles make wipe-test trees appear dirty?

The observed dotfiles do not establish harness contamination: the candidate root files are tracked and unchanged, while the surviving sandbox's dirt consists of generated task records.

Measured on 2026-12-20 at `5097ff34ad076f83ce04601dea84d77bfeefd043` in the
linked worker checkout. The locally stored `origin/main` was
`3d03cdcb339c68b1c48d15e91cb8f43276928866`: this checkout was one commit behind,
zero ahead. That commit changes two plan decision records, outside the surfaces below.
No fetch, reset, worktree creation, live pair dispatch, or Git metadata write was run
for this investigation. Git reads used `--no-optional-locks` for the status controls.

The supplied task contract has no file:line premises; its named modules and symbols
were re-read at this HEAD. Its three report headings were all absent at local
`origin/main`, where this report path did not exist. The earlier
[worker HOME audit](worker-home.md#root-dotfiles) corroborates the tracked-file
classification, but does not measure wipe-test arm contamination.

## Candidate inventory

`git ls-tree -l HEAD -- <paths>` and filesystem metadata agree on the following
regular files. All ten empty files have blob
`e69de29bb2d1d6434b8b29ae775ad8c2e48c5391`; `.idea` and `.vscode` are files,
not directories. Initial `git status --porcelain=v1 --untracked-files=all` was empty.

| Candidate | Tracked status at measured HEAD | Producer evidence and uncertainty | Effect on measured trees |
| --- | --- | --- | --- |
| `.bash_profile` | Tracked, empty, unchanged | Added by `43bf048c36` (#9286). Current HOME materialization writes a **nonempty** login profile; original root-file writer unknown. | Presence is clean here; a content change would be dirt. No such file is tracked or observed in the sandbox. |
| `.bashrc` | Tracked, empty, unchanged | Same addition; `WORKER_HOME_RC_FILES` produces a separate blank file under worker HOME. Root-copy provenance unknown. | Same Git distinction; matching a HOME filename proves no checkout write. |
| `.profile` | Tracked, empty, unchanged | Same addition; current blank HOME rc producer exists, but does not target this root copy. | Same distinction. |
| `.zshrc` | Tracked, empty, unchanged | Same addition and separate HOME rc producer; root-copy provenance unknown. | Same distinction. |
| `.zprofile` | Tracked, empty, unchanged | Same addition and separate HOME rc producer; root-copy provenance unknown. | Same distinction. |
| `.gitconfig` | Tracked, empty, unchanged | Same addition; current HOME producer grants a symlink to real-HOME Git configuration, not an empty regular checkout file. | Clean here; a real change remains visible. |
| `.gitmodules` | Tracked, empty, unchanged | Same addition; no runtime producer found in the searched repository corpus. | Empty tracked presence is clean; control below demonstrates modified bytes are visible. |
| `.ripgreprc` | Tracked, empty, unchanged | Same addition; no runtime producer found in that corpus or worker HOME plan. | Clean here; unignored changes would remain visible. |
| `.idea`, `.vscode` | Both tracked, empty, unchanged | Same addition; no runtime producer found. Existing ignore rules name directories with trailing `/`. | Those rules do not conceal modifications of these tracked regular files. |
| `.mcp.json` | Tracked, 23 bytes, unchanged | Initially empty in `43bf048c36`; `a7873580bd` (#11747) deliberately wrote valid JSON with `mcpServers: {}`. `test/project-mcp-config.test.ts` consumes it. No runtime writer found. | Repository configuration, clean here; not an ephemeral HOME artifact. |
| `.gitignore` | Tracked, populated, unchanged | Maintained repository rules; read directly for this audit. | Determines untracked visibility, not whether tracked modifications count. |
| Other ordinary root dotfiles | `.dependency-cruiser.cjs`, `.dockerignore`, `.jscpd.json`, `.nvmrc`, `.rgignore` are tracked, populated, unchanged | Repository configuration; individual original authors were not investigated. | No observed dirt; no basis to classify them as harness debris. |

History was read with `git show 43bf048c36 -- <candidates>` and
`git show a7873580bd -- .mcp.json`, not inferred from commit subjects.
The first commit establishes when these files became tracked, not which process
originally created them or whether they contaminated an earlier experiment.

Producer search covered `src/`, `scripts/`, `test/`, `deploy/`, `hooks/`,
`settings/`, and `.github/` at HEAD using literal `.gitmodules`, `.ripgreprc`,
and `.mcp.json` searches. Hits were the generated corpus listing in
`scripts/record-rule-suite-reads.mjs` and three tests mentioning `.mcp.json`;
none was a runtime writer. A positive control in the same source corpus finds
`WORKER_HOME_RC_FILES` and the materialization loop. This establishes only absence
of a discovered in-repository producer; an external provisioner remains possible.

Other observed paths:

| Path | Status and producer evidence | Relevance |
| --- | --- | --- |
| `.git` | Untracked Git metadata pointer for this linked worktree; Git worktree creation is explicit in `src/lib/worker.ts`'s `worktreeAdd` / `worktreeAddAsync`. | Git excludes its own metadata from status; not ordinary untracked dirt. |
| `node_modules` | Ignored symlink to the canonical checkout's dependencies. `linkWorktreeNodeModules` / `provisionWorktreeNodeModules` are repository producers; `excludeNodeModulesFromGit` also supplies a fallback exclusion. | Confirmed dependency provisioning artifact, absent from ordinary status. Existing handling suffices. |
| `.agents/`, `.aws/` | Present, untracked empty directories (zero children each), with no matching `check-ignore` rule. No creator established; the `.aws` containment rule protects credentials, it does not create this directory. | Git does not track empty directories, so neither appears in status. Contents added later require a new assessment. |
| `.claude/`, `.codex/`, `.github/`, `.remudero/` | Tracked directory trees. No status entries in the initial checkout census. | Preserve repository settings; directory names alone do not establish ephemeral ownership. |
| Sandbox `plan/tasks.d/wt-sbx-2.yaml` through `wt-sbx-28.yaml` | 27 untracked records. `materializeGeneratedSubject` writes this exact naming scheme with `renderGeneratedSubjectTask`; inspected `wt-sbx-2.yaml` identifies the cadence and matches its record format. The historical writing process was not witnessed. | Confirmed generated-record class, visible dirt in the plan checkout, not dotfiles. No automatic propagation of untracked records to arm trees is shown. |

The sandbox was inspected read-only at
`/home/node/Remudero/repos/remudero-sandbox`, HEAD
`fb4719990f77ca29f13f9a3689ba9291fb830e22`. Its complete status census contained
exactly those 27 records and no dotfiles. `git ls-tree` found none of the candidate
dotfiles there (including `.gitignore`); `git worktree list --porcelain` listed
only the sandbox's main checkout. This is an independent tree with a positive
non-dotfile dirt control, not evidence about retired arm trees.

## Wipe-test dirt path and controls

The relevant trees and data flow at the measured HEAD are:

1. **Engine checkout:** supplies the implementation and learnings. Its tracked
   dotfiles are not copied wholesale into the target sandbox by wipe-test.
2. **Sandbox plan checkout:** `runWipeTestPair` (`src/lib/wipe-test.ts:823`)
   defaults to `remudero-sandbox`. `prepareWipeTestSandbox` (line 743) clones an
   absent checkout, or fetches and hard-resets an existing one to `origin/main`.
   There is no general untracked cleanup: unrelated untracked files can survive
   that reset, although an obstructing path can be removed by a hard reset.
   `materializeGeneratedSubject` (line 736) then writes a local task shard when
   `subject.files` exists. Neither reset nor materialization is a dirt classifier.
3. **Arm worktree:** both calls to `runTaskFn` receive the same plan path,
   `skipGitSync: true`, `noMerge: true`, and the generated sealed subject record
   when present (lines 866–874). The production `runTask` path loads that local
   plan in `src/cli/commands/run-task-verb.ts:4796`, but creates each arm's own
   worktree from `origin/main` through `worktreeAddAsync` (line 6076).
   `skipGitSync` does not mean reuse the plan checkout as the worker's tree;
   `worktreeAddAsync` itself fetches before creating the worktree. Untracked
   sandbox shards are read as task input, not inherited through the Git tree.
4. **Worker HOME:** `spawnWorker` derives its root with `workerHomeDir(config)`
   and a per-spawn sibling with `perRunWorkerHomeDir` (`src/lib/worker.ts:2896`).
   `workerHomeDir` (`src/lib/config.ts:317`) takes `workerHomeRoot`, a matching
   `RMD_WORKER_HOME_DIR` mapping, or the instance-root default. The production
   Codex and Claude branches materialize that resolved HOME (worker lines 3379
   and 3788). `workerHomePlan` roots rc paths there, and
   `materializeWorkerHome` (`src/lib/worker-home.ts:859`) checks
   `gitWorkTreeAncestor` **before writing**. A HOME inside a clone or linked
   worktree is refused. This explains the current producer, not historical root
   files whose creator is unknown.
5. **Dirt consumers:** `worktreeHasUncommittedChanges`
   (`src/run-task.ts:32377`) and `commitWorkerEdits` (line 31882) read status
   with all untracked files in the worker's worktree. The latter separates
   declared edits from undeclared paths; it does not classify a dotfile as
   harmless by name. The fix reader `captureWorktreeSnapshotViaGit` (line 7730)
   reads status, `diff HEAD`, and hashes `ls-files --others --exclude-standard`
   bytes. `foreignTreeStandDownReason` (`src/lib/worker.ts:7785`), used by the
   fix command, distinguishes dirt at birth and pre-turn drift. These consumers
   can see an actual unignored dotfile in **their own** tree. They do not establish
   that the surviving sandbox's dirt reached a historical arm.

Controls executed before adding this report, using reversible filesystem writes
and read-only Git commands:

| Control | Observation | What it establishes |
| --- | --- | --- |
| Baseline negative | Full status empty despite all tracked candidates being present. | Mere presence of tracked dotfiles does not dirty this tree. |
| Tracked positive | Temporarily write `# W1-T15099 control` into `.gitmodules`; status reports ` M .gitmodules`. | The query sees a changed tracked dotfile. |
| Untracked positive | Create `.wipe-test-harness-dotfiles-control`; status reports `?? .wipe-test-harness-dotfiles-control`. | Unignored new dotfiles are visible. This synthetic file is a control, not provenance evidence. |
| Ignored negative | Create `.rmd-w1-t15099-fixture-control/.bashrc`; ordinary status omits it. `check-ignore -v` names `.gitignore:93:/.rmd-*-fixture-*/`. | The existing specific fixture rule excludes its contents. |
| Placement negative | Call real `materializeWorkerHome` with a new HOME beneath this linked checkout. It throws `WorkerHomePlacementError`; target remains absent. | Current HOME provisioning refuses this contamination path before writing. |
| Placement positive | Call the same function with a private `/tmp/w1-t15099-controls-*/home` and an empty private real-HOME target. Blank rc files and a nonempty cleanup profile materialize. | Placement refusal is not a broken or inert producer. |
| Restoration negative | Restore original `.gitmodules` bytes, remove only the control files and private scratch, then re-read full status: empty. | Controls left no checkout dirt. |
| Independent tree positive | Sandbox status reports the 27 generated shards while its candidate-dotfile status is empty. | The sandbox query saw actual dirt; the dotfile zero is scoped to this surviving tree. |

Reproduce the Git controls with
`git --no-optional-locks status --porcelain=v1 --untracked-files=all` before,
during, and after each temporary write; use
`git --no-optional-locks check-ignore -v -- <control-path>` for the ignored case.
Always preserve original bytes and remove only newly created controls in a
`finally` block. No Git index or reference mutation is needed.

Existing behavioral checks were also run with the repository's setup preload:

```sh
node scripts/native-test-run.mjs --test --test-reporter=tap --import tsx \
  --import ./test/setup/tmp-hygiene.ts \
  --test-name-pattern='materializeWorkerHome: (refuses a worker home inside|a worker home OUTSIDE)' \
  test/worker-home.test.ts
```

Result: `# tests 3`, `# pass 3`, `# fail 0`. The three titles cover refusal
inside a clone, refusal inside a linked worktree, and successful materialization
outside Git. These preserve existing behavior; the new acceptance evidence is
this report, not a claim that the placement guard was introduced here.

## Classification and recommendation

No new ignore entry is justified by this measurement. Retain the existing narrow
dependency and temporary-fixture exclusions for confirmed generated artifacts.
Actual worker HOME outputs belong outside Git trees, where they need no repository
ignore rule. Do not blanket-ignore root dotfiles, shell rc names, `.gitmodules`,
or `.mcp.json`; that would hide future untracked configuration or misplaced HOME
output, and cannot fix already tracked modifications. Preserve the tracked files
and legitimate configuration pending any separately authorized cleanup.

The generated sandbox shards explain its observed dirt but are functional local
task input. This report does not recommend ignoring or deleting `plan/tasks.d/`.
The empty `.agents/` and `.aws/` directories need no ignore entry; their producer
remains unresolved. Neither a dotfile name nor its inclusion in #9286 proves
harness ownership of the committed root copies.

QUESTION: Did an external provisioner write root dotfiles into a historical wipe-test arm?
CURRENT_ASSUMPTION: Unknown; repository history and the sole surviving sandbox do not establish that event, so no historical failure is attributed to dotfiles.
IMPACT_IF_WRONG: med

The source and controls show that an unignored dotfile **could** count as dirt if
some producer writes it in a measured arm. No such production event was observed.
There are no registered sandbox arm trees left to inspect, and a live pair would
spend budget, create remote artifacts, and mutate Git. Historical causation stays
unresolved; the observed clean baseline and guarded current producer do not prove
that every past arm was clean.
