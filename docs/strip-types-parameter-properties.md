# Constructor parameter properties in strip-types readers

Executed probes show that the coverage classifier retains executable code and the reviewer comparison handles a constructor parameter property through its transformed AST.

Measured on 2026-12-17 at `ec178def40acf3e8058d57b79c7d4606bddcec4d`, with Node
`v24.24.0` (also the checkout's `.nvmrc`). Local `origin/main` and HEAD were equal
(ahead/behind `0/0`); this is a measurement of that tree, not remote freshness.
The W1-T16627 implementation was also read from commit
`706b09714509a7af7b192269795a05000e8ea672`. Its task shard and W1-T16848's shard
are absent from the 5,350 `plan/tasks.d` paths at HEAD. Scope here follows the
supplied acceptance criteria; the missing W1-T16627 follow-up's wording was not
independently recovered.

## Executed probe

Command run: the following shell command, from the repository root. Exit status: `0`.
It executes the exported classifier and mode selector directly. For private reviewer
functions, it compiles the current module in memory, adding only exports and resolving
`import.meta.url` to the original file URL. Function bodies and production dependency
imports remain unchanged; no source file or test is edited. Warnings are suppressed
explicitly; exceptions and assertion failures still fail the command.

```sh
NODE_NO_WARNINGS=1 TSX_DISABLE_CACHE=1 node --import tsx --input-type=module <<'NODE'
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module, { stripTypeScriptTypes } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { transformSync } from 'esbuild';
import { classifyTypeOnlyModule, isTypeOnlyModule } from './scripts/diff-coverage.mjs';
import { typeScriptReadMode, testSourceAsJs } from './src/lib/ci-remedy-execution.ts';

// Expose private reads in memory; keep their bodies and production imports unchanged.
const file = resolve('src/lib/reviewer-health.ts');
const source = readFileSync(file, 'utf8') +
  '\nexport { runtimeReviewLines, parseReviewWithSourceMap, changedReviewSpans };\n';
const loaded = new Module(file);
loaded.filename = file;
loaded.paths = Module._nodeModulePaths(resolve('src/lib'));
loaded._compile(transformSync(source, {
  loader: 'ts', format: 'cjs', target: 'node24',
  define: { 'import.meta.url': JSON.stringify(pathToFileURL(file).href) },
}).code, file);
const { runtimeReviewLines, parseReviewWithSourceMap, changedReviewSpans } = loaded.exports;
const parameter = 'export class Box { constructor(private value: string) {} }';
const explicit = 'export class Box { private value: string; constructor(value: string) { this.value = value; } }';
const changed = parameter.replace('private value', 'private other');
const show = (label, value) => console.log(label + ': ' + JSON.stringify(value));
show('node', process.version);
show('input', parameter);
let errorCode;
try { stripTypeScriptTypes(parameter, { mode: 'strip' }); }
catch (error) { errorCode = error.code; }
show('native strip error', errorCode);
assert.equal(errorCode, 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX');
show('classifyTypeOnlyModule', classifyTypeOnlyModule('box.ts', () => parameter));
show('isTypeOnlyModule', isTypeOnlyModule('box.ts', () => parameter));
assert.deepEqual(classifyTypeOnlyModule('box.ts', () => parameter), { verdict: 'emits-code' });
assert.equal(isTypeOnlyModule('box.ts', () => parameter), false);
for (const [name, text] of [
  ['type-only control', 'export interface Box { value: string }'],
  ['annotation control', 'export const value: string = "ok";'],
]) show(name, classifyTypeOnlyModule('control.ts', () => text));
const lines = runtimeReviewLines(parameter);
show('runtimeReviewLines', lines);
assert.deepEqual(lines, [[{ text: parameter }]]);
show('runtimeReviewLines comment control', runtimeReviewLines(parameter + ' // ignored'));
const parsed = parseReviewWithSourceMap(parameter);
assert.ok(parsed);
show('parseReviewWithSourceMap code', parsed.code);
show('parseReviewWithSourceMap tree', parsed.tree.body.map(node => node.type));
const klass = parsed.tree.body[0].declaration;
const assignment = klass.body.body.find(node => node.kind === 'constructor').value.body.body[0];
show('assignment', parsed.code.slice(assignment.start, assignment.end));
show('assignment source map', parsed.map.findEntry(assignment.loc.start.line - 1, assignment.loc.start.column));
assert.equal(parsed.code.slice(assignment.start, assignment.end), 'this.value = value;');
const sides = [explicit, parameter].map(source => ({ path: 'box.ts', source }));
const mode = typeScriptReadMode(sides);
show('typeScriptReadMode', mode);
show('both sides transform equally', testSourceAsJs(explicit, 'box.ts', mode) === testSourceAsJs(parameter, 'box.ts', mode));
assert.equal(mode, 'transform');
const spans = () => [{ start: 1, end: 1 }];
const diff = '@@ -1 +1 @@\n-' + explicit + '\n+' + parameter;
const equivalent = changedReviewSpans(diff, explicit, parameter, spans);
const runtimeChange = changedReviewSpans('@@ -1 +1 @@', parameter, changed, spans);
show('changedReviewSpans equivalent explicit assignment', equivalent);
show('changedReviewSpans different assigned property', runtimeChange);
assert.equal(equivalent, false);
assert.equal(runtimeChange, true);
console.log('probe assertions: PASS');
NODE
```

Output (complete stdout; stderr was empty):

```text
node: "v24.24.0"
input: "export class Box { constructor(private value: string) {} }"
native strip error: "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX"
classifyTypeOnlyModule: {"verdict":"emits-code"}
isTypeOnlyModule: false
type-only control: {"verdict":"type-only"}
annotation control: {"verdict":"emits-code"}
runtimeReviewLines: [[{"text":"export class Box { constructor(private value: string) {} }"}]]
runtimeReviewLines comment control: [[{"text":"export class Box { constructor(private value: string) {} }"}]]
parseReviewWithSourceMap code: "export class Box {\n    value;\n    constructor(value){\n        this.value = value;\n    }\n}\n\n\n"
parseReviewWithSourceMap tree: ["ExportNamedDeclaration"]
assignment: "this.value = value;"
assignment source map: {"generatedLine":2,"generatedColumn":22,"originalSource":"","originalLine":0,"originalColumn":54}
typeScriptReadMode: "transform"
both sides transform equally: true
changedReviewSpans equivalent explicit assignment: false
changedReviewSpans different assigned property: true
probe assertions: PASS
```

## What the reads decide

The W1-T16627 rule lives in `typeScriptReadMode` at
`src/lib/ci-remedy-execution.ts:273`: once any TypeScript side refuses strip with
`ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`, every side is read with transform. Its
production caller at line 437 supplies the after-source and the base, old-main and
new-main sources, then passes the common mode into `expectationsOf` through `read`.
The probe confirms `transform` for a pair with one parameter-property side and
equal transformed JavaScript for the two equivalent class spellings.

| Read at measured HEAD | Executed result | Relation to the W1-T16627 rule |
| --- | --- | --- |
| `scripts/diff-coverage.mjs:269`, inside `classifyTypeOnlyModule` (line 238) | Strip throws `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`; the classifier returns `{ verdict: 'emits-code' }`, and `isTypeOnlyModule` returns `false`. | It does not retry with transform. This is a single-module classification, with no paired-side normalization to perform; the error already establishes executable syntax. The module is not exempted as type-only. |
| `src/lib/reviewer-health.ts:1618`, inside `runtimeReviewLines` (line 1616) | Strip refuses; the catch returns comment-stripped raw text as one token per nonblank line, retaining `private value: string`. The comment control confirms comment removal. | It does not follow the common-transform rule: each side is read independently, and one may be raw while another is tokenized JavaScript. |
| `src/lib/reviewer-health.ts:1655`, inside `parseReviewWithSourceMap` (line 1653) | Transform succeeds and returns code, a `SourceMap`, and a parsed AST. The code includes `value;` and `this.value = value;`; the assignment maps back to original line 0. | It always uses transform, so both sides receive the same transformation. It meets the rule's consistency requirement without selecting a mode after a strip refusal. |

The reviewer's final comparison is `changedReviewSpans` at line 2086. Its strip
read is a preliminary token comparison: differing tokens trigger `runtimeReviewShape`
(line 2045), which uses `parseMappedReview` and thus `parseReviewWithSourceMap`.
For the executed equivalent rewrite, raw/tokenized text differs, but the transformed
ASTs agree and the result is `false`. Changing the assigned property produces
`true`. The verdict in these probes therefore depends on the transform-mode AST
read, not on treating strip refusal as unreadable final evidence.

In production, `scanOffendingMerges` supplies Git blob contents via
`reviewerSourceAt` and Git diffs, computes evidence spans, then calls
`changedReviewSpans` at line 2787; a `true` result adds the path to the offending
merge's material changes. Human source edits can produce either class spelling
used here. The probe exercises the real comparison with the entire one-line class
selected; it does not simulate signature discovery or a complete incident scan,
and does not establish equivalence for all TypeScript constructs or partial spans.

## Caller inventory and probe boundary

Command run: `rg -n 'stripTypeScriptTypes\(' src scripts` (exit `0`).

```text
scripts/diff-coverage.mjs:269:    stripped = stripTypeScriptTypes(source, { mode: 'strip' });
src/lib/reviewer-health.ts:1618:    const erased = stripTypeScriptTypes(source, { mode: "strip" });
src/lib/reviewer-health.ts:1655:    const transformed = stripTypeScriptTypes(source, { mode: "transform", sourceMap: true });
src/lib/ci-remedy-execution.ts:277:      stripTypeScriptTypes(source, { mode: "strip" });
src/lib/ci-remedy-execution.ts:288:  return isTypeScriptPath(path) ? stripTypeScriptTypes(source, { mode }) : source;
src/lib/fix-round-rename-dodge.ts:73:    const stripped = stripTypeScriptTypes(source, { mode: "strip" });
```

`src/lib/fix-round-rename-dodge.ts:73` (`valueSyntax`, declared at line 71) is
the only other direct caller not executed by this probe. Its behavior is not a
measured finding here. The inventory includes six direct invocations: the three
target reads, the two W1-T16627 reads both executed as controls, and this unprobed
caller. Imports and a documentation mention are not invocations. Output ordering
is the observed search order and is not significant.

Ruling: no verdict change is indicated for the executed coverage and reviewer comparisons; a follow-up would add a pin test that the coverage classifier retains a parameter-property module as emits-code and that the reviewer treats the equivalent explicit-assignment rewrite as unchanged while detecting a different assigned property.
