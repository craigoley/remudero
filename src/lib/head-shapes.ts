/**
 * The branch, subject and path shapes that say what kind of pull request head this is.
 *
 * They stand alone because `scripts/head-identity-gate.mjs` asks them on every push. Read from run-task.ts, sweep.ts and
 * dep-review.ts they loaded the whole program: about 3 s a push, and twice that for a push to an existing branch.
 * Those modules export the same names from here, so this file imports none of them.
 */
import { readFileSync } from "node:fs";

export const RUN_BRANCH_FILED_FORM = "run-<taskId>-<epochMs>";

export const RUN_BRANCH_UNFILED_FORM = "run-unfiled-<epochMs>";

/** {@link RUN_BRANCH_UNFILED_FORM} as a matchable shape (a real epoch-ms literal in place of the
 *  placeholder) — the one `scripts/head-identity-gate.mjs` tests a real head ref against. */
export const RUN_BRANCH_UNFILED_RE = /^run-unfiled-\d+$/;

/** A GARDENER'S OWN HEAD: `gardenCheckout` names every garden PR's branch `<gardener>-garden-<epochMs>`,
 *  and `scripts/head-identity-gate.mjs` admits exactly this shape. A garden PR tends the repo on a
 *  schedule and builds no filed task, and it is not a fleet run either — so it has its own form rather
 *  than borrowing {@link RUN_BRANCH_UNFILED_FORM}, which the sweep treats as a fleet worker's. Only the
 *  registered gardeners match, so an arbitrary `*-garden-*` branch is not admitted. */
export const GARDEN_NAMES = ["knowledge", "plan", "backlog", "gate", "test", "config", "export", "ci-friction", "selector-shadow", "machine-judge", "host-resource", "flow", "flow-remedy", "fix-lane", "scout", "review-replay", "queue-judge", "redesign", "model-adoption"] as const;
// Papercuts needs a scratch checkout but publishes only through the shared task-file landing.
export type GardenName = (typeof GARDEN_NAMES)[number] | "papercuts" | "efficiency";
export const GARDEN_BRANCH_FORM = "<gardener>-garden-<epochMs>";
export const GARDEN_BRANCH_RE = new RegExp(`^(?:${GARDEN_NAMES.join("|")})-garden-\\d+$`);

/**
 * Is `head` ANY dispatched run's own branch, `run-<taskId>-<epochMs>`? TASK-AGNOSTIC, unlike status.ts's `ownsBranch`/`isBareRunBranch`, which ask "does this head
 * claim THIS task".
 * W1-T385: it is the only authorship signal the review path holds; `runReview` derives `humanAuthored` (see {@link "./lib/review.js".RubricPrMeta.humanAuthored}) as
 * "a head ref exists AND is not this shape". Absent head ⇒ `false`, so that consumer fails CLOSED.
 * `fixHeadAcceptable` calls this, so the shape has ONE home.
 */
export function isDispatchedRunBranch(head: string | undefined): boolean {
  return head !== undefined && /^run-.+-\d+$/.test(head);
}

/** Filing-family subjects are citations ABOUT a task (minting it, triaging it, renumbering it),
 *  never evidence its implementation merged. This one boundary is the failing-split classifier's
 *  whole judgment surface — moving it swung the recon's count 47 → 156 → 167
 *  (docs/research/recon-open-failing-composition.md) — which is why the printed summary names the rule
 *  and not just the counts. Includes both the current conventional-commit filing subjects
 *  (`chore(plan)`/`fix(plan)`/`chore(triage)`/`chore(feedback)`/`docs(plan)`) AND the older bare `plan:`/
 *  `docs:`/`chore:` convention this repo used before them (W1-T1078) — without the bare forms,
 *  filing commits predating the scoped convention read as implementation evidence. */
export const LINT_FILING_SUBJECT_RE =
  /^(?:chore\(plan\)|fix\(plan\)|chore\(triage\)|chore\(feedback\)|docs\(plan\)|plan:|docs:|chore:)/i;

/** Path shapes this repository already treats as non-implementing — documentation and plan
 *  surfaces, never source (W1-T3706). ONE exported list so `scripts/head-identity-gate.mjs`'s
 *  diff-shaped admitted form matches these paths without re-spelling them per caller, the same
 *  discipline {@link LINT_FILING_SUBJECT_RE} already holds for the subject-shaped form it sits
 *  beside: `*.md` at any depth, plus everything under `plan/`, `docs/` or the learnings directory. */
