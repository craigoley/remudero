import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { readRenameDodgeRound, renameDodgeRefusal, renamePairs } from "#src/lib/fix-round-rename-dodge.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const SOURCE = "src/lib/a.ts";
const READER = "test/census.test.ts";

/** Commit `before` and the readers, leave `after` in the worktree, and judge that round as the fix lane does. */
async function judge(t: TestContext, before: string, after: string, readers: Record<string, string>, source = SOURCE) {
  const repo = gitRepo({ scope: t, kind: "rename-dodge-scope" });
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  };
  for (const [path, text] of Object.entries({ ...readers, [source]: before })) put(path, text);
  repo.git("add", "-A");
  repo.git("commit", "-qm", "seed the source and its readers");
  const base = repo.git("rev-parse", "HEAD");
  put(source, after);
  const input = await readRenameDodgeRound(repo.dir, base);
  assert.ok(input, "the round holds a rename");
  return { input, refusal: await renameDodgeRefusal(input), repo, base };
}

const holding = (name: string) => `// reads no particular file\nconst pattern = /\\b${name}\\b/;\n`;
// Fixture imports take the specifier as a value, so this file's own text carries no relative one (W1-T9864).
const imports = (name: string, spec: string) => `import { ${name} } from ${JSON.stringify(spec)};`;
const loads = (spec: string) => `import ${JSON.stringify(spec)};`;
const refused = (old: string, next: string, ...at: string[]) =>
  `census-rename-dodge: ${old} → ${next} leaves an unchanged reader at ${at.join(", ")}`;

const drain = (list: string, item: string) => `export function drain(${list}: string[]) {
  const seen: string[] = [];
  for (const id of ${list}) {
    const ${item} = id.trim();
    seen.push(${item});
  }
  return seen;
}
`;

test("W1-T16289 criterion 1: a loop-local const and a parameter rename past a reader that never names the file", async (t) => {
  const reader = 'import { test } from "node:test";\ntest("the session replays its prs", () => assert.match("", /session of prs/));\n';
  const { input, refusal, repo, base } = await judge(t, drain("prs", "session"), drain("ordered", "runId"), { [READER]: reader });
  assert.deepEqual([...input.pairs].sort((a, b) => a.old.localeCompare(b.old)), [
    { old: "prs", next: "ordered", localTo: [SOURCE] },
    { old: "session", next: "runId", localTo: [SOURCE] },
  ]);
  assert.deepEqual(await input.listReaders("session"), [READER], "control: the reader is listed for the old name");
  assert.equal(refusal, undefined);
  repo.git("commit", "-qam", "rename the locals");
  const committed = await readRenameDodgeRound(repo.dir, base, "HEAD");
  assert.ok(committed);
  assert.equal(await renameDodgeRefusal(committed), undefined);
});

test("W1-T16289 criterion 2: moving a top-level function's call sites behind an alias is still refused", async (t) => {
  const before = `function publishLocked(id: string) { return id; }
export function call(id: string) {
  return publishLocked(id);
}
export function other(publishLocked: string) { return publishLocked; }
`;
  const after = before.replace("function publishLocked(id", "function publishImpl(id")
    .replace("export function call", "const publishLocked = publishImpl;\nexport function call")
    .replace("return publishLocked(id)", "return publishImpl(id)");
  const reader = "// This census reads the call sites.\nconst publishCall = /\\bpublishLocked\\(/g;\n";
  const expected = refused("publishLocked", "publishImpl", `${READER}:2`);
  assert.equal((await judge(t, before, after, { [READER]: reader })).refusal, expected);
  // With the declaration left alone, each moved call site still resolves to the top-level function.
  const callsOnly = before.replace("return publishLocked(id)", "return publishImpl(id)");
  assert.equal((await judge(t, before, callsOnly, { [READER]: reader })).refusal, expected);
  // Control: the parameter of the same spelling is local, so renaming only it passes the same reader.
  const parameterOnly = before.replace("other(publishLocked: string) { return publishLocked;", "other(label: string) { return label;");
  assert.equal((await judge(t, before, parameterOnly, { [READER]: reader })).refusal, undefined);
});

test("W1-T16289 criterion 3: a reader that names the renamed file still refuses a local rename, and only it is named", async (t) => {
  const literal = "const pattern = /session/;\n";
  const naming = {
    "test/by-path.test.ts": `const file = "${SOURCE}";\n${literal}`,
    "test/by-bare-path.test.ts": `const file = "src/lib/a";\n${literal}`,
    "test/by-specifier.test.ts": `import { drain } from "#src/lib/a.js";\n${literal}`,
    "test/by-relative-specifier.test.ts": `${imports("drain", "./a.js")}\n${literal}`,
    "test/by-joined-specifier.test.ts": `await import(["#src/lib", "a.js"].join("/"));\n${literal}`,
    "test/by-extensionless-specifier.test.ts": `${imports("drain", "../lib/a")}\n${literal}`,
    "test/by-regex-path.test.ts": `const file = /lib\\/a\\.ts/;\n${literal}`,
  };
  const elsewhere = {
    "test/other-file.test.ts": `${["#src/lib/alerts.js", "./data.js", "./b.a.js"].map(loads).join("\n")}\n${literal}`,
    "test/no-file.test.ts": `// a session, as a reader of nothing in particular\n${literal}`,
  };
  const { refusal } = await judge(t, drain("prs", "session"), drain("prs", "runId"), { ...naming, ...elsewhere });
  assert.equal(refusal, refused("session", "runId", ...Object.keys(naming).sort().map((path) => `${path}:2`)));
});

