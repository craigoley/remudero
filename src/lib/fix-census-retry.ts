import type { FixOutcomeAction } from "./fix-outcome.js";

export function censusRefusalRepairable(refusal: {
  censuses: readonly string[];
  inheritedMain?: { state: string };
}, facts: {
  harnessCommits: boolean;
  leftEdits: boolean;
  action: FixOutcomeAction["kind"];
}): boolean {
  return facts.harnessCommits && facts.leftEdits && (facts.action === "commit" || facts.action === "legacy") &&
    refusal.censuses.length > 0 && refusal.inheritedMain?.state !== "inherited";
}

export function censusRetryLines(refusal: { text: string }): string[] {
  return [
    "",
    "The harness measured your saved edits and the census refused them.",
    refusal.text,
    "Change the edit so the count does not grow. Reuse the test/helpers/ builder the refusal names, or fold the new helper into one this suite already declares.",
    "Never raise a census baseline, and never rename, re-spell or relocate code to get under a count.",
    "Save your edits and report FIX_OUTCOME as before.",
  ];
}
