// W1-T18525: the merge-time judge counted copied fixtures on main and on the merge by putting every test file through the
// TypeScript scanner twice, some 8.6 of the 20 CPU s of one judgement. It now scans a text once, and only a text that can
// declare a counted name. The counts must not move.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
// @ts-expect-error -- an untyped .mjs, the census's own counter.
import { builderDeclarationRe, codeOnlyText, countFixtureCopiesInTexts, fixtureCopyScans } from "#scripts/fixture-copy-census.mjs";
import { judgeMergedRatchets, type MergedRatchetJudgement } from "#src/lib/merged-ratchet-verdict.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const WORDS = { repo: "Repo(?!rt)|Checkout|Clone|Worktree|Bare", github: "[Gg]it[Hh]ub", ledger: "[Ll]edger" };

/** The builder counts with every text put through the scanner, as the census took them before. */
function fullScan(texts: Array<[string, string]>) {
  const names = { repo: new Set<string>(), github: new Set<string>(), ledger: new Set<string>() };
  const githubFiles = new Set<string>();
  for (const [file, text] of texts) {
    const code = codeOnlyText(text);
    for (const family of ["repo", "github", "ledger"] as const) {
      for (const m of code.matchAll(builderDeclarationRe(WORDS[family]))) {
        names[family].add(m[1] ?? m[2]!);
        if (family === "github") githubFiles.add(file);
      }
    }
  }
  return { repoBuilderFunctionNames: names.repo.size, fakeGithubBuilderNames: names.github.size, fakeGithubBuilderFiles: githubFiles.size, ledgerHelperNames: names.ledger.size };
}
type Counts = ReturnType<typeof fullScan>;
const builderCounts = ({ repoBuilderFunctionNames, fakeGithubBuilderNames, fakeGithubBuilderFiles, ledgerHelperNames }: Counts): Counts =>
  ({ repoBuilderFunctionNames, fakeGithubBuilderNames, fakeGithubBuilderFiles, ledgerHelperNames });

test("W1-T18525 criterion 1: every count on this repository's own test files is the count a full scan takes", () => {
  // In plain node: under tsx the scanner is six times slower, and this reads every test file twice.
  const script = `
    import { readFileSync } from "node:fs";
    import { join } from "node:path";
    import { builderDeclarationRe, codeOnlyText, countFixtureCopiesInTexts, fixtureCopyScans, listFixtureCopyFiles } from ${JSON.stringify(`${REPO_ROOT}/scripts/fixture-copy-census.mjs`)};
    const WORDS = ${JSON.stringify(WORDS)};
    const texts = listFixtureCopyFiles(${JSON.stringify(REPO_ROOT)}).map((name) => [name, readFileSync(join(${JSON.stringify(REPO_ROOT)}, "test", name), "utf8")]);
    const counted = countFixtureCopiesInTexts(texts);
    const scans = fixtureCopyScans();
    ${fullScan.toString()}
    console.log(JSON.stringify({ files: texts.length, scans, counted, full: fullScan(texts) }));`;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], { cwd: REPO_ROOT, encoding: "utf8", env: { ...process.env, NODE_V8_COVERAGE: "" } });
  const { files, scans, counted, full } = JSON.parse(out) as { files: number; scans: number; counted: Counts; full: Counts };
  assert.ok(files > 1000 && full.repoBuilderFunctionNames > 0 && full.ledgerHelperNames > 0, "control: the tree was read and holds counted names");
  assert.deepEqual(builderCounts(counted), full);
  assert.ok(scans < files / 2, `${scans} of ${files} files were scanned`);
});

test("W1-T18525 criterion 2: a file is left unscanned only when it can't declare a counted name", () => {
  const scanned = (text: string): boolean => {
    const before = fixtureCopyScans();
    const counted = builderCounts(countFixtureCopiesInTexts([["a.test.ts", text]]));
    assert.deepEqual(counted, fullScan([["a.test.ts", text]]), text);
    return fixtureCopyScans() > before;
  };
  // Shapes a careless filter would miss: each one is scanned, and each one counts.
  const declared = [
    "function\n  seedRepo<T extends Record<string, unknown>>(dir: T) {}",
    "const\tmakeCheckout: Builder =\n  async (dir) => dir;",
    "const x = `${(() => { function openLedger() {} })()}`;",
    "const s = 'open\nfunction fakeGitHub() {}",
    "const re = /[`'\"]/; function bareClone() {}",
    'const label = "const a"; const fakeGithub = (reply = "(") => reply;',
  ];
  for (const text of declared) {
    assert.ok(Object.values(fullScan([["a.test.ts", text]])).some((n) => n > 0), `control: ${text}`);
    assert.equal(scanned(text), true, text);
  }
  // A name in a string is a file the filter can't rule out: scanned, and not counted.
  assert.equal(scanned('const text = "function seedRepo() {}";'), true);
  assert.equal(scanned('const report = parseReport("ledger", "GitHub"); checkout(report);'), false);
});

/** One judgement of a merge that lands `merged` over `main`; every other test file is `rest` on both trees. */
function judged(main: Record<string, string>, merged: Record<string, string>, rest: Record<string, string>, ceiling: number): MergedRatchetJudgement {
  const baseline = { "scripts/fixture-copy-baseline.json": JSON.stringify({ repoBuilderFunctionNames: ceiling }) };
  const read = (own: Record<string, string>) => (path: string) => ({ ...baseline, ...rest, ...own })[path] ?? null;
  return judgeMergedRatchets({ mainSha: "a", headSha: "b", changed: Object.keys(merged), measuredFiles: [],
    populationFiles: [...Object.keys(rest), ...Object.keys(merged)], reachFiles: [], readMerged: read(merged), readMain: read(main) });
}
const PLAIN = "export {};\n";
const fixtureRows = (j: MergedRatchetJudgement) => j.rows.filter((r) => r.gate === "fixture-copy").map(({ field, verdict, merged, prAdds }) => ({ field, verdict, merged, prAdds }));

test("W1-T18525 criterion 3: a copied fixture planted in a changed file or in an unchanged one is still caught", () => {
  const planted = "function seedRepo(dir: string) { return dir; }\n";
  const other = "const cutWorktree = (dir: string) => dir;\n";
  assert.deepEqual(fixtureRows(judged({ "test/a.test.ts": PLAIN }, { "test/a.test.ts": PLAIN }, { "test/b.test.ts": PLAIN }, 0)), [], "control: no copy, no row");
  assert.deepEqual(fixtureRows(judged({ "test/a.test.ts": PLAIN }, { "test/a.test.ts": planted }, { "test/b.test.ts": PLAIN }, 0)),
    [{ field: "repoBuilderFunctionNames", verdict: "crossing", merged: 1, prAdds: 1 }]);
  assert.deepEqual(fixtureRows(judged({ "test/a.test.ts": PLAIN }, { "test/a.test.ts": planted }, { "test/b.test.ts": other }, 1)),
    [{ field: "repoBuilderFunctionNames", verdict: "crossing", merged: 2, prAdds: 1 }], "the unchanged file's copy fills the ceiling");
});

test("W1-T18525 criterion 4: one judgement scans a text the two trees share once", () => {
  const rest = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`test/shared-${i}.test.ts`, `function seedRepo${"abcde"[i]}() {}\n`]));
  const before = fixtureCopyScans();
  const j = judged({ "test/a.test.ts": "function oldClone() {}\n" }, { "test/a.test.ts": "function newClone() {}\n" }, rest, 9);
  assert.ok(j.counted.includes("fixture-copy"), j.reason);
  assert.equal(fixtureCopyScans() - before, 7, "five shared texts once each, and both versions of the changed one");
});
