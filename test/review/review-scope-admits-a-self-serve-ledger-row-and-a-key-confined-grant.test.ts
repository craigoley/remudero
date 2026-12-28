import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error a plain .mjs script with no declaration file, as src/lib/baseline-self-serve.ts imports its ratchet.
import { canonicalScopeRefusal } from "#scripts/acceptance-author-gate.mjs";
import { WRITE_ONLY_LEDGER_BASELINE, type SelfServeGit } from "#src/lib/baseline-self-serve.js";
import { renderFixPrompt } from "#src/lib/prompt-render.js";
import { admittedOutsideScope } from "#src/lib/review-scope-admission.js";

/**
 * W1-T17470: review's ops scope check drops a path outside the record's plain files: only when a merged judge admits
 * its edit. Each case drives admittedOutsideScope with a git over fixed texts at two revisions, "base" and "head", then
 * judges what remains with the gate's own scope refusal, as review's scope check does.
 */

type Tree = Record<string, string>;
const TASK = "W1-T17470";

function fakeGit(trees: { base: Tree; head: Tree }, fail: { lsTree?: boolean; diff?: boolean } = {}): SelfServeGit {
  const at = (rev: string): Tree => {
    const tree = (trees as Record<string, Tree>)[rev];
    if (tree === undefined) throw new Error(`unknown revision ${rev}`);
    return tree;
  };
  const show = (spec: string) => {
    const colon = spec.indexOf(":");
    const text = at(spec.slice(0, colon))[spec.slice(colon + 1)];
    if (text === undefined) throw new Error(`fatal: path '${spec}' does not exist`);
    return text;
  };
  return async (args, input) => {
    if (args[0] === "show") return show(args[1]!);
    if (args[0] === "merge-base") return "base\n";
    if (args[0] === "diff") {
      if (fail.diff) throw new Error("diff failed");
      const [a, b] = [at(args[3]!), at(args[4]!)];
      return args.slice(args.indexOf("--") + 1).filter((path) => a[path] !== b[path]).join("\0");
    }
    if (args[0] === "ls-tree") {
      if (fail.lsTree) throw new Error("ls-tree failed");
      return Object.keys(at(args[4]!)).filter((path) => path.startsWith("src/")).join("\0");
    }
    if (args[0] === "cat-file") {
      return (input ?? "").split("\n").filter(Boolean).map((spec) => {
        const text = show(spec);
        return `0000 blob ${Buffer.byteLength(text)}\n${text}\n`;
      }).join("");
    }
    throw new Error(`unexpected git ${args.join(" ")}`);
  };
}

