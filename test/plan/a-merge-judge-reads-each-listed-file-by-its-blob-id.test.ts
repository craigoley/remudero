/**
 * W1-T17828 — THE MERGE JUDGE ASKS GIT FOR EACH LISTED FILE BY ITS BLOB ID.
 *
 * It listed the src and test population with every id, dropped the ids and asked `git cat-file --batch` for
 * `<rev>:<path>`. git walks the file's directory tree again for each such line: 15 s for this repository on
 * 2026-12-22, and 1 s for the same blobs by id. Every judged merge paid it, after its review had already passed.
 */
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { runStepsAsync, runStepsSync } from "#src/lib/git-push.js";
import { judgeMergedRatchets, readMergedRatchetInputsSteps, writeOnlyBaselineOnMergeSteps, type WriteOnlyBaselineInputs } from "#src/lib/merged-ratchet-verdict.js";
import { planSafetyGitSync, type PlanSafetyGit } from "#src/lib/plan-pr-merge-safety.js";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";

type Files = Record<string, string>;
const TARGET = { owner: "o", repo: "r", prNumber: 1 };
const rest = () => ({ base: { ref: "main" } });
const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;
const GATE_SCRIPT = "scripts/write-only-ledger-step-ratchet.mjs";
const WRITE_ONLY = "scripts/write-only-ledger-step-baseline.json";
/** Its first and last lines are far enough apart for each side of the merge to change one. */
const writeOnly = (first: string, last: string) => json({ first, a: 1, b: 2, c: 3, d: 4, e: 5, last });
/** A template, so this file's own text carries no relative import (W1-T9864). */
const importLine = (specifier: string) => `import ${JSON.stringify(specifier)};\n`;
const depsLine = (name: string) => `${["export", "interface", `${name}Deps`].join(" ")} {}\n`;

/** Files whose names or bytes a by-id read could frame wrongly. */
const START: Files = {
  "scripts/fixture-copy-baseline.json": json({ gitInitSites: 0, gitInitFiles: 0, repoBuilderFunctionNames: 0, fakeGithubBuilderNames: 0,
    fakeGithubBuilderFiles: 0, ghPathShimFiles: 0, ledgerHelperNames: 0 }),
  "scripts/deps-interface-baseline.json": json({ depsInterfaceCount: 1, inlineSeamCount: 0, aliasedSeamCount: 0 }),
  "scripts/clock-signature-baseline.json": json({ "src/clock.ts": { legacy: 0, dateNow: 1, newDate: 0 } }),
  "scripts/affected-reach-baseline.json": json({ importerCount: 99, largestScc: 99, medianReachPercent: 100, importers: [], resolution: "package-imports" }),
  [GATE_SCRIPT]: "export {};\n",
  [WRITE_ONLY]: writeOnly("pr", "main"),
  "src/one.ts": depsLine("One"),
  "src/empty.ts": "",
  "src/no-newline.ts": "export const tail = 1;",
  "src/wide — name.ts": "export const wide = \"é — 語\";\n",
  "test/a missing/b.test.ts": importLine("../../src/one.js"),
  "test/c.test.ts": "export {};\n",
};
/** The population and the reach tree, less what the merge lands. */
const LISTED = ["src/empty.ts", "src/no-newline.ts", "src/one.ts", "src/wide — name.ts", "test/a missing/b.test.ts", "test/c.test.ts"];

function commit(repo: GitRepo, files: Files, message: string): string {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  }
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", message);
  return repo.git("rev-parse", "HEAD");
}

/** The PR lands one source and one test file. Main moved past its base, and both sides changed the write-only baseline,
 *  the one refresh cause on which that gate reads the merge. */
function merge(t: TestContext) {
  const origin = gitRepo({ scope: t, kind: "judge-by-id" });
  mkdirSync(join(origin.dir, "src"), { recursive: true });
  symlinkSync("one.ts", join(origin.dir, "src/link.ts"));
  const base = commit(origin, START, "m0");
  origin.git("checkout", "-q", "-b", "pr");
  const headSha = commit(origin, { "src/land.ts": `${importLine("./one.js")}${depsLine("Land")}`, "test/land.test.ts": importLine("../src/land.js"),
    [WRITE_ONLY]: writeOnly("pr changed", "main") }, "pr");
  origin.git("update-ref", "refs/pull/1/head", headSha);
  origin.git("checkout", "-q", "main");
  assert.equal(origin.git("rev-parse", "HEAD"), base);
  const mainSha = commit(origin, { "docs/note.md": "main moved on\n", [WRITE_ONLY]: writeOnly("pr", "main changed") }, "m1");
  const local = gitRepo({ scope: t, cloneFrom: origin.dir, kind: "judge-by-id-local" });
  return { local, headSha, mainSha, idOf: (path: string) => origin.git("rev-parse", `${mainSha}:${path}`) };
}

