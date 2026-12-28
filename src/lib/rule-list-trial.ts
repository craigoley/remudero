/**
 * Whether a builder needs the whole list of CLAUDE.md's rules in its prompt, or only the line that says where they are.
 * The checks that enforce rules are not touched. See RULE_LIST_TRIAL in orientation-cost.ts for how it is decided.
 */
import { readFileSync } from "node:fs";
import { parseRuleBodyPointer, parseRuleHeadlines } from "./learnings.js";
import { drawTrialArm, RULE_LIST_TRIAL } from "./orientation-cost.js";
import { citation } from "./provenance.js";

/** Rules about harm that no check stops and that the review doesn't see, by the file of each one. Every build gets them, word
 *  for word. The other rules are enforced by a hook or a gate, or are about the quality of the change, which the review reads. */
export const RULES_FOR_EVERY_BUILD: readonly string[] = [
  "doctrine/ci-and-merging/no-unapproved-waivers.md",
  "doctrine/investigation-discipline/drain-dry-run-writes.md",
  "doctrine/investigation-discipline/prove-the-replacement-first.md",
  "doctrine/ledger-and-evidence-discipline/read-the-ledger-union.md",
  "doctrine/plan-and-task-hygiene/finish-owned-work.md",
  "doctrine/plan-and-task-hygiene/leave-red-prs-to-the-fix-lane.md",
  "doctrine/plan-and-task-hygiene/loser-renumbers.md",
  "doctrine/plan-and-task-hygiene/never-fan-out-update-branch.md",
];

/** What a build without the list is told, before the rules that every build gets. */
export const RULE_LIST_POINTER =
  "- RULES: this repository's rules are in CLAUDE.md in your checkout, one line each with the file that explains it. " +
  `Search it for what you are about to do, such as a proof, a test or coverage. These always hold: ${citation("plan#W1-T19748")}`;

export interface RuleListForBuild {
  part: string;
  /** Set on the side without the list: the prompt says where the rules are, whichever provider runs it. */
  byPointer: boolean;
  /** What records the side. */
  fields: Record<string, unknown>;
}

/** The rule part of one build's prompt. Only a repository that has the rules for every build takes part: a product's short
 *  CLAUDE.md is about the product, and its builds always get it. */
export function ruleListForBuild(part: string, sourcePath: string, stateDir: string, taskId: string): RuleListForBuild {
  const always = part === "" ? undefined : rulesForEveryBuild(sourcePath);
  if (always === undefined) return { part, byPointer: false, fields: {} };
  const { withheld, fields } = drawTrialArm(stateDir, RULE_LIST_TRIAL, taskId);
  return { part: withheld ? [RULE_LIST_POINTER, ...always].join("\n") : part, byPointer: withheld, fields };
}

/** The lines of the rules that every build gets, or undefined when one of them isn't there: then nothing may be left out. */
function rulesForEveryBuild(sourcePath: string): string[] | undefined {
  let source: string;
  try {
    source = readFileSync(sourcePath, "utf8");
  } catch (error) {
    void error; // deliberate: without the file the part already says that the rules can't be read, and every build keeps that.
    return undefined;
  }
  const rules = parseRuleHeadlines(source);
  const lines = RULES_FOR_EVERY_BUILD.flatMap((file) => {
    const rule = rules.find(({ body }) => parseRuleBodyPointer(body)?.target === file);
    return rule === undefined ? [] : [`    **${rule.headline.replace(/\s+/g, " ")}**`];
  });
  return lines.length === RULES_FOR_EVERY_BUILD.length ? lines : undefined;
}
