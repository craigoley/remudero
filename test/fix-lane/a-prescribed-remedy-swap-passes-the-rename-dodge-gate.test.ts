import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { CENSUS_REMEDY_SWAPS, declaredRemedySwap } from "#src/lib/census-remedy-swaps.js";
import { readRenameDodgeRound, renameDodgeRefusal } from "#src/lib/fix-round-rename-dodge.js";
import * as worktreeGit from "#src/lib/worktree-git.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const FROM = "hostWorktreeGit";
const TO = "hostWorktreeGitAsync";
const LEAF = "src/lib/worktree-git.ts";
const CENSUS = "test/census.test.ts";
const SCRIPT = "scripts/census.mjs";

// Fixture text is data: each reader spells the old name inside a literal, the shape a census regex has.
const censusReader = `// This census reads the call sites.\nconst call = /\\b${FROM}\\(/g;\n`;
const scriptReader = `// This script names the leaf.\nconst leaf = "${FROM}";\n`;
const exporting = (...names: string[]) => names.map((name, i) =>
  `export ${i % 2 === 1 ? "async " : ""}function ${name}(dir: string, args: readonly string[]) { return [dir, ...args].join(" "); }\n`).join("");
const refused = (old: string, next: string) =>
  `census-rename-dodge: ${old} → ${next} leaves an unchanged reader at ${CENSUS}:2, ${SCRIPT}:2`;

/** The gate's input for one pair, with readers that name FROM and a leaf module the caller supplies. */
function round(old: string, next: string, leaf: string | (() => never)) {
  const reads: string[] = [];
  const files: Record<string, string> = { [CENSUS]: censusReader, [SCRIPT]: scriptReader };
  return {
    reads,
    input: {
      pairs: [{ old, next }],
      changedPaths: new Set<string>(),
      listReaders: (name: string) => name === FROM ? [CENSUS, SCRIPT] : [],
      readFile(path: string) {
        reads.push(path);
        if (path === LEAF) return typeof leaf === "string" ? leaf : leaf();
        const text = files[path];
        if (text === undefined) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
        return text;
      },
    },
  };
}

test("W1-T17481 criterion 1: the declared hostWorktreeGit → hostWorktreeGitAsync swap passes while both stay exported", async () => {
  assert.deepEqual(declaredRemedySwap(FROM, TO), CENSUS_REMEDY_SWAPS[0]);
  const { input, reads } = round(FROM, TO, exporting(FROM, TO));
  assert.equal(await renameDodgeRefusal(input), undefined);
  assert.ok(reads.includes(LEAF), "the gate read the declaring module from the round's tree");
  // Control: the same readers are judged, and they refuse a swap no entry declares.
  assert.equal(await renameDodgeRefusal(round(FROM, "hostGitRun", exporting(FROM, TO)).input), refused(FROM, "hostGitRun"));
});

test("W1-T17481 criterion 2: an undeclared pair still refuses and names the same unchanged readers", async () => {
  for (const [old, next] of [
    [FROM, "hostGitRun"],
    [FROM, "hostWorktreeGitSync"],
  ] as const) {
    assert.equal(declaredRemedySwap(old, next), undefined, `${old} → ${next} is not declared`);
    const leaf = exporting(FROM, TO, next);
    const { input, reads } = round(old, next, leaf);
    assert.equal(await renameDodgeRefusal(input), refused(old, next));
    assert.ok(!reads.includes(LEAF), "an undeclared pair never consults the declaring module");
  }
});

test("W1-T17481 criterion 3: a declared pair refuses when the definition is gone or the module cannot be read", async () => {
  const expected = refused(FROM, TO);
  const cases: Record<string, string | (() => never)> = {
    "from renamed": exporting("hostWorktreeGitBlocking", TO),
    "from removed": exporting(TO),
    "from no longer exported": `function ${FROM}(dir: string) { return dir; }\n${exporting(TO)}`,
    "to missing": exporting(FROM),
    "module unreadable": () => { throw Object.assign(new Error(`ENOENT: ${LEAF}`), { code: "ENOENT" }); },
  };
  for (const [label, leaf] of Object.entries(cases)) {
    const { input, reads } = round(FROM, TO, leaf);
    assert.equal(await renameDodgeRefusal(input), expected, label);
    assert.ok(reads.includes(LEAF), `${label}: the gate consulted the declaring module`);
  }
});

