# oley-arcade target profile evidence

Measured on 2026-12-22 against `craigoley/oley-arcade` origin/main, resolved
through GitHub's main branch API to commit
`77c67008f4383400a67ca3a9f8bb15618003dc33`. All target evidence below uses that
same commit. The local checkout is Remudero, whose HEAD and local origin/main
both resolve to `5d8d53a7ece4ff4790b9611a48847d4bdeb0b088`.

## suite roots and runner

Physical suite root path: ABSENT. Test runner: ABSENT.

The [complete recursive target tree](https://api.github.com/repos/craigoley/oley-arcade/git/trees/f76ce27d32c78bf4e6cc356fb1646654020b13dc?recursive=1)
has `truncated: false`, 68 entries: 58 files and 10 directories. Its directories
are `.github/`, `.github/workflows/`, `app/`, `app/icon-192/`, `app/icon-512/`,
`components/`, `lib/`, `plan/`, `plan/tasks.d/` and `public/`. There are no
`test/`, `tests/` or `__tests__/` directories, test/spec files, or test-runner
configuration files. The tree includes `package.json` and `ci.yml` with the
blob SHAs recorded below, providing positive controls for this census.
`plan/tasks.d/OLEYARCADE-T5-vitest-suite-and-ci-test-gate.yaml` is a task record,
not an installed suite or runner.

Test script: ABSENT. Test-runner dependency: ABSENT. CI test command: ABSENT.
The package declares neither a test script nor a test-runner dependency;
`ci.yml` lines 9–12 explicitly explain that the test step is omitted because
there is no test script. No runner is inferred from the presence of Node.
Remudero's `contracts/target-profiles.json` at the local origin/main SHA above
also has no `oley-arcade` row or registered suite root/runner.

## package.json scripts

Source: [package.json](https://github.com/craigoley/oley-arcade/blob/77c67008f4383400a67ca3a9f8bb15618003dc33/package.json#L10-L16),
blob `0ce58549feb2c6b7eb30dd30c8c0a6901d0327ac`. These are all five scripts,
in declaration order:

| Script | Exact command |
| --- | --- |
| `build` | `next build` |
| `dev` | `next dev` |
| `lint` | `eslint` |
| `start` | `next start` |
| `lint:fix` | `eslint --fix` |

The package declares Node `24.x` and `packageManager: pnpm@10.34.4`.

## CI declaration: every ci.yml run line

Source: [.github/workflows/ci.yml](https://github.com/craigoley/oley-arcade/blob/77c67008f4383400a67ca3a9f8bb15618003dc33/.github/workflows/ci.yml),
blob `f6b85b1834b00e309415a9477cce9b5e9d0974cd`. These are all four `run:`
lines, in execution order, in the `verify` job on `ubuntu-latest`:

| Source line | Step | Exact run line |
| --- | --- | --- |
| 60 | Install dependencies | `run: pnpm install --frozen-lockfile` |
| 63 | Typecheck | `run: npx tsc --noEmit` |
| 68 | Lint | `run: pnpm lint` |
| 71 | Build | `run: pnpm build` |

The workflow triggers on pushes to main and pull requests targeting main.
Before these commands, it uses checkout, pnpm/action-setup (version from the
packageManager declaration), and setup-node (Node 24, pnpm cache).

## Tools required under node_modules/.bin

These are declared command requirements, not a measurement of an installed
target node_modules directory.

| Command(s) | Required local executable | Declared provider |
| --- | --- | --- |
| `next build`, `next dev`, `next start` (including CI `pnpm build`) | `node_modules/.bin/next` | dependency `next: 16.5.3` |
| `eslint`, `eslint --fix` (including CI `pnpm lint`) | `node_modules/.bin/eslint` | devDependency `eslint: ^9.39.4` |
| CI `npx tsc --noEmit` | `node_modules/.bin/tsc` | devDependency `typescript: ^6` |
| CI `pnpm install --frozen-lockfile` | ABSENT (no pre-existing local executable required) | pnpm supplied by pnpm/action-setup |

`pnpm` is the external package manager; `npx` is supplied with npm in the Node
toolchain. Neither is declared as a target dependency providing a local binary.
Required local test-runner executable: ABSENT.