export const NON_CODE_PATH_PATTERNS: RegExp[] = [/\.md$/i, /^plan\//, /^docs\//, /^learnings\//];

/** Is `path` a non-code (documentation/plan) path per {@link NON_CODE_PATH_PATTERNS}? A path
 *  matching NONE of the patterns is code (or at least not provably non-code), and the caller
 *  must treat that as refusing the whole head — see the gate's own `isNonCodeHead`. */
export function isNonCodePath(path: string): boolean {
  return NON_CODE_PATH_PATTERNS.some((re) => re.test(path));
}

/**
 * Files a genuine dependency bump may touch: this repo's configured ecosystems
 * (npm root manifest/lockfile; github-actions workflow files, which carry the
 * pinned SHA + version comment the actions-ecosystem bump edits in place — design
 * note "the grouped-actions workflow files per the fleet grouping") plus common
 * lockfiles for ecosystems this lane may later cover. A diff touching anything
 * else is not a dependency bump — it is source change riding along with one.
 */
const MANIFEST_PATTERNS: RegExp[] = [
  /^package\.json$/,
  /^package-lock\.json$/,
  /^npm-shrinkwrap\.json$/,
  /^yarn\.lock$/,
  /^pnpm-lock\.yaml$/,
  /^Gemfile$/,
  /^Gemfile\.lock$/,
  /^go\.mod$/,
  /^go\.sum$/,
  /^Cargo\.toml$/,
  /^Cargo\.lock$/,
  /^requirements(-[\w.]+)?\.txt$/,
  /^\.github\/workflows\/[^/]+\.ya?ml$/,
];

/**
 * The repository's own declaration of which NESTED manifests are real: the root `package.json`'s
 * `workspaces` globs. Reading it is why this predicate needs no hand-maintained directory list and
 * cannot go stale when a workspace is added or removed — the build notices first.
 *
 * `undefined` when the root manifest cannot be read or declares none. Both mean the same thing to
 * {@link isManifestPath}: ROOT PATHS ONLY, which is this lane's behaviour before W1-T3707 and the
 * safe direction when the declaration is unavailable.
 */
export function declaredWorkspaceGlobs(readRootManifest: () => string): string[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readRootManifest());
  } catch (error) {
    // W1-T3707: bind and record the failure instead of erasing it into the same `undefined` an
    // honest "no workspaces declared" root manifest also returns — both degrade to the safe
    // ROOT-ONLY direction (see the doc comment above), but only this one is a defect worth a
    // diagnosing reader's attention, so it is not silenced.
    console.error(
      `dep-review: root manifest unreadable or not valid JSON (${String((error as Error)?.message ?? error)}) — degrading to root-only manifest matching`,
    );
    return undefined;
  }
  const ws = (parsed as { workspaces?: unknown } | null)?.workspaces;
  const globs = Array.isArray(ws) ? ws : Array.isArray((ws as { packages?: unknown })?.packages) ? (ws as { packages: unknown[] }).packages : undefined;
  if (globs === undefined) return undefined;
  const out = globs.filter((g): g is string => typeof g === "string" && g.length > 0);
  return out.length > 0 ? out : undefined;
}

/** Does `dir` sit inside one of the declared workspace globs? Only the `<prefix>/*` and plain
 *  `<dir>` forms npm actually supports are honoured — a glob this does not understand matches
 *  nothing rather than everything, because the failure that matters here is admitting too much. */
function dirIsDeclaredWorkspace(dir: string, globs: readonly string[]): boolean {
  return globs.some((g) => {
    if (g.endsWith("/*")) return dir.startsWith(g.slice(0, -1)) && !dir.slice(g.length - 1).includes("/");
    return dir === g;
  });
}

/**
 * Is `path` a dependency manifest? ONE predicate, shared by this lane and
 * `scripts/head-identity-gate.mjs` — W1-T3707: they used to keep separate lists that disagreed,
 * dep-review refusing `apps/dashboard/package.json` (root-anchored) while the gate admitted
 * `test/fixtures/onboard/repo/package.json` (basename). Each was wrong in the opposite direction.
 *
 * A ROOT path matches the patterns directly. A NESTED npm manifest matches only when its directory
 * is a DECLARED workspace, which is what separates a real workspace from a fixture. Everything
 * else — including a nested manifest with no workspaces declared — is refused.
 */
export function isManifestPath(path: string, readRootManifest?: () => string): boolean {
  if (MANIFEST_PATTERNS.some((re) => re.test(path))) return true;
  const slash = path.lastIndexOf("/");
  if (slash < 0) return false;
  const base = path.slice(slash + 1);
  if (base !== "package.json" && base !== "package-lock.json") return false;
  if (readRootManifest === undefined) return false;
  const globs = declaredWorkspaceGlobs(readRootManifest);
  if (globs === undefined) return false;
  return dirIsDeclaredWorkspace(path.slice(0, slash), globs);
}

/** Dependency declarations outside the npm-workspace manifest predicate. The deploy image is a
 * separately packaged surface: Dependabot edits its package manifests directly, and a Node image
 * bump edits the Dockerfile's `FROM` declaration, which W1-T6064 syncs into `.nvmrc`. Keep these
 * paths explicit rather than widening workspace matching (which would admit fixtures). */
const DEPLOY_DEPENDENCY_DECLARATIONS = new Set([
  "deploy/package.json",
  "deploy/package-lock.json",
  "deploy/Dockerfile",
  "deploy/cloudflared/Dockerfile",
  ".nvmrc",
]);

/** Is `path` safe for a dependency-only PR, using the repository's real root workspace declaration? */
export function isDependencyDeclarationPath(
  path: string,
  readRootManifest: () => string = () => readFileSync("package.json", "utf8"),
): boolean {
  return DEPLOY_DEPENDENCY_DECLARATIONS.has(path) || isManifestPath(path, readRootManifest);
}