test("W1-T17481 criterion 4: a real round that swaps one hostWorktreeGit call passes the pre-push gate", async (t) => {
  const repo = gitRepo({ scope: t, kind: "remedy-swap" });
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  };
  const caller = "src/lib/status.ts";
  const calling = (name: string) => `import { ${name} } from ${JSON.stringify("./worktree-git.js")};\n` +
    `export async function status(dir: string) {\n  return ${name}(dir, ["status"]);\n}\n`;
  put(LEAF, exporting(FROM, TO));
  put(caller, calling(FROM));
  put(CENSUS, censusReader);
  repo.git("add", "-A");
  repo.git("commit", "-qm", "seed the leaf, its caller and a census reader");
  const base = repo.git("rev-parse", "HEAD");
  put(caller, calling(TO));
  repo.git("commit", "-qam", "swap the call for the remedy the census prescribes");
  const input = await readRenameDodgeRound(repo.dir, base, "HEAD");
  assert.ok(input, "the round holds a rename the gate judges");
  assert.deepEqual(input.pairs, [{ old: FROM, next: TO }]);
  assert.deepEqual(await input.listReaders(FROM), [CENSUS], "control: the unchanged census reader is listed");
  assert.equal(await renameDodgeRefusal(input), undefined);
  // Control: the same round refuses once the leaf in the round's tree stops exporting the old name.
  put(LEAF, exporting(TO));
  repo.git("commit", "-qam", "drop the synchronous leaf");
  const dropped = await readRenameDodgeRound(repo.dir, base, "HEAD");
  assert.ok(dropped);
  assert.equal(await renameDodgeRefusal(dropped), `census-rename-dodge: ${FROM} → ${TO} leaves an unchanged reader at ${CENSUS}:2`);
});

/** Each module an entry names as `definedIn`, imported literally; a new entry's module joins this map. */
const DECLARING_MODULES: Readonly<Record<string, Readonly<Record<string, unknown>>>> = { [LEAF]: worktreeGit };

test("W1-T17481 criterion 5: every declared swap is pinned to censuses that name it and a module that exports it", async () => {
  assert.ok(CENSUS_REMEDY_SWAPS.length > 0, "control: the declaration holds entries");
  for (const swap of CENSUS_REMEDY_SWAPS) {
    assert.ok(swap.censuses.length > 0, `${swap.from} → ${swap.to} names a census`);
    for (const census of swap.censuses) {
      const path = join(REPO_ROOT, census);
      assert.ok(existsSync(path), `${census} exists`);
      const text = readFileSync(path, "utf8");
      for (const name of [swap.from, swap.to]) {
        assert.ok(new RegExp(`(?<![\\w$])${name}(?![\\w$])`).test(text), `${census} names ${name}`);
      }
    }
    const leaf = DECLARING_MODULES[swap.definedIn];
    assert.ok(leaf, `${swap.definedIn} is imported here, so its exports are checked as loaded`);
    assert.equal(typeof leaf[swap.from], "function", `${swap.definedIn} exports ${swap.from}`);
    assert.equal(typeof leaf[swap.to], "function", `${swap.definedIn} exports ${swap.to}`);
    // The production gate reads the same module from the checkout and finds both declarations.
    assert.equal(await renameDodgeRefusal({
      pairs: [{ old: swap.from, next: swap.to }],
      changedPaths: new Set(),
      listReaders: () => [CENSUS],
      readFile: (path) => path === CENSUS ? `const call = /\\b${swap.from}\\(/g;\n` : readFileSync(join(REPO_ROOT, path), "utf8"),
    }), undefined);
  }
});
