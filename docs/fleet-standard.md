# The fleet standard

What every repository that Remudero manages must have. It is for whoever adds a repository, changes
its settings, or gets a notice that one has a gap.

Core checks it once a day, and at once when `.remudero/daemon-instances.yaml` changes. A new
repository is covered from the moment it has a row there. Gaps go into one notice, which closes by
itself. The check only reads. It never holds a pull request, a build or a merge.

When a repository cannot be read, or the notice cannot be raised, core tries again within the hour.
What GitHub does not show, such as a hidden setting or the app behind a required check, is reported
as unknown. It is never a gap.

The list in the code is `FLEET_STANDARD_POINTS` in `src/lib/fleet-standard.ts`. A test keeps this
page and that list equal.

## The points core checks

| Point | What must be true | Where to fix it |
|---|---|---|
| `required-ci` | The default branch requires at least one CI check. | Settings, branch rules |
| `required-review` | It requires `remudero-review`. A repository in shadow gets this just before it goes live. | Settings, branch rules |
| `ci-source` | Each required CI check is accepted from one app only (GitHub Actions or Vercel). | Settings, branch rules |
| `review-source` | `remudero-review` is accepted only from the fleet's GitHub App. | Settings, branch rules |
| `auto-merge` | Auto-merge is on. | Settings, General |
| `branch-cleanup` | A merged branch is deleted. | Settings, General |
| `squash-message` | A squash merge keeps the commit messages. Task credit is read from them. | Settings, General |
| `secret-scan` | Secret scanning is on. | Settings, Security |
| `push-protection` | A push that holds a secret is blocked. | Settings, Security |
| `security-updates` | Dependabot security updates are on. | Settings, Security |
| `code-scan` | CodeQL scans the default branch on a schedule, workflow files included. | `codeql.yml` |
| `dependency-scan` | OSV-Scanner scans the default branch on a schedule. | `osv-scanner.yml` |
| `dependency-updates` | Dependabot updates the packages and GitHub Actions. | `.github/dependabot.yml` |
| `pinned-actions` | Each action is pinned to a full commit, and each container image to a version or digest. | Workflow files |
| `time-limits` | Each job has `timeout-minutes`. | Workflow files |
| `fork-check` | A job that may write or names a secret other than `GITHUB_TOKEN`, and checks out pull request code, has a step checking its origin when triggered by `workflow_dispatch`, `repository_dispatch`, `workflow_run`, `schedule` or `pull_request_target`. A job's `if:` does not count; `pull_request` alone and `issue_comment` are excluded. | Workflow files |
| `live-check` | `live-check.yml` tests the live site on a schedule and opens one issue when it fails. | `live-check.yml` |
| `build-skip` | A repository with a live site has core's `scripts/skip-vercel-build.sh`, and `vercel.json` runs it as `ignoreCommand`. | The repository |
| `agent-rules` | There is a `CLAUDE.md` or `AGENTS.md`. | The repository |
| `plan` | There is a plan: `plan/tasks.yaml` or `plan/tasks.d`. | The repository |
| `test-folders` | Core knows the test folders. Without them a proof cannot run. | `contracts/target-profiles.json` in core |
| `exceptions-file` | The exceptions file can be read, and gives a known point and a reason for each entry. | `.remudero/fleet-standard.yaml` |

The fleet cannot change settings or push workflow files. A person or a Claude Code session does that.

## Set up a new repository

`rmd project init <repo> --live-url <address> --write <checkout>` writes the workflow files and
prints the commands for the settings. Add `--private` for a private repository. It reads the same
list as the daily check, so what it sets up passes, and it names the points that are left for you:
the agent rules, the plan and the test folders.

## Skip a Vercel build that changes nothing

Vercel bills every build. `scripts/skip-vercel-build.sh` skips a commit that changes only `plan/`, `docs/`, `.github/`,
`.remudero/` or a Markdown file in the root folder. A skipped build is free, and its `Vercel` check still passes. Whenever
the script cannot tell what changed, Vercel builds.

- **The text is the same everywhere.** `rmd project init` writes it, and `SKIP_BUILD_SCRIPT` in
  `src/lib/fleet-standard.ts` holds it. Change it there first, then in each repository.
- **A site that is built from one of these places** must not skip it. Give that repository a script of its own and an
  exception for `build-skip` that says why.
- **A new branch** has no deployment to compare with, so its first commit always builds.
- **A setting that changed on Vercel** needs a redeploy of the same commit. That always builds.
- **Never turn off a branch's deployments** where `Vercel` is a required check. The check would never arrive.

## Keep a difference on purpose

Write the point and the reason in `.remudero/fleet-standard.yaml` of the repository that differs:

```yaml
exceptions:
  live-check: "There is no live site."
```

An exception for a scan, a secret check or a required check loosens security. It needs the
operator's explicit yes first.

## What core does not check

These need judgment, or GitHub does not show them. Check them when a repository joins.

- **Public or private decides how often things run.** Actions minutes are free in a public
  repository, so it scans every pull request and tests the live site hourly. In a private one they
  are billed, so it scans once a day and before a merge only when dependencies or workflows change.
  Its live check runs once a day.
- **A new push cancels the older CI run** of the same pull request.
- **A required check has no path filter.** GitHub waits forever for a check that never starts.
- **A branch may be behind `main`** when it merges. The up-to-date rule only repeats CI.
- **The fleet is the one reviewer that decides.** Any other AI review only comments, and no other
  workflow merges the fleet's pull requests.
- **No workflow pushes to a pull request.** GitHub holds every check on such a commit until someone
  approves the run. A review bot comments, and a workflow uploads what it generates.
- **Dependabot groups minor and patch updates** and opens at most five pull requests. They merge
  after the required checks. A major version waits for a person. A repository may also send a
  runtime dependency to review when a green check cannot show that it broke.
- **Vercel builds on the Basic machine.** A new project starts on Standard, so change it. Basic
  costs half as much a minute, and a build is billed in whole minutes. It saves nothing on a build that takes over a minute
  there and under one on Standard.
- **Improvement runs by itself.** A registered repository gets the daily flow, CI-friction and
  issue checks in shadow, and the repeated-fault watch, from core. The retro and the field trials
  run once for the fleet. No repository sets these up.
