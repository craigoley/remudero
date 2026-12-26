// Each typecheck path reads only the MergedTypecheckPorts it names: the commit preflight (typecheckPartialRepair) reads
// git, typecheck, spawn and testSlot and never mainRef; only mergedHeadTypechecks resolves mainRef.
// FIXTURES ONLY: every repo and link lives under the git-repo helper's tmp dir.

import assert from "node:assert/strict";
import { symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { defaultMergeProbeGit, mergedHeadTypechecks, typecheckPartialRepair, type MergeProbeGit, type MergedTypecheckPorts } from "#src/lib/merge-probe.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const TSCONFIG = JSON.stringify({
  compilerOptions: { target: "ES2022", module: "esnext", moduleResolution: "bundler", strict: true, types: ["node"], skipLibCheck: true, noEmit: true },
  include: ["*.ts"],
});

/** A real repo with a committed tsconfig and a node_modules link to the harness install. */
function fixture() {
  const repo = gitRepo({ kind: "typecheck-ports" });
  writeFileSync(join(repo.dir, ".gitignore"), "node_modules\n");
  writeFileSync(join(repo.dir, "tsconfig.json"), TSCONFIG);
  writeFileSync(join(repo.dir, "a.ts"), "export const a = 1;\n");
  repo.git("add", ".gitignore", "tsconfig.json", "a.ts");
  repo.git("commit", "-q", "-m", "base");
  symlinkSync(join(REPO_ROOT, "node_modules"), join(repo.dir, "node_modules"));
  const tree = repo.git("rev-parse", "HEAD^{tree}").trim();
  return { repo, tree };
}

const MAIN_REF = "refs/heads/never-resolved-by-the-preflight";

test("the commit preflight resolves no main ref through its git port even when mainRef is supplied", async () => {
  const { repo, tree } = fixture();
  const real = defaultMergeProbeGit(repo.dir);
  const calls: string[][] = [];
  const git: MergeProbeGit = (args) => {
    calls.push([...args]);
    return real(args);
  };
  const typechecked: string[] = [];
  const ports: MergedTypecheckPorts = {
    git, mainRef: MAIN_REF,
    typecheck: async (dir) => {
      typechecked.push(dir);
      return { status: 0, output: "", timedOut: false };
    },
  };
  const result = await typecheckPartialRepair(repo.dir, tree, ports);
  assert.deepEqual(result, { outcome: "passes" });
  assert.equal(typechecked.length, 1);
  assert.ok(calls.length > 0, "the preflight materialised the tree through the git port");
  assert.ok(!calls.some((args) => args[0] === "rev-parse"), `no rev-parse: ${JSON.stringify(calls)}`);
  assert.ok(!calls.some((args) => args.includes(MAIN_REF) || args.includes("origin/main")), `no main ref: ${JSON.stringify(calls)}`);
});

test("an injected typecheck port makes the commit preflight start no harness tsc", async () => {
  const { repo, tree } = fixture();
  let typechecks = 0;
  const ports: MergedTypecheckPorts = {
    typecheck: async () => {
      typechecks++;
      return { status: 0, output: "", timedOut: false };
    },
    spawn: (() => {
      throw new Error("the harness tsc must not start");
    }) as unknown as MergedTypecheckPorts["spawn"],
  };
  const result = await typecheckPartialRepair(repo.dir, tree, ports);
  assert.deepEqual(result, { outcome: "passes" });
  assert.equal(typechecks, 1);
});

test("the push-side merge probe resolves the mainRef it was given and skips by that name when unreadable", async () => {
  const { repo } = fixture();
  const real = defaultMergeProbeGit(repo.dir);
  const resolved: string[] = [];
  const git: MergeProbeGit = (args) => {
    if (args[0] === "rev-parse" && args[1] === MAIN_REF) {
      resolved.push(args[1]);
      return { status: 1, stdout: "", stderr: "unknown revision" };
    }
    return real(args);
  };
  const result = await mergedHeadTypechecks(repo.dir, { git, mainRef: MAIN_REF });
  assert.deepEqual(resolved, [MAIN_REF]);
  assert.deepEqual(result, { outcome: "skipped", reason: `${MAIN_REF} unreadable` });
});
