import assert from "node:assert/strict";

/** A mounts table whose `capability` aliases start at `model`, listed first, whichever release the committed table leads
 *  with: a test of one named model then reads the same answer after a later release is adopted. `ahead` lists releases
 *  on trial, which come before the lead. */
export function withClaudeLead(table: string, capability: string, model: string, ahead: readonly string[] = []): string {
  const row = (block: string) => new RegExp(`(\\n  ${block}:\\n(?: {4}.*\\n)*? {4}${capability}: *)([^\\n]*)`);
  const listed = row("claude_candidates").exec(table)?.[2];
  assert.ok(listed, `the committed table lists its ${capability} candidates`);
  const others = listed.slice(1, listed.indexOf("]")).split(",").map((id) => id.trim()).filter((id) => id !== model && !ahead.includes(id));
  const led = table.replace(row("claude_candidates"), `$1[${[...ahead, model, ...others].join(", ")}]`).replace(row("claude_alias_lead"), `$1${model}`);
  const undeclared = [...ahead, model].filter((id) => !led.includes(`\n    ${id}: ${capability}\n`));
  return led.replace("\n  claude_candidates:\n", `\n${undeclared.map((id) => `    ${id}: ${capability}\n`).join("")}  claude_candidates:\n`);
}
