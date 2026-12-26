/**
 * The import-cycle check in hooks/pre-push wrote both commits out in full and scanned each one on every push: about 30 s
 * of CPU, when four in five of the last 120 merges added no import at all. It now reads the edited files alone first,
 * and scans the pushed tree, then the base, only when an edge could be new. These tests count the scans.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

/** A fixture module's sibling specifier, built so this file's own source names no location-relative import. */
const near = (path: string): string => `.${"/"}${path}`;
const up = (path: string): string => `.${"."}/${path}`;
const NEW_RING = /^cycle-ratchet: src\/lib\/a\.ts -> src\/lib\/b\.ts$/m;
const NO_IMPORT = /cycle-ratchet — this diff adds no parsed import edge under src\/, skipped \(a named skip, NOT a pass\)/;

/** A gate checkout whose scanner notes each run and then runs for real. */
function fixture(): GitRepo {
  const repo = gitRepo({ kind: "quiet-push" });
  const { dir } = repo;
  for (const path of ["hooks/pre-push", ".dependency-cruiser.cjs", "scripts/cycle-ratchet.mjs", "scripts/cycle-baseline.json"]) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    copyFileSync(join(REPO_ROOT, path), join(dir, path));
  }
  const installed = join(REPO_ROOT, "node_modules");
  mkdirSync(join(dir, "node_modules", ".bin"), { recursive: true });
  for (const name of readdirSync(installed)) {
    if (!name.startsWith(".")) symlinkSync(join(installed, name), join(dir, "node_modules", name));
  }
  const scanner = join(dir, "node_modules", ".bin", "depcruise");
  writeFileSync(scanner, `#!/bin/sh\necho "\${PWD##*/}" >> "${dir}/.scans"\nexec "${join(installed, ".bin", "depcruise")}" "$@"\n`);
  chmodSync(scanner, 0o755);
  writeFileSync(join(dir, ".gitignore"), "node_modules\n.scans\n");
  commit(repo, "tsconfig.json", JSON.stringify({ compilerOptions: { module: "nodenext", moduleResolution: "nodenext" } }));
  commit(repo, "src/lib/a.ts", `import { b } from "${near("b.js")}";\nexport const a = () => b;\n`);
  commit(repo, "src/lib/b.ts", "export const b = 1;\n");
  commit(repo, "src/lib/c.ts", "export const c = 2;\n");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  return repo;
}

function commit(repo: GitRepo, path: string, text: string): void {
  mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
  writeFileSync(join(repo.dir, path), text);
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", `edit ${path}`);
}

/** Push HEAD as a new branch; `scans` names the trees the scanner read, in order. */
function push(repo: GitRepo): { status: number | null; stderr: string; scans: string[] } {
  const log = join(repo.dir, ".scans");
  rmSync(log, { force: true });
  const ref = "refs/heads/run-unfiled-1";
  const res = spawnSync("sh", [join(repo.dir, "hooks", "pre-push")], {
    cwd: repo.dir, encoding: "utf8", input: `${ref} ${repo.git("rev-parse", "HEAD")} ${ref} ${"0".repeat(40)}\n`,
    env: { PATH: process.env.PATH ?? "", HOME: repo.dir, TMPDIR: repo.dir, RMD_PREPUSH_GATES: "1" },
  });
  return {
    status: res.status, stderr: res.stderr ?? "",
    scans: existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [],
  };
}

test("a push whose edited files keep the imports they had scans no tree", () => {
  const repo = fixture();
  try {
    commit(repo, "src/lib/a.ts", `import { b } from "${near("b.js")}";\nexport const a = () => b + 1;\n`);
    commit(repo, "docs/note.md", "text\n");
    commit(repo, "test/new.test.ts", `import { a } from "${up("src/lib/a.js")}";\na();\n`);
    const { status, stderr, scans } = push(repo);
    assert.equal(status, 0, stderr);
    assert.match(stderr, NO_IMPORT);
    assert.deepEqual(scans, []);
  } finally { repo.cleanup(); }
});

test("a push that adds an import scans its own tree, and the base only when a ring is there", () => {
  const repo = fixture();
  try {
    commit(repo, "src/lib/c.ts", `import { b } from "${near("b.js")}";\nexport const c = () => b;\n`);
    const clean = push(repo);
    assert.equal(clean.status, 0, clean.stderr);
    assert.deepEqual(clean.scans, ["head"], clean.stderr);

    commit(repo, "src/lib/b.ts", `export const viaA = async () => (await import("${near("a.js")}")).a;\nexport const b = 1;\n`);
    const ring = push(repo);
    assert.equal(ring.status, 1, ring.stderr);
    assert.match(ring.stderr, NEW_RING);
    assert.deepEqual(ring.scans, ["head", "base"], ring.stderr);
  } finally { repo.cleanup(); }
});

test("a push that adds, renames or relinks a file is scanned even when no edited file gains an import", () => {
  const cases: Array<[string, (repo: GitRepo) => void]> = [
    ["an added module", (repo) => commit(repo, "src/lib/d.ts", "export const d = 1;\n")],
    ["a package manifest", (repo) => commit(repo, "package.json", JSON.stringify({ imports: { "#b": near("src/lib/b.ts") } }))],
    ["a link", (repo) => {
      symlinkSync("lib", join(repo.dir, "src", "linked"));
      repo.git("add", "-A");
      repo.git("commit", "-q", "-m", "link");
    }],
    ["a renamed module", (repo) => {
      repo.git("mv", "src/lib/c.ts", "src/lib/moved.ts");
      repo.git("commit", "-q", "-m", "move");
    }],
    ["a file in a form the quick reader does not list", (repo) =>
      commit(repo, "src/lib/c.ts", "declare const define: (deps: string[]) => void;\ndefine([]);\nexport const c = 2;\n")],
  ];
  for (const [name, change] of cases) {
    const repo = fixture();
    try {
      change(repo);
      const { status, stderr, scans } = push(repo);
      assert.equal(status, 0, `${name}: ${stderr}`);
      assert.deepEqual(scans, ["head"], `${name}: ${stderr}`);
    } finally { repo.cleanup(); }
  }
});

test("a ring that runs through a test suite is still refused when a module names that suite", () => {
  const repo = fixture();
  try {
    commit(repo, "test/shared.test.ts", "export const shared = 1;\n");
    commit(repo, "src/lib/c.ts", `import { shared } from "${up("../test/shared.test.js")}";\nexport const c = () => shared;\n`);
    repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
    commit(repo, "test/shared.test.ts", `import { c } from "${up("src/lib/c.js")}";\nexport const shared = () => c;\n`);
    const { status, stderr } = push(repo);
    assert.equal(status, 1, stderr);
    assert.match(stderr, /^cycle-ratchet: src\/lib\/c\.ts -> test\/shared\.test\.ts$/m);
  } finally { repo.cleanup(); }
});
