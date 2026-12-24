/**
 * @source-text-subject: W1-T18574 trusts a saved board only while the text of the code that made it is the same. This suite
 * reads board-projection.ts to find the names that code uses, because no behaviour shows a name missing from the list.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { boardFoldCode } from "#src/lib/board-projection.js";
import { savedRecentActivity } from "#src/lib/board.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

test("W1-T18574 criterion 3: everything the kept rows depend on is part of the saved board's code", () => {
  // A helper outside the list could change which rows are kept while a board saved by the old code still matched.
  const source = readFileSync(join(REPO_ROOT, "src", "lib", "board-projection.ts"), "utf8").replace(/\/\*[\s\S]*?\*\/|(?<=^|\s)\/\/.*$/gm, "");
  const between = (from: string, to: string): string => {
    const [a, b] = [source.indexOf(from), source.indexOf(to, source.indexOf(from))];
    assert.ok(a >= 0 && b > a, `control: the module still has ${from}`);
    return source.slice(a, b);
  };
  const declared = new Map([...source.matchAll(/^(?:export )?(?:function|const) (\w+)[\s\S]*?(?=^(?:export )?(?:function|const|interface|type|class) |(?![\s\S]))/gm)].map((m) => [m[1]!, m[0]]));
  const imported = [...source.matchAll(/^import \{([^}]*)\} from/gm)].flatMap((m) => m[1]!.split(",").map((name) => name.trim())).filter((name) => name && !name.startsWith("type "));
  const needed = new Set<string>();
  const walk = (text: string): void => {
    for (const name of [...declared.keys(), ...imported]) {
      if (needed.has(name) || !new RegExp(`\\b${name}\\b`).test(text)) continue;
      needed.add(name);
      walk(declared.get(name) ?? "");
    }
  };
  walk(between("const rules: BoardDirtRules", "const log =") + between("const ruleState =", "const onIngest") + between("function release(row: Row)", "const foldCode ="));
  assert.ok(["boardDirtForRow", "BOARD_ROW_RETENTION", "withoutUnreadFields", "runWorkerRow"].every((name) => needed.has(name)), "control: the walk reaches the ingest's helpers");
  const list = declared.get("boardFoldCode")!;
  // Node's own hash, the map each saved row's judgement is put back into, and a name inside a rule's label.
  const elsewhere = new Set(["createHash", "SWEEP_REPEATS", "projectPlan"]);
  assert.deepEqual([...needed].filter((name) => !elsewhere.has(name) && !new RegExp(`\\b${name}\\b`).test(list)).sort(), []);
  assert.equal(boardFoldCode(), boardFoldCode());
  for (const name of ["feedRecentActivity", "recentEntryFromLine", "boundedReason"]) assert.ok(savedRecentActivity.code().includes(`function ${name}(`), `${name} is in the feed's code`);
});
