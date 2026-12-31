/**
 * W1-T19764 — the whole-code rules no check of a pull request has seen its merge under. A test suite that walks the source
 * tree judges every file, so it can fail on a merge of two pull requests that each passed alone, share no file and never
 * conflict. On 2026-12-28 one new rule turned main red twice that way: #25171 added it four minutes after #25177 merged a
 * line it refuses, and #25184, whose CI had begun before the rule reached main, merged another.
 * Either side may have added the rule since the merge base, and it counts only when the other side changed a file it walks.
 * MEASURED over 2,039 merges in 7 days: 6 to 10 of 100 had one, 1.2 to 1.3 rules each, and each runs in seconds.
 */
import { censusCandidateWalks } from "./ci-parity.js";
import type { PlanSafetyGit } from "./plan-pr-merge-safety.js";
import { CENSUS_READS_MARKER, declaredReadWalks } from "./source-text-readers.js";

/** Rule suites by the side that added them. The side's own tree is the one a rule must pass on before the merge is blamed. */
export interface UnseenRules { main: string[]; head: string[] }

const TEST_FILE = /^test\/.*\.test\.ts$/;
/** Text every suite {@link walksOf} can place holds one of, so git finds the few worth reading. */
const WALK_TEXT = `ls-files|readdirSync|globSync|${CENSUS_READS_MARKER}`;

export const isTestFile = (path: string): boolean => TEST_FILE.test(path);

/** The path prefixes a suite walks: a glob counts up to its first wildcard. */
function walksOf(text: string): string[] {
  return [...censusCandidateWalks(text), ...declaredReadWalks(text)].map((walk) => walk.split(/[*?[{$]/)[0]!).filter(Boolean);
}

async function read(git: PlanSafetyGit, args: string[], empty?: number): Promise<string> {
  const res = await git(args);
  if (res.status !== 0 && res.status !== empty) throw new Error(`git ${args[0]} exited ${res.status}: ${res.stderr ?? ""}`);
  return res.stdout;
}

const names = (out: string): string[] => out.split("\0").filter(Boolean);

/** The suites `tip` added since `base` that walk a file in `others`. */
async function addedRules(git: PlanSafetyGit, base: string, tip: string, others: readonly string[]): Promise<string[]> {
  const added = names(await read(git, ["diff", "--name-only", "--no-renames", "--diff-filter=A", "-z", base, tip, "--", "test/"])).filter(isTestFile);
  if (added.length === 0 || others.length === 0) return [];
  // git grep exits 1 when nothing matches, and names each hit as <tip>:<path>.
  const hits = names(await read(git, ["grep", "-lzE", WALK_TEXT, tip, "--", ...added], 1)).map((hit) => hit.slice(tip.length + 1));
  const rules: string[] = [];
  for (const path of hits) {
    const walks = walksOf(await read(git, ["show", `${tip}:${path}`]));
    if (others.some((file) => walks.some((walk) => file.startsWith(walk)))) rules.push(path);
  }
  return rules;
}

/** Both sides' new rules for a merge of `headSha` into `mainSha`. `prFiles` and `mainFiles` are what each changed since `base`. */
export async function unseenRules(git: PlanSafetyGit, at: { base: string; mainSha: string; headSha: string },
  files: { prFiles: readonly string[]; mainFiles: readonly string[] }): Promise<UnseenRules> {
  return { main: await addedRules(git, at.base, at.mainSha, files.prFiles), head: await addedRules(git, at.base, at.headSha, files.mainFiles) };
}

/** What a rule suite's TAP output says: the tests that failed, and the first message each gave. Undefined when no test ran or
 *  the run was killed, which says nothing about the code. */
export function ruleVerdict(tap: string): Map<string, string> | undefined {
  if (!/^# (?:pass|fail) [1-9]/m.test(tap) || /^[ \t]*signal: '/m.test(tap)) return undefined;
  const failed = new Map<string, string>();
  for (const part of tap.split(/^(?=[ \t]*(?:not )?ok \d+ - )/m)) {
    const name = /^[ \t]*not ok \d+ - (.*)/.exec(part)?.[1]?.trim();
    if (name === undefined || /^[ \t]*failureType: 'subtestsFailed'/m.test(part)) continue;
    const said = /^[ \t]*error: (?:\|-\n)?([^]*?)\n[ \t]*(?:code|name|stack|expected|\.\.\.)/m.exec(part)?.[1] ?? "";
    failed.set(name, said.replace(/\s+/g, " ").trim());
  }
  return failed;
}