/** The ledger steps a source emits, as the ratchet's scan answers: every STEP("name") call. */
const scan = async (sources: { path: string; text: string }[]) =>
  new Set(sources.flatMap((source) => [...source.text.matchAll(/STEP\("([^"]+)"\)/g)].map((m) => m[1]!)));

const ledger = (writeOnly: string[], recordOnly: Record<string, string>) =>
  `${JSON.stringify({ _comment: "fixture", writeOnly, recordOnly }, null, 2)}\n`;

const BASE: Tree = {
  [WRITE_ONLY_LEDGER_BASELINE]: ledger(["old.step"], {}),
  "src/a.ts": `export const a = () => STEP("main.step");\n`,
};
const NEW_SOURCE = `export const a = () => STEP("main.step");\nexport const b = () => STEP("new.step");\n`;

async function judge(files: string[], head: Tree, diffPaths: string[], fail: { lsTree?: boolean; diff?: boolean } = {}, base = BASE) {
  const git = fakeGit({ base, head }, fail);
  const admission = await admittedOutsideScope({ files, diffPaths, mergeBase: "base", headSha: "head", git, scan });
  const judged = diffPaths.filter((path) => !admission.paths.has(path));
  return { admission, refusal: canonicalScopeRefusal(TASK, { outcome: "found", files }, judged, false),
    unfiltered: canonicalScopeRefusal(TASK, { outcome: "found", files }, diffPaths, false) };
}

test("W1-T17470 criterion 1: a recordOnly row with a reason for a step the PR's own src/ change adds is admitted and named", async () => {
  const head = { [WRITE_ONLY_LEDGER_BASELINE]: ledger(["old.step"], { "new.step": "read by the operator's dashboard" }), "src/a.ts": NEW_SOURCE };
  const { admission, refusal, unfiltered } = await judge(["src/a.ts"], head, ["src/a.ts", WRITE_ONLY_LEDGER_BASELINE]);
  assert.equal(unfiltered?.defect, "canonical-task-scope-exceeded", "the plain path filter alone refuses the ledger");
  assert.deepEqual([...admission.paths], [WRITE_ONLY_LEDGER_BASELINE], admission.notes.join("\n"));
  assert.equal(refusal, undefined);
  assert.ok(admission.notes.some((note) => note === "self-serve baseline row admitted: new.step"), admission.notes.join("\n"));
});

test("W1-T17470 criterion 2: a baseline edit the self-serve judge refuses, or another undeclared path beside an admitted row, is still refused", async () => {
  const refusedEdits: Array<[string, Tree]> = [
    ["a writeOnly addition", { [WRITE_ONLY_LEDGER_BASELINE]: ledger(["old.step", "new.step"], {}), "src/a.ts": NEW_SOURCE }],
    ["a row for a step main already emits", { [WRITE_ONLY_LEDGER_BASELINE]: ledger(["old.step"], { "main.step": "why" }), "src/a.ts": NEW_SOURCE }],
    ["an empty reason", { [WRITE_ONLY_LEDGER_BASELINE]: ledger(["old.step"], { "new.step": " " }), "src/a.ts": NEW_SOURCE }],
  ];
  for (const [name, head] of refusedEdits) {
    const { admission, refusal } = await judge(["src/a.ts"], head, ["src/a.ts", WRITE_ONLY_LEDGER_BASELINE]);
    assert.equal(admission.paths.size, 0, name);
    assert.equal(refusal?.defect, "canonical-task-scope-exceeded", name);
    assert.match(refusal!.message, new RegExp(`"${WRITE_ONLY_LEDGER_BASELINE.replace(/\./g, "\\.")}"`), name);
  }
  const head = { [WRITE_ONLY_LEDGER_BASELINE]: ledger(["old.step"], { "new.step": "read by hand" }), "src/a.ts": NEW_SOURCE, "docs/x.md": "x" };
  const { admission, refusal } = await judge(["src/a.ts"], head, ["docs/x.md", "src/a.ts", WRITE_ONLY_LEDGER_BASELINE]);
  assert.ok(admission.paths.has(WRITE_ONLY_LEDGER_BASELINE));
  assert.equal(refusal?.defect, "canonical-task-scope-exceeded");
  assert.match(refusal!.message, /outside its merge-base scope: "docs\/x\.md"\./);
});

test("W1-T17470 criterion 3: an unreadable self-serve judgement leaves the baseline refused exactly as on origin/main", async () => {
  const head = { [WRITE_ONLY_LEDGER_BASELINE]: ledger(["old.step"], { "new.step": "read by hand" }), "src/a.ts": NEW_SOURCE };
  const diffPaths = ["src/a.ts", WRITE_ONLY_LEDGER_BASELINE];
  for (const fail of [{ lsTree: true }, { diff: true }]) {
    const { admission, refusal, unfiltered } = await judge(["src/a.ts"], head, diffPaths, fail);
    assert.equal(admission.paths.size, 0, JSON.stringify(fail));
    assert.equal(refusal?.defect, "canonical-task-scope-exceeded");
    assert.deepEqual(refusal, unfiltered);
  }
  const throwingScan = async () => { throw new Error("scanner crashed"); };
  const admission = await admittedOutsideScope({ files: ["src/a.ts"], diffPaths, mergeBase: "base", headSha: "head",
    git: fakeGit({ base: BASE, head }), scan: throwingScan });
  assert.equal(admission.paths.size, 0);
  assert.ok(admission.notes.some((note) => /refused: could not read the edit/.test(note)), admission.notes.join("\n"));
});

const PRECHECK = "scripts/census-precheck.mjs";
const SUITE = "test/review/new-suite.test.ts";
const element = (testFile: string, source: string, remedy: string) => `  // ${remedy}: run its suite.
  { testFile: "${testFile}",
    trigger: ({ changed }) => changed.some((p) => ["${source}", "${testFile}"].includes(p)),
    remedy: "${remedy}" },
`;
const precheck = (...elements: string[]) => `export const PRECHECK_PATH_TRIGGERED_SUITES = [
${elements.join("")}];

export function triggered(changed) {
  return PRECHECK_PATH_TRIGGERED_SUITES.filter((m) => m.trigger({ changed }));
}
`;
const ONE = element("test/a/one.test.ts", "src/one.ts", "one");
const TWO = element("test/a/two.test.ts", "src/two.ts", "two");
const NEW = element(SUITE, "src/new.ts", "new");

async function keyed(file: string, key: string, before: string, after: string | undefined, plain: string[] = ["src/new.ts"]) {
  const head: Tree = after === undefined ? {} : { [file]: after };
  const { admission, refusal } = await judge([...plain, `${file}#${key}`], head, [...plain, file], {}, { [file]: before });
  return { admission, refusal };
}

test("W1-T17470 criterion 4: a keyed grant admits the one census element or map property its key names, and nothing else changed", async () => {
  for (const after of [precheck(ONE, NEW, TWO), precheck(ONE, TWO, NEW), precheck(NEW, ONE, TWO)]) {
    const { admission, refusal } = await keyed(PRECHECK, SUITE, precheck(ONE, TWO), after);
    assert.deepEqual([...admission.paths], [PRECHECK], after);
    assert.equal(refusal, undefined);
    assert.ok(admission.notes.includes(`keyed grant admitted: ${PRECHECK}#${SUITE}`));
  }
  const exempt = (...rows: string[]) => `export const EXEMPT: Record<string, string> = {\n${rows.join("")}};\n`;
  const object = await keyed("test/census.ts", "src/k.ts", exempt(`  "src/a.ts": "why a",\n`),
    exempt(`  "src/a.ts": "why a",\n`, `  // the new module's own reason\n  "src/k.ts": "why k",\n`));
  assert.equal(object.refusal, undefined, object.admission.notes.join("\n"));
  const map = (...rows: string[]) => `export const ALLOWLIST = new Map([\n${rows.join("")}]);\n`;
  const mapped = await keyed("scripts/allow.mjs", "k", map(`  ["a", 1],\n`, `  ["k", 1],\n`), map(`  ["a", 1],\n`, `  ["k", 2],\n`));
  assert.equal(mapped.refusal, undefined, mapped.admission.notes.join("\n"));
  const last = await keyed("scripts/allow.mjs", "k", map(`  ["a", 1]\n`), map(`  ["a", 1],\n`, `  ["k", 2]\n`));
  assert.equal(last.refusal, undefined, last.admission.notes.join("\n"));
});

test("W1-T17470 criterion 5: a keyed grant refuses another element, code outside the key, an absent or repeated key, and an unparsable file", async () => {
  const base = precheck(ONE, TWO);
  const cases: Array<[string, string | undefined]> = [
    ["another element edited", precheck(ONE, NEW, TWO.replace(`remedy: "two"`, `remedy: "TWO"`))],
    ["code outside the key", precheck(ONE, NEW, TWO).replace("m.trigger({ changed })", "true")],
    ["the key absent at the head", precheck(ONE, TWO.replace(`remedy: "two"`, `remedy: "TWO"`))],
    ["the key repeated at the head", precheck(ONE, NEW, TWO, NEW)],
    ["the file unparsable at the head", `${precheck(ONE, NEW, TWO)}\nexport const = ;\n`],
    ["the file unreadable at the head", undefined],
  ];
  for (const [name, after] of cases) {
    const { admission, refusal } = await keyed(PRECHECK, SUITE, base, after);
    assert.equal(admission.paths.size, 0, name);
    assert.equal(refusal?.defect, "canonical-task-scope-exceeded", name);
    assert.match(refusal!.message, /outside its merge-base scope: "scripts\/census-precheck\.mjs"\./, name);
    assert.ok(admission.notes.some((note) => note.startsWith(`keyed grant ${PRECHECK}#${SUITE} not admitted:`)), name);
  }
  const plainGrant = await judge([PRECHECK, `${PRECHECK}#${SUITE}`], { [PRECHECK]: precheck(ONE, TWO, NEW) }, [PRECHECK], {}, { [PRECHECK]: base });
  assert.equal(plainGrant.admission.paths.size, 0, "a plain grant is the path filter's, never re-judged by key");
  assert.equal(plainGrant.refusal, undefined);
});

const KEYED_FILE = "src/config.ts";
const parameterPropertyFile = (value: number) =>
  `export class Config { constructor(public value: number) {} }\nexport const config = { target: ${value} };\n`;

test("W1-T18661 criterion 1: a keyed grant on a constructor parameter property is refused with a reason naming it", async () => {
  const { admission } = await keyed(KEYED_FILE, "target", parameterPropertyFile(1), parameterPropertyFile(2));
  assert.match(admission.notes[0]!, /^keyed grant src\/config\.ts#target not admitted: at the head: strip mode cannot read .*parameter property/);
  assert.doesNotMatch(admission.notes[0]!, /does not parse/);
});

test("W1-T18661 criterion 2: a keyed grant on a constructor parameter property still admits nothing", async () => {
  const { admission, refusal } = await keyed(KEYED_FILE, "target", parameterPropertyFile(1), parameterPropertyFile(2));
  assert.equal(admission.paths.size, 0);
  assert.equal(refusal?.defect, "canonical-task-scope-exceeded");
  assert.match(refusal!.message, /outside its merge-base scope: "src\/config\.ts"\./);
});

test("W1-T18661 criterion 3: an unparsable keyed file keeps the does-not-parse reason", async () => {
  const { admission } = await keyed(KEYED_FILE, "target", "export const config = { target: 1 };\n", "export const config = { target: };\n");
  assert.match(admission.notes[0]!, /^keyed grant src\/config\.ts#target not admitted: at the head: does not parse:/);
});

test("W1-T18661 criterion 4: an annotated TypeScript file with a confined keyed edit is still admitted", async () => {
  const annotated = (value: number) => `export const config: Record<string, number> = { target: ${value}, other: 0 };\n`;
  const { admission, refusal } = await keyed(KEYED_FILE, "target", annotated(1), annotated(2));
  assert.deepEqual([...admission.paths], [KEYED_FILE], admission.notes.join("\n"));
  assert.equal(refusal, undefined);
});

test("W1-T17470 criterion 7: renderFixPrompt names the self-serve baseline exception and the keyed grant's confinement", () => {
  const prompt = renderFixPrompt({
    task: { id: TASK, title: "scope admission", files: ["src/lib/review-scope-admission.ts"] },
    round: 1, branch: "run-W1-T17470-1", evidence: {}, ownerInstructions: [],
  });
  const lines = prompt.split("\n");
  const baseline = lines.indexOf("Never add a gate exclusion or baseline entry without the operator's explicit yes naming the exact path.");
  assert.ok(baseline >= 0);
  assert.equal(lines[baseline + 1], "Except: a recordOnly row with a reason for a step this PR adds needs no operator yes.");
  const key = lines.findIndex((line) => line.startsWith("For a census map key, request exact file#key scope"));
  assert.ok(key > baseline);
  assert.match(lines[key + 1]!, /^A keyed grant admits only an edit confined to that key/);
});
