# Record whether the primary checkout can fast-forward to the observed origin main head

`primary-main-fast-forward-check` · 2026-12-28 20:54 UTC

**Result: eligible and safe at the time of inspection.** The primary checkout
at `/home/node/Remudero/repos/remudero` was on `main` with a clean working tree.
Its HEAD was an ancestor of the observed target, with zero local-only commits
and 302 target-only commits.

| Evidence | Observed result |
| --- | --- |
| Primary HEAD | `2f57ada656e1f652a6d9ad8796f7f03f359348cd` |
| Local `refs/remotes/origin/main` | `4909ce1149399b5480e5f9b6440ddb49640b3548` |
| `git ls-remote` for `refs/heads/main` at `origin` (`https://github.com/craigoley/remudero.git`) | Advertised the same target SHA |
| `git --no-optional-locks status --porcelain=v2 --branch --untracked-files=all --ignore-submodules=none` in the primary checkout | Reported `main` tracking `origin/main`, `# branch.ab +0 -302`, and no staged, unstaged, or untracked entries |
| `git merge-base --is-ancestor <primary-head> <target>` using the SHAs above | Exit status `0`. The merge base was the primary HEAD. |
| `git rev-list --left-right --count <primary-head>...<target>` | `0 302` |

A separate comparison found zero exact or path-prefix overlaps between ignored
untracked paths in the primary checkout and changed paths present in the target.
The inspection used read-only commands. The result applies to the two recorded
commits and the working-tree state observed during the check.
