# oley-arcade target profile evidence

Reverified on 2026-12-22 against `craigoley/oley-arcade` origin/main, resolved
through [GitHub's main branch API](https://api.github.com/repos/craigoley/oley-arcade/branches/main) to commit
`77c67008f4383400a67ca3a9f8bb15618003dc33`. All target evidence below uses that
same commit. The branch, recursive tree, package.json and ci.yml reads succeeded
through the GitHub connector. The source census and declaration inventories are
included below so they can also be reviewed without another remote read.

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
Remudero's `contracts/target-profiles.json` at local origin/main
`af1548c0619914d7afb913781bbce79391159995`
also has no `oley-arcade` row or registered suite root/runner.

### Complete source path census

The recursive tree response above contains exactly these 68 paths, in API order;
a trailing slash denotes one of its 10 directory entries. All other entries are
files. This includes application sources as a positive control, rather than
only a filtered search for test names.

```text
.github/
.github/dependabot.yml
.github/workflows/
.github/workflows/ci.yml
.github/workflows/claude-review.yml
.github/workflows/codeql.yml
.github/workflows/dependabot-auto-merge.yml
.github/workflows/dependency-review.yml
.github/workflows/osv-scanner.yml
.gitignore
README.md
SECURITY.md
app/
app/apple-icon.tsx
app/globals.css
app/icon-192/
app/icon-192/route.tsx
app/icon-512/
app/icon-512/route.tsx
app/icon.tsx
app/layout.tsx
app/manifest.ts
app/opengraph-image.tsx
app/page.tsx
app/robots.ts
app/sitemap.ts
components.json
components/
components/footer.tsx
components/game-card.tsx
components/game-carousel.tsx
components/hero-section.tsx
components/navbar.tsx
components/theme-provider.tsx
eslint.config.mjs
lib/
lib/gamepad-icon.tsx
next-env.d.ts
next.config.ts
package.json
plan/
plan/tasks.d/
plan/tasks.d/OLEYARCADE-T1-navbar-mobile-menu-disclosure-a11y.yaml
plan/tasks.d/OLEYARCADE-T10-delete-unused-v0-placeholder-user.yaml
plan/tasks.d/OLEYARCADE-T11-rename-v0-package-name.yaml
plan/tasks.d/OLEYARCADE-T12-delete-dead-cn-helper-and-deps.yaml
plan/tasks.d/OLEYARCADE-T13-carousel-active-page-aria-current.yaml
plan/tasks.d/OLEYARCADE-T14-game-card-play-link-unique-name-new-tab-warning.yaml
plan/tasks.d/OLEYARCADE-T15-carousel-region-roledescription-live-slides.yaml
plan/tasks.d/OLEYARCADE-T16-globals-css-prefers-reduced-motion.yaml
plan/tasks.d/OLEYARCADE-T17-hero-reduced-motion-bounce-fade-scroll.yaml
plan/tasks.d/OLEYARCADE-T18-game-card-hover-motion-safe.yaml
plan/tasks.d/OLEYARCADE-T2-hero-scroll-button-focus-visible.yaml
plan/tasks.d/OLEYARCADE-T3-remove-unused-v0-scaffold-dependencies.yaml
plan/tasks.d/OLEYARCADE-T4-pin-next-themes-version.yaml
plan/tasks.d/OLEYARCADE-T5-vitest-suite-and-ci-test-gate.yaml
plan/tasks.d/OLEYARCADE-T6-remove-v0-debug-console-logs-game-card.yaml
plan/tasks.d/OLEYARCADE-T7-delete-dead-styles-globals-css.yaml
plan/tasks.d/OLEYARCADE-T8-delete-unused-v0-placeholder-assets.yaml
plan/tasks.d/OLEYARCADE-T9-delete-unused-v0-placeholder-logo.yaml
plan/tasks.yaml
pnpm-lock.yaml
postcss.config.mjs
public/
public/icon.svg
public/placeholder.svg
tailwind.config.ts
tsconfig.json
```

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

The complete dependency declarations from the same package blob are reproduced
here to make the absence of a declared test runner inspectable:

```json
{
  "dependencies": {
    "lucide-react": "^1.94.0",
    "next": "16.5.3",
    "next-themes": "0.4.6",
    "react": "19.3.1",
    "react-dom": "19.3.1",
    "tailwindcss-animate": "^1.0.7"
  },
  "devDependencies": {
    "@tailwindcss/postcss": "^4.3.5",
    "@types/node": "^26",
    "@types/react": "19.3.4",
    "@types/react-dom": "19.3.0",
    "eslint": "^9.39.4",
    "eslint-config-next": "^16.5.3",
    "postcss": "^8.5.35",
    "tailwindcss": "^4.3.5",
    "typescript": "^6"
  }
}
```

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

The same workflow's lines 9–12 state:

```yaml
# Adapted from the v0-word-archipelago sibling ci.yml. One deliberate divergence:
#   - NO test step: oley-arcade has no `test` script in package.json. A fabricated
#     green test is worse than none, so the test gate is dropped (add it here when a
#     real suite exists).
```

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
