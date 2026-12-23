import { posix } from "node:path";
import { failingRuleSuitesFromCiFailures, RULE_CHECKS_CHECK } from "./base-reproduction.js";

/** The `sweep.disposed` field that names the rule suites behind a red `rule-checks`. */
export const FAILED_RULE_SUITES_FIELD = "failed_rule_suites";

/** The field for a pull request that only `rule-checks` holds red, else nothing. Beside another red check the suite is
 *  not the whole cause, so the row keeps the class its reason gives it. */
export function failedRuleSuiteFields(failures: Parameters<typeof failingRuleSuitesFromCiFailures>[0] | undefined): Record<string, string[]> {
  if (!failures?.length || failures.some((failure) => failure.name !== RULE_CHECKS_CHECK)) return {};
  const suites = failingRuleSuitesFromCiFailures(failures);
  return suites.length === 0 ? {} : { [FAILED_RULE_SUITES_FIELD]: suites.sort() };
}

/** The suites each red head's rows name. A pass that did not read the log writes none, and its row still has the head. */
export function ruleSuitesByHead(rows: readonly Record<string, unknown>[]): ReadonlyMap<string, readonly string[]> {
  const byHead = new Map<string, readonly string[]>();
  for (const row of rows) {
    const named = row[FAILED_RULE_SUITES_FIELD];
    if (typeof row.head_sha !== "string" || !Array.isArray(named)) continue;
    const suites = named.filter((suite): suite is string => typeof suite === "string" && suite.startsWith("test/"));
    if (suites.length > 0) byHead.set(row.head_sha, suites);
  }
  return byHead;
}

/** What to call an own-red row's cause when its head's failed rule suites are known. The suite's own name comes first:
 *  a task's file name and an escalation's id are cut short, and the folder is the same for many suites. */
export function ruleSuiteCause(row: Record<string, unknown>, byHead: ReadonlyMap<string, readonly string[]>): string | undefined {
  const suites = row.blocker === "own-red" && typeof row.head_sha === "string" ? byHead.get(row.head_sha) : undefined;
  if (suites === undefined) return undefined;
  if (suites.length > 1) return "several rule suites";
  return `rule suite ${posix.basename(suites[0]!, ".test.ts")} in ${posix.dirname(suites[0]!)}`;
}

/** The suite a cause key names, as a path. */
export function ruleSuiteOfCause(key: string): string | undefined {
  const named = /(?:^|:)rule suite (\S+) in (test(?:\/\S+)?)$/.exec(key);
  return named ? `${named[2]}/${named[1]}.test.ts` : undefined;
}

/** The code a suite checks: the src and scripts modules it imports, the one that shares most words with its name first. */
export function modulesOfSuite(suite: string, text: string, fileExists: (file: string) => boolean): string[] {
  const words = new Set(posix.basename(suite, ".test.ts").split("-"));
  const shared = (file: string) => posix.basename(file).replace(/\.\w+$/, "").split("-").filter((word) => words.has(word)).length;
  const modules = [...text.matchAll(/\bfrom\s+["']([^"']+)["']/g)].flatMap(([, specifier]) => {
    const path = specifier!.startsWith("#") ? specifier!.slice(1)
      : specifier!.startsWith(".") ? posix.join(posix.dirname(suite), specifier!) : "";
    if (!/^(?:src|scripts)\//.test(path)) return [];
    const file = [path, path.replace(/\.js$/, ".ts"), path.replace(/\.mjs$/, ".mts")].find(fileExists);
    return file === undefined ? [] : [file];
  });
  return [...new Set(modules)].sort((a, b) => shared(b) - shared(a));
}
