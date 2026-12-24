import { visibleCriteria, type AcceptanceCriterion } from "./plan.js";
import {
  execWhitelistedProofAsync, nameFilteredOutcome, narrowNameFilteredArgs, parseWhitelistedProof,
  preexistingProofHits, PROOF_DIALECT, type AsyncProofSpawner, type CriterionVerdict, type NameFilterResolution, type ProofExecutor,
  type SuiteRegistryTarget, type WhitelistedProof,
} from "./review.js";
import type { BaseProofDir, buildBaseProofDirAsync } from "./check-proof.js";
import { registeredTestRoots } from "./target-profiles.js";
import { BASE_REPRODUCTION_MAX_FILES, baseReproductionFiles } from "./base-reproduction.js";

const SEMANTIC_DOWNGRADE_NOTE = "reviewer judged the proof non-responsive (semantic downgrade)";

type UnmetCriterion = Pick<CriterionVerdict, "proof" | "proof_exec" | "reason" | "holdout"> & {
  criterionIndex?: number;
  met?: boolean;
};

export interface ReproductionTest {
  proof: string;
  title: string;
  files: readonly string[];
  scopedFile?: string;
  /** W1-T18552: the registered repository whose runner and test folder the proof uses; absent means core's own. */
  target?: SuiteRegistryTarget;
}

/** The test files that hold a proof's title, looked up the way the proof's own runner scopes them. */
type ResolveTitle = (title: string, proof: WhitelistedProof) => NameFilterResolution | Promise<NameFilterResolution>;

interface ReproductionCriterion {
  index: number;
  test: ReproductionTest;
  reviewerReason: string;
  needsReviewed: boolean;
  needsBase: boolean;
}

/** A test file's text, or undefined when it cannot be read (it then declares no title). */
export type ReadTestFile = (file: string) => string | undefined | Promise<string | undefined>;

