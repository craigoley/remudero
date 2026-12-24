import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parse } from "yaml";
import { mountsPath, validateMounts, type CapabilityLadder } from "#src/lib/mounts.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

/** A mounts table whose `capability` aliases start at `model`, listed first, whichever release the committed table leads
 *  with: a test of one named model then reads the same answer after a later release is adopted. `ahead` lists releases
 *  on trial, which come before the lead; `behind`, when given, lists exactly the
 *  models that follow it: every other release leaves the table, and whatever named one names the lead. */
export function withClaudeLead(table: string, capability: string, model: string, ahead: readonly string[] = [], behind?: readonly string[]): string {
  const row = (block: string) => new RegExp(`(\\n  ${block}:\\n(?: {4}.*\\n)*? {4}${capability}: *)([^\\n]*)`);
  const listed = row("claude_candidates").exec(table)?.[2];
  assert.ok(listed, `the committed table lists its ${capability} candidates`);
  const committed = listed.slice(1, listed.indexOf("]")).split(",").map((id) => id.trim()).filter((id) => id !== model && !ahead.includes(id));
  const others = behind ?? committed;
  const kept = committed.filter((id) => !others.includes(id)).reduce((text, id) => text.replace(new RegExp(`^ +${id}: .*\\n`, "gm"), "")
    .replace(new RegExp(`(?<![\\w-])${id}(?![\\w-])`, "g"), model), table);
  const led = kept.replace(row("claude_candidates"), `$1[${[...ahead, model, ...others].join(", ")}]`).replace(row("claude_alias_lead"), `$1${model}`);
  const undeclared = [...ahead, model, ...(behind ?? [])].filter((id) => !led.includes(`\n    ${id}: ${capability}\n`));
  return led.replace("\n  claude_candidates:\n", `\n${undeclared.map((id) => `    ${id}: ${capability}\n`).join("")}  claude_candidates:\n`);
}

/** The committed table with fixed Claude lists: a release on trial, the lead, then older models. A test that needs a second model,
 *  or names one, reads this table, so the change that removes a retired model from the committed one never breaks it. */
export function fixedClaudeTable(): string {
  const committed = readFileSync(mountsPath(REPO_ROOT), "utf8");
  const economy = withClaudeLead(committed, "economy", "claude-haiku-5-5", [], ["claude-haiku-4-5-20251001"]);
  const balanced = withClaudeLead(economy, "balanced", "claude-sonnet-5-5", ["claude-sonnet-5-6"], ["claude-sonnet-5"]);
  return withClaudeLead(balanced, "frontier", "claude-opus-5-5", ["claude-opus-5-6"], ["claude-opus-5", "claude-opus-4-8"]);
}

export function fixedClaudeLadder(): CapabilityLadder {
  return validateMounts(parse(fixedClaudeTable())).capabilities!;
}

/** Give a fixture root the fixed table, which a real spawn there then reads in place of the committed one. */
export function writeFixedClaudeTable(root: string): void {
  mkdirSync(dirname(mountsPath(root)), { recursive: true });
  writeFileSync(mountsPath(root), fixedClaudeTable());
}