test("W1-T16289 criterion 4: a pair whose binding scope cannot be read is refused as before", async (t) => {
  const expected = refused("session", "runId", `${READER}:2`);
  const readers = { [READER]: holding("session") };
  for (const [path, source] of [
    ["scripts/a.sh", 'drain() {\n  local session="$1"\n  echo "$session"\n}\n'],
    ["scripts/a.py", "def drain(session):\n    return session\n"],
    // Strip-only type erasure refuses a parameter property, and acorn refuses the unclosed block.
    ["src/lib/property.ts", "export class Box { constructor(private id: string) {} }\nexport function drain(session: string) { return session; }\n"],
    ["src/lib/broken.mjs", "export function drain(session) { return session; }\nfunction open( {\n"],
  ] as const) {
    await t.test(path, async (sub) => {
      const { input, refusal } = await judge(sub, source, source.replace(/\bsession\b/g, "runId"), readers, path);
      assert.deepEqual(input.pairs, [{ old: "session", next: "runId" }]);
      assert.equal(refusal, expected);
    });
  }
  const diff = [`diff --git a/${SOURCE} b/${SOURCE}`, "@@ -1 +1 @@",
    "-export function drain(session: string) { return session; }",
    "+export function drain(runId: string) { return runId; }"].join("\n");
  const pairs = renamePairs(diff);
  assert.deepEqual(pairs, [{ old: "session", next: "runId" }]);
  assert.equal(await renameDodgeRefusal({
    pairs, changedPaths: new Set(), listReaders: () => [READER], readFile: () => holding("session"),
  }), expected);
  // Control: the same rename read from a base tree the parser accepts is excused.
  const readable = "export function drain(session: string) { return session; }\n";
  assert.equal((await judge(t, readable, readable.replace(/\bsession\b/g, "runId"), readers)).refusal, undefined);
});

test("only a parameter or a variable declared inside a function body is excused by scope", async (t) => {
  const local: Record<string, string> = {
    "var hoisted above its block": "export function f() { use(old); { var old = 1; } }",
    "catch binding": "export function f() { try { use(); } catch (old) { use(old); } }",
    "classic for binding": "export function f() { for (let old = 0; old < 2; old++) use(old); }",
    "switch binding": "export function f(n) { switch (n) { case 1: { const old = n; use(old); } } }",
    "destructured array, rest and default": "export function f([old = 1], ...rest) { use(old); }",
    "renamed object property binding": "export function f({ key: old, ...rest }) { use(old); }",
    "object rest": "export function f({ key, ...old }) { use(old); }",
    "default of a shorthand": "export function f(old) { const { key = old } = box; }",
    "computed member and keys": "export function f(old) { use(box[old], { [old]: 1 }); class C { [old] = 1; [old]() {} } }",
    "closure": "export const f = (old) => () => old;",
    "static block in a function": "export function f() { class C { static { const old = 1; use(old); } } }",
  };
  const notLocal: Record<string, string> = {
    "top-level const": "const old = 1;\nuse(old);",
    "exported const": "export const old = 1;",
    "top-level loop binding": "for (const old of list) use(old);",
    "imported name": `${imports("old", "./b.js")}\nexport function f() { use(old); }`,
    "global": "export function f() { use(old); }",
    "property access": "export function f(box) { use(box.old); }",
    "object key": "export function f() { return { old: 1 }; }",
    "shorthand property": "export function f(old) { return { old }; }",
    "class member": "export class C { old() {} }",
    "class name": "export function f() { class old {} use(old); }",
    "class expression name": "export function f() { use(class old extends Base { m() { use(old); } }); }",
    "nested function declaration": "export function f() { function old() {} old(); }",
    "named function expression": "export function f() { use(function old() { old(); }); }",
    "label": "export function f() { old: for (;;) { break old; } }",
    "type member": "export interface Shape { old: string }",
    "local beside a property use": "export function f(old) { use(old, old.old); }",
  };
  for (const [excused, shapes] of [[true, local], [false, notLocal]] as const) {
    for (const [shape, text] of Object.entries(shapes)) {
      await t.test(shape, async (sub) => {
        const after = text.replace(/\bold\b/g, "next");
        const { refusal } = await judge(sub, `${text}\n`, `${after}\n`, { [READER]: holding("old") });
        assert.equal(refusal, excused ? undefined : refused("old", "next", `${READER}:2`));
      });
    }
  }
});

test("a name renamed in two files is excused only when it is local in both", async (t) => {
  const local = "export function f(old) { return old; }\n";
  for (const [second, expected] of [[local, undefined], ["const old = 1;\nuse(old);\n", refused("old", "next", `${READER}:2`)]] as const) {
    const repo = gitRepo({ scope: t, kind: "rename-dodge-two-files" });
    mkdirSync(join(repo.dir, "src"));
    mkdirSync(join(repo.dir, "test"));
    writeFileSync(join(repo.dir, "src/one.ts"), local);
    writeFileSync(join(repo.dir, "src/two.ts"), second);
    writeFileSync(join(repo.dir, READER), holding("old"));
    repo.git("add", "-A");
    repo.git("commit", "-qm", "seed two sources");
    const base = repo.git("rev-parse", "HEAD");
    writeFileSync(join(repo.dir, "src/one.ts"), local.replace(/\bold\b/g, "next"));
    writeFileSync(join(repo.dir, "src/two.ts"), second.replace(/\bold\b/g, "next"));
    const input = await readRenameDodgeRound(repo.dir, base);
    assert.ok(input);
    assert.equal(await renameDodgeRefusal(input), expected);
  }
});