// A node:test declaration with a literal title: test("…"), it('…'), describe(`…`), t.test("…").
// Not global, so the export carries no lastIndex state; declaredTestTitles scans with a global copy.
export const TEST_DECLARATION_RE = /\b(?:test|it|describe|suite)(?:\.(?:only|skip|todo))?\s*\(\s*(?:(["'])((?:\\.|(?!\1)[^\\\n])*)\1|`((?:\\.|[^`\\])*)`)/;
// A grep pattern written as the head of a declaration: `test("T"`, `it('T`, or a bare quoted `"T"`.
export const DECLARATION_PATTERN_RE = /^(?:(?:test|it|describe|suite)(?:\.(?:only|skip|todo))?\s*\(\s*)?(["'`])(.*?)\1?$/s;

/** The titles a test file declares, as node --test reports them. A template title yields its static chunks,
 *  since only those appear verbatim in the rendered name. Comment lines declare nothing. */
export function declaredTestTitles(text: string): string[] {
  const code = text.split("\n").filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line)).join("\n");
  const titles: string[] = [];
  for (const match of code.matchAll(new RegExp(TEST_DECLARATION_RE.source, "g"))) {
    if (match[2] !== undefined) titles.push(match[2].replace(/\\(.)/g, "$1"));
    else titles.push(...match[3]!.split(/\$\{[^}]*\}/).map((chunk) => chunk.replace(/\\(.)/g, "$1")));
  }
  return titles.filter((title) => title.trim().length > 0);
}

/** The test title a `grep:` pattern names, with a declaration head and its quotes removed. */
export function grepPatternTitle(pattern: string): string {
  const wrapped = DECLARATION_PATTERN_RE.exec(pattern.trim());
  return (wrapped ? wrapped[2]! : pattern).trim();
}

async function declaresTitle(readTestFile: ReadTestFile, file: string, title: string): Promise<boolean> {
  const text = await readTestFile(file);
  return text !== undefined && declaredTestTitles(text).some((declared) => declared.includes(title));
}

export async function reproductionCriteria(
  unmet: readonly UnmetCriterion[],
  acceptance: readonly (AcceptanceCriterion & { kind?: string })[],
  resolveTitle: ResolveTitle,
  readTestFile: ReadTestFile,
  target?: SuiteRegistryTarget,
) {
  const indexed = unmet.flatMap((criterion, offset) => {
    const index = criterion.criterionIndex ?? offset + 1;
    return criterion.met ? [] : [{ ...criterion, index, holdout: acceptance[index - 1]?.holdout ?? criterion.holdout }];
  });
  const visible = visibleCriteria(indexed);
  const selected: ReproductionCriterion[] = [];
  const noRunnableProof: number[] = [];
  for (const criterion of visible) {
    if (criterion.proof_exec !== "executed_pass" && criterion.proof_exec !== "executed_stale") continue;
    const found = await reproductionTest(criterion.proof, resolveTitle, readTestFile, target);
    const test = found && target ? { ...found, target } : found;
    if (!test) {
      noRunnableProof.push(criterion.index);
      continue;
    }
    selected.push({
      index: criterion.index, test, reviewerReason: criterion.reason,
      needsReviewed: criterion.reason.includes(SEMANTIC_DOWNGRADE_NOTE),
      needsBase: acceptance[criterion.index - 1]?.kind !== "guard",
    });
  }
  return { selected, noRunnableProof, holdouts: indexed.filter((criterion) => criterion.holdout).map(({ index }) => index) };
}

/** The proof's runnable test, or undefined (no-runnable-proof) when it names no test title a file declares:
 *  a name filter matching nothing would read every leg as fail and hold back a valid fix. */
async function reproductionTest(
  proof: string,
  resolveTitle: ResolveTitle,
  readTestFile: ReadTestFile,
  target: SuiteRegistryTarget | undefined,
): Promise<ReproductionTest | undefined> {
  const parsed = parseWhitelistedProof(proof, target);
  if (parsed?.kind === "test" && PROOF_DIALECT.unitTest.prefixRe.test(proof.trim().replace(/^`+\s*/, ""))) {
    if (!parsed.nameFiltered) {
      const file = parsed.args.at(-1)!;
      if (await readTestFile(file) === undefined) return undefined;
      return { proof, title: parsed.label, files: [file] };
    }
    const resolution = await resolveTitle(parsed.label, parsed);
    if (resolution.status !== "resolved") return { proof, title: parsed.label, files: [] };
    // The review already ran this title through Vitest, which joins describe names to it, so no one line need declare it.
    if (parsed.runner === "vitest") return { proof, title: parsed.label, files: resolution.files };
    const files: string[] = [];
    for (const file of resolution.files) if (await declaresTitle(readTestFile, file, parsed.label)) files.push(file);
    return files.length > 0 ? { proof, title: parsed.label, files } : undefined;
  }
  if (parsed?.kind !== "grep" || parsed.authorSelectedArgv) return undefined;
  const [, , pattern, file] = parsed.args;
  if (!pattern || file === undefined || !file.startsWith("test/")) return undefined;
  const title = grepPatternTitle(pattern);
  const scoped = parseWhitelistedProof(`unit test: ${file}`, target);
  const named = title ? parseWhitelistedProof(`unit test: ${title}`, target) : null;
  if (scoped?.kind !== "test" || scoped.nameFiltered || scoped.runner
    || named === null || named === undefined || named.nameFiltered !== true) return undefined;
  const resolution = await resolveTitle(title, named);
  if (resolution.status !== "resolved" || !resolution.files.includes(file)) return undefined;
  if (!(await declaresTitle(readTestFile, file, title))) return undefined;
  return { proof: `unit test: ${title}`, title, files: [file], scopedFile: file };
}

export type ReproductionLeg = "pass" | "fail" | "unknown" | "not-applicable";
interface ReproductionLegs {
  index: number;
  test: ReproductionTest;
  reviewerReason: string;
  head: Exclude<ReproductionLeg, "not-applicable">;
  reviewed: ReproductionLeg;
  base: ReproductionLeg;
}

/** Use the review's base verdict for completed runs while retaining errors as unknown. */
export async function reproductionLeg(
  proof: WhitelistedProof, cwd: string, run: () => Promise<ReturnType<ProofExecutor>>,
): Promise<Exclude<ReproductionLeg, "not-applicable">> {
  try {
    const outcome = await run();
    return preexistingProofHits(proof, () => outcome, cwd, undefined, true) ? "pass" : "fail";
  } catch {
    return "unknown"; // A runner without a verdict supplies no reproduction evidence.
  }
}

async function runReproductionTest(test: ReproductionTest, cwd: string, spawn: AsyncProofSpawner) {
  const named = parseWhitelistedProof(test.proof, test.target)!;
  return reproductionLeg(named, cwd, async () => {
    if (!test.scopedFile) return execWhitelistedProofAsync(named, cwd, undefined, spawn);
    // Use the single-file setup and tally with the parsed title's literal name filter.
    const scoped = { ...parseWhitelistedProof(`unit test: ${test.scopedFile}`, test.target)!, args: narrowNameFilteredArgs(named.args, [test.scopedFile]) };
    let output = "";
    const result = await execWhitelistedProofAsync(scoped, cwd, undefined, async (...args) => {
      output = await spawn(...args);
      return output;
    });
    if (result !== "pass") return result;
    const verdict = nameFilteredOutcome(output);
    if (verdict === "cannot-load") throw new Error("the scoped proof did not load");
    return verdict;
  });
}

export interface FixReproductionIo {
  git: (cwd: string, args: string[]) => Promise<string>;
  readTree: (cwd: string) => Promise<{ head: string; dirty: boolean }>;
  buildTree: typeof buildBaseProofDirAsync;
  releaseTree: (cwd: string, tree: BaseProofDir | undefined) => void;
  spawn: AsyncProofSpawner;
}

/** `headCheckout` runs the head leg in a detached checkout of `head` rather than the round worktree: the
 *  scope-repair push leaves its held edits uncommitted in the worktree, so only the commit can be measured. */
export async function measureFixReproduction(
  criteria: readonly ReproductionCriterion[],
  cwd: string, head: string, reviewed: string,
  io: FixReproductionIo,
  options: { headCheckout?: boolean } = {},
): Promise<{ baseSha?: string; legs: ReproductionLegs[] }> {
  let baseSha: string | undefined;
  let baseTree: BaseProofDir | undefined;
  let reviewedTree: BaseProofDir | undefined;
  let headTree: BaseProofDir | undefined;
  const checkTree = async () => {
    const tree = await io.readTree(cwd);
    if (tree.head !== head || (tree.dirty && !options.headCheckout)) throw new Error("reproduction requires the clean round head");
  };
  const buildTree = async (revision: string) => {
    try {
      const overlay = (await io.git(cwd, ["diff", "--name-only", "-z", "--no-renames", "--diff-filter=AM",
        revision, head, "--", ...registeredTestRoots()])).split("\0").filter(Boolean);
      return await io.buildTree([], cwd, { revision, overlay });
    } catch {
      return undefined; // The edited test cannot be measured against this revision.
    }
  };
  const run = (test: ReproductionTest, tree: BaseProofDir | undefined) =>
    tree?.baseIsCheckout && tree.baseCheckoutDir ? runReproductionTest(test, tree.baseCheckoutDir, io.spawn) : "unknown";
  const legs: ReproductionLegs[] = criteria.map(({ index, test, reviewerReason, needsReviewed, needsBase }) => ({
    index, test, reviewerReason, head: "unknown", reviewed: needsReviewed ? "unknown" : "not-applicable",
    base: needsBase ? "unknown" : "not-applicable",
  }));
  if (legs.length === 0) return { legs };
  if (criteria.some((criterion) => criterion.needsBase)) {
    try {
      baseSha = (await io.git(cwd, ["merge-base", "origin/main", head])).trim() || undefined;
    } catch {
      // A missing merge base leaves that leg unknown.
    }
  }
  try {
    await checkTree();
    if (options.headCheckout) headTree = await buildTree(head);
    if (criteria.some((criterion) => criterion.needsReviewed)) reviewedTree = await buildTree(reviewed);
    if (baseSha) baseTree = baseSha === reviewed && reviewedTree ? reviewedTree : await buildTree(baseSha);
    for (const leg of legs) {
      await checkTree();
      leg.head = options.headCheckout ? await run(leg.test, headTree) : await runReproductionTest(leg.test, cwd, io.spawn);
      await checkTree();
      if (leg.reviewed !== "not-applicable") leg.reviewed = await run(leg.test, reviewedTree);
      if (leg.base !== "not-applicable") {
        leg.base = baseTree && baseTree === reviewedTree && leg.reviewed !== "not-applicable"
          ? leg.reviewed : await run(leg.test, baseTree);
      }
    }
    await checkTree();
  } catch {
    // A tree that changed during measurement invalidates the observations.
    for (const leg of legs) {
      leg.head = "unknown";
      if (leg.reviewed !== "not-applicable") leg.reviewed = "unknown";
      if (leg.base !== "not-applicable") leg.base = "unknown";
    }
  } finally {
    io.releaseTree(cwd, headTree);
    io.releaseTree(cwd, reviewedTree);
    if (baseTree !== reviewedTree) io.releaseTree(cwd, baseTree);
  }
  return { baseSha, legs };
}

export function decideFixReproduction(legs: readonly ReproductionLegs[]) {
  const criteria = legs.map((criterion) => {
    const { head, reviewed, base } = criterion;
    const state = head === "fail" || reviewed === "pass" || base === "pass" ? "not-reproduced"
      : head === "unknown" || reviewed === "unknown" || base === "unknown" ? "unavailable"
      : "reproduced";
    return { ...criterion, state };
  });
  const state = criteria.length === 0 ? "not-applicable"
    : criteria.some((criterion) => criterion.state === "not-reproduced") ? "not-reproduced"
    : criteria.some((criterion) => criterion.state === "unavailable") ? "unavailable"
    : "reproduced";
  return { state, criteria };
}

export type FixReproductionDecision = ReturnType<typeof decideFixReproduction>;

/** W1-T17241: whether CI's own red can stand in for the reproduction this decision lacks. Each criterion not reproduced
 *  must pass at both heads and not on the merge base: its test still discriminates, and the finding was about another suite. */
export function ciRedMayAnswer(decision: FixReproductionDecision): boolean {
  const missing = decision.criteria.filter((criterion) => criterion.state === "not-reproduced");
  return missing.length > 0 && missing.every(({ head, reviewed, base }) => head === "pass" && reviewed === "pass" && base !== "pass");
}

/** W1-T17241: the test files CI failed at the reviewed head, as criteria measured only at the round head. CI's record is
 *  the red leg. No named file, or more than the base probe's cap, is no evidence. */
export function ciRedCriteria(failures: Parameters<typeof baseReproductionFiles>[0]): ReproductionCriterion[] {
  const files = baseReproductionFiles(failures);
  if (files.length > BASE_REPRODUCTION_MAX_FILES) return [];
  return files.map((file, position) => ({ index: position + 1, reviewerReason: "failed in CI at the reviewed head",
    test: { proof: `unit test: ${file}`, title: file, files: [file] }, needsReviewed: false, needsBase: false }));
}
