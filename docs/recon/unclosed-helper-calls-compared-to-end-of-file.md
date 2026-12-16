# Unclosed helper calls compared to end of file

No real test file has one. The check's own reader closed every helper call in all 6,171 test files on main, and an added line was never charged.

CHECK-SITE: `src/lib/ci-remedy-execution.ts`, symbol `closing`, called by `assertionsOf` for `rewrittenTestExpectations`. When a call has no closing bracket, `closing` returns the file's last token, so the call is compared to the end of the file.

MEASURED-AT: reader `c1ffab8bb41ed0974676a07f54a6c9913e280ff5`; test files from main at `81ac466deabd25acf29eb859168d2634a5e70b70`, and again from `c1ffab8bb41ed0974676a07f54a6c9913e280ff5`

SWEPT-TEST-FILES: 6171 on main (5528 at the reader's own commit)

UNCLOSED-HELPER-CALL-FILES: 0 on main, 0 at the reader's own commit; no paths

ADD-ONLY-FALSE-CHARGES: 0 on main, 0 at the reader's own commit; no paths

POSITIVE-CONTROL: detected. A planted file whose last line is `close(2, 2;` is reported as one unclosed call, and adding a line to it is charged. The same file with that call closed gives neither.

GUARD-COVERAGE: the guard walks every tracked file under `test/` named `*.test.ts` (or `.js`, `.mts`, `.cts` and so on), at any depth. It fails on the planted case. It misses files git does not track and files with other names, such as shared helpers.

## The check is not on main

The check comes from [#21079](https://github.com/craigoley/remudero/pull/21079), which was closed without merging. Neither
`closing` nor `rewrittenTestExpectations` is on main, so the reader was run at the commit named above.
[#21931](https://github.com/craigoley/remudero/pull/21931) shipped the same task with a different design: it parses each test
file with a real JavaScript parser instead of matching brackets itself. The compare-to-end-of-file behaviour does not exist
on main today.

## Counts

| Test files from | Files | Assertion calls read | Helper calls among them | Files with a helper call | Unclosed | Charged |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| main, `81ac466d` | 6,171 | 256,855 | 18,635 | 1,996 | 0 | 0 |
| `c1ffab8b` | 5,528 | 231,463 | 16,009 | 1,710 | 0 | 0 |

A helper call is a call to a function in the same file whose body makes an assertion. The unclosed count covers every assertion
call, not only helper calls. Each file was tested with two separate additions at its end, held in memory: a new test, and a single
`const` line. The sweep wrote to no tracked test file.

## What the add-only guard catches

The guard is the test "W1-T15064 criterion 2: an added test leaves every real test file's expectations unchanged" in
`test/fix-lane/a-fix-round-never-edits-source-to-answer-a-base-inherited-red-step.test.ts` at `c1ffab8b`. It adds a test to the end
of each file it walks and fails if the check charges any of them. It was run in a throwaway checkout:

| Planted unclosed call | Guard result |
| --- | --- |
| None | Pass |
| In `test/planted.test.ts`, tracked by git | Fail, naming the file: "1 of 5529 files read an add-only edit as a rewrite" |
| In `test/planted.test.ts`, not tracked | Pass: missed |
| In `test/helpers/planted-helper.ts`, tracked | Pass: missed |

The second miss is harmless for the check itself, which reads only files with test names. The guard adds text only at the end of a
file, so it does not cover an addition in the middle.

No false charge was found, and both the check and its guard are absent from main, so no follow-up fix is recommended.

## Command

Save this as `sweep.mts` in a checkout of `c1ffab8bb41ed0974676a07f54a6c9913e280ff5` with dependencies installed. It copies the reader,
adds one line that records each call `closing` could not close, and exports the reader's own functions. It uses no second parser.

```ts
// Run from a checkout of c1ffab8bb41e: node --import tsx sweep.mts <commit whose test files to read>
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
const FROM = "src/lib/ci-remedy-execution.ts", COPY = "src/lib/ci-remedy-execution.sweep.ts";
const EXIT = "  return tokens.length - 1;\n}\n/** A word token";
const source = readFileSync(FROM, "utf8");
if (source.split(EXIT).length !== 2) throw new Error("closing's no-closer exit moved");
// The only edits: note each opener `closing` cannot close, and export the reader's own functions.
writeFileSync(COPY, source.replace(EXIT, `  (globalThis as any).unclosed?.push(tokens[open]!.start);\n${EXIT}`)
  + "\nexport { sourceTokens, bracketsOf, declarationsIn, assertionHeads, namedAssertionImports, assertionsOf, BUILTIN_HEADS };\n");
const m: any = await import(new URL(COPY, import.meta.url).href);
const git = (args: string[], input?: string) => execFileSync("git", args, { input, maxBuffer: 1 << 30 });
const read = (text: string) => {
  const tokens = m.sourceTokens(text), { partner } = m.bracketsOf(tokens);
  const heads = m.assertionHeads(tokens, m.declarationsIn(tokens, partner)), named = m.namedAssertionImports(tokens);
  const unclosed: number[] = (globalThis as any).unclosed = [];
  const calls: Array<{ call: string }> = m.assertionsOf(text, tokens, heads, partner);
  (globalThis as any).unclosed = undefined;
  const helper = (at: string) => { const name = /^[\w$]+/.exec(at)![0]; return !m.BUILTIN_HEADS.has(name) && !named.has(name); };
  return { calls: calls.length, helpers: calls.filter(({ call }) => helper(call)).length, unclosed };
};
const TEST = "\ntest(\"appended\", () => {\n  const result = 1;\n  assert.equal(result, 1);\n});\n", LINE = "\nconst appended = 1;\n";
const charged = (path: string, base: string) => [TEST, LINE].some((add) => m.rewrittenTestExpectations([{ path, base, head: base + add }]).length > 0);
const rev = process.argv[2]!, paths = git(["ls-tree", "-r", "-z", "--name-only", rev, "--", "test/"]).toString().split("\0")
  .filter((path) => /\.test\.[cm]?[jt]s$/.test(path));
const blobs = git(["cat-file", "--batch"], paths.map((path) => `${rev}:${path}\n`).join(""));
const total = { rev, files: paths.length, calls: 0, helperCalls: 0, filesWithHelperCalls: 0, unclosed: [] as string[], charged: [] as string[] };
for (let at = 0, i = 0; i < paths.length; i++) {
  const start = blobs.indexOf(10, at) + 1, size = Number(blobs.subarray(at, start).toString().split(" ")[2]);
  const text = blobs.subarray(start, start + size).toString("utf8"), got = read(text);
  at = start + size + 1;
  total.calls += got.calls; total.helperCalls += got.helpers; if (got.helpers > 0) total.filesWithHelperCalls++;
  if (got.unclosed.length > 0) total.unclosed.push(paths[i]!);
  if (charged(paths[i]!, text)) total.charged.push(paths[i]!);
}
console.log(total);
const planted = "import assert from \"node:assert/strict\";\nconst close = (a: number, b: number) => assert.equal(a, b);\nclose(1, 1);\nclose(2, 2;\n";
for (const text of [planted, planted.replace("2;", "2);")]) console.log({ unclosed: read(text).unclosed.length, charged: charged("planted.test.ts", text) });
```

Command used: `node --import tsx sweep.mts 81ac466deabd25acf29eb859168d2634a5e70b70`, then the same with
`c1ffab8bb41ed0974676a07f54a6c9913e280ff5`. Delete `sweep.mts` and `src/lib/ci-remedy-execution.sweep.ts` afterwards.