/** The production git runner, with every batch request line it was handed. */
function recording(dir: string): { run: PlanSafetyGit; lines: string[] } {
  const real = planSafetyGitSync(dir);
  const lines: string[] = [];
  return { lines, run: (args, stdin) => {
    if (args[0] === "cat-file" && args[1]!.startsWith("--batch")) lines.push(...(stdin ?? "").split("\n").filter(Boolean));
    return real(args, stdin);
  } };
}

/** The same runner, asking for every blob as `<rev>:<path>`, the way the judge asked before. */
function byPath(dir: string): PlanSafetyGit {
  const real = planSafetyGitSync(dir);
  return (args, stdin) => args[0] === "cat-file" && args[1]!.startsWith("--batch=")
    ? real(["cat-file", "--batch"], (stdin ?? "").split("\n").map((l) => l.slice(l.indexOf(" ") + 1)).join("\n"))
    : real(args, stdin);
}

const read = (run: PlanSafetyGit) => runStepsSync(readMergedRatchetInputsSteps(TARGET, rest, run));
/** What the judge is handed, with each path's text on the two trees in place of the readers and the bytes behind them. */
const comparable = (run: PlanSafetyGit) => {
  const input = read(run);
  if (!("blobs" in input) || input.blobs === undefined) assert.fail(`the read gave no texts: ${JSON.stringify(input)}`);
  const paths = [...input.blobs.main.keys(), ...input.blobs.printed.flatMap((batch) => batch.paths)];
  const main = new Map(paths.map((path) => [path, input.readMain(path)]));
  return { ...input, blobs: undefined, main, merged: new Map(paths.map((path) => [path, input.readMerged(path)])), readMerged: undefined, readMain: undefined };
};
const askedById = (lines: string[]) => lines.filter((l) => /^[0-9a-f]{40,64} /.test(l));

test("W1-T17828 criterion 1: every file the merge leaves alone is asked for by its blob id", (t) => {
  const { local, mainSha, idOf } = merge(t);
  const { run, lines } = recording(local.dir);
  const j = judgeMergedRatchets(read(run));
  for (const gate of ["fixture-copy", "deps-interface", "affected-reach"]) assert.ok(j.counted.includes(gate), `control: ${gate} was counted: ${j.reason ?? ""}`);
  for (const path of LISTED) {
    assert.deepEqual(lines.filter((l) => l.endsWith(`:${path}`)), [`${idOf(path)} ${mainSha}:${path}`], `${path} is asked for once, by id`);
  }
  assert.ok(!lines.some((l) => l.endsWith(":src/link.ts")), "a symlink is still not read");
});

test("W1-T17828 criterion 2: the texts and the judgement equal the ones read by path", (t) => {
  const { local } = merge(t);
  const { run, lines } = recording(local.dir);
  const byId = comparable(run);
  assert.ok(askedById(lines).length >= LISTED.length, "control: this read asked by id");
  for (const path of LISTED) assert.equal(byId.main.get(path), START[path], path);
  assert.deepEqual(byId, comparable(byPath(local.dir)));
  assert.deepEqual(judgeMergedRatchets(read(run)), judgeMergedRatchets(read(byPath(local.dir))));
});

test("W1-T17828 criterion 3: the write-only ledger gate reads the merged src by id and is handed the same inputs", async (t) => {
  const { local, headSha } = merge(t);
  const inputs = async (run: PlanSafetyGit): Promise<WriteOnlyBaselineInputs> => {
    let seen: WriteOnlyBaselineInputs | undefined;
    const j = await runStepsAsync(writeOnlyBaselineOnMergeSteps(TARGET, headSha, rest, run, (input) => { seen = input; return { verdict: "refused" }; }));
    assert.ok(seen, j.reason);
    return seen;
  };
  const { run, lines } = recording(local.dir);
  const byId = await inputs(run);
  assert.deepEqual(byId.sources.map((s) => s.path), ["src/empty.ts", "src/land.ts", "src/no-newline.ts", "src/one.ts", "src/wide — name.ts"]);
  assert.equal(askedById(lines).length, byId.sources.length, "one id for each merged source file");
  assert.deepEqual(byId, await inputs(byPath(local.dir)));
});
