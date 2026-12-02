/**
 * The write-only ledger step baseline stays sorted, so two branches that each add a different record-only step merge
 * cleanly. New `recordOnly` entries used to go at the top of the map, so every such pair of PRs conflicted there.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";

// @ts-ignore the executable .mjs module has no declaration file.
import * as ratchet from "#scripts/write-only-ledger-step-ratchet.mjs";

type Baseline = { writeOnly: string[]; recordOnly: Record<string, string> };
const mod = ratchet as unknown as {
  BASELINE_PATH: string;
  parseBaseline: (text: string, label: string) => Baseline;
  baselineOrderViolations: (baseline: Baseline) => Array<{ list: string; key: string }>;
  formatOrderReport: (violations: Array<{ list: string; key: string }>, baselinePath: string) => string;
  main: (argv: string[], io?: { log?: (line: string) => void }) => number;
};

function put(repo: GitRepo, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  }
  repo.git("add", "-A");
  repo.git("commit", "--quiet", "-m", "fixture");
}
const baselineText = (writeOnly: string[], recordOnly: Record<string, string>): string =>
  `${JSON.stringify({ _comment: "fixture", writeOnly, recordOnly }, null, 2)}\n`;
function run(argv: string[]): { code: number; out: string } {
  const lines: string[] = [];
  const code = mod.main(argv, { log: (line) => lines.push(line) });
  return { code, out: lines.join("\n") };
}
const WRITER = (steps: string[]) => `export const w = (log: (s: string) => void) => { ${steps.map((s) => `log("${s}");`).join(" ")} };`;
const RECORDS = { "b.kept": "why b", "d.kept": "why d", "f.kept": "why f", "h.kept": "why h" };

test("the order check names the first misplaced key in each list", () => {
  assert.deepEqual(mod.baselineOrderViolations({ writeOnly: ["a", "b"], recordOnly: { c: "x", d: "y" } }), []);
  assert.deepEqual(mod.baselineOrderViolations({ writeOnly: ["b", "a"], recordOnly: { z: "x", c: "y", d: "z" } }),
    [{ list: "writeOnly", key: "a" }, { list: "recordOnly", key: "c" }]);
  const report = mod.formatOrderReport([{ list: "recordOnly", key: "c" }], "baseline.json");
  assert.match(report, /BLOCKED — baseline\.json is not in sorted order/);
  assert.match(report, /recordOnly: "c" sorts before the entry above it/);
  assert.match(report, /at its sorted place, never at the top/);
});

test("the CLI refuses an unsorted baseline in the checkout, never one at the merge base", (t) => {
  const repo = gitRepo({ scope: t, kind: "baseline-order" });
  const steps = Object.keys(RECORDS);
  // The merge base's baseline is unsorted: that is not this diff's to fix.
  put(repo, { "src/lib/writer.ts": WRITER(steps), [mod.BASELINE_PATH]: baselineText([], { "h.kept": "why h", "b.kept": "why b", "d.kept": "why d", "f.kept": "why f" }) });
  repo.git("checkout", "--quiet", "-b", "feature");
  put(repo, { [mod.BASELINE_PATH]: baselineText([], RECORDS) });
  const sorted = run(["--root", repo.dir, "--base", "main"]);
  assert.equal(sorted.code, 0, sorted.out);
  // A new entry added at the top, as the old habit did.
  put(repo, { "src/lib/writer.ts": WRITER([...steps, "m.new"]), [mod.BASELINE_PATH]: baselineText([], { "m.new": "why m", ...RECORDS }) });
  const top = run(["--root", repo.dir, "--base", "main"]);
  assert.equal(top.code, 1, top.out);
  assert.match(top.out, /recordOnly: "b\.kept" sorts before the entry above it/);
  put(repo, { [mod.BASELINE_PATH]: baselineText([], { ...RECORDS, "m.new": "why m" }) });
  assert.equal(run(["--root", repo.dir, "--base", "main"]).code, 0, "at its sorted place it passes");
});

test("two branches each adding a different sorted record-only step merge without a conflict; at the top they conflict", (t) => {
  const merge = (place: (base: Record<string, string>, key: string, why: string) => Record<string, string>) => {
    const repo = gitRepo({ scope: t, kind: "baseline-order-merge" });
    put(repo, { [mod.BASELINE_PATH]: baselineText([], RECORDS) });
    repo.git("checkout", "--quiet", "-b", "one");
    put(repo, { [mod.BASELINE_PATH]: baselineText([], place(RECORDS, "c.one", "why one")) });
    repo.git("checkout", "--quiet", "main");
    repo.git("checkout", "--quiet", "-b", "two");
    put(repo, { [mod.BASELINE_PATH]: baselineText([], place(RECORDS, "g.two", "why two")) });
    try {
      repo.git("merge", "--quiet", "--no-edit", "one");
      return { clean: true, merged: mod.parseBaseline(readFileSync(join(repo.dir, mod.BASELINE_PATH), "utf8"), "merged") };
    } catch {
      return { clean: false, merged: undefined };
    }
  };
  const sorted = merge((base, key, why) => Object.fromEntries(Object.entries({ ...base, [key]: why }).sort(([a], [b]) => (a < b ? -1 : 1))));
  assert.equal(sorted.clean, true, "sorted additions in different places merge");
  assert.deepEqual(Object.keys(sorted.merged!.recordOnly), ["b.kept", "c.one", "d.kept", "f.kept", "g.two", "h.kept"]);
  assert.deepEqual(mod.baselineOrderViolations(sorted.merged!), []);
  const top = merge((base, key, why) => ({ [key]: why, ...base }));
  assert.equal(top.clean, false, "the control: two entries added at the top conflict");
});
