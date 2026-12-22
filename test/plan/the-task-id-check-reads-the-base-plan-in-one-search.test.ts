/**
 * W1-T17829 — THE TASK ID CHECK READS THE BASE PLAN IN ONE SEARCH.
 *
 * It asked `git grep -l` for the plan files that declare an id, then ran one `git show` for each: 3,394 spawns on the
 * private plan on 2026-12-22, where one search returns the same lines. The gate runs in every plan PR's preflight.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test, type TestContext } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { gitRepo } from "#test/helpers/git-repo.js";

type Base = { readable: boolean; byId: Map<string, Set<string>> };
const gate = await import(pathToFileURL(join(REPO_ROOT, "scripts", "task-id-existence-check.mjs")).href) as {
  resolveBaseDeclaredIds: (ref: string, cwd: string) => Base;
};
const DECLARED = /^\s*-\s*id:\s*(W[0-9]+-T[0-9]+[A-Za-z]?)\s*$/;

function plan(t: TestContext, files: Record<string, string>): string {
  const repo = gitRepo({ scope: t, kind: "base-plan-one-search", seedCommit: false });
  mkdirSync(join(repo.dir, "plan", "tasks.d"), { recursive: true });
  for (const [path, text] of Object.entries(files)) writeFileSync(join(repo.dir, path), text);
  repo.git("add", "-A");
  repo.git("commit", "-qm", "plan");
  // The working tree moves on: the answer is the ref's, not the checkout's.
  writeFileSync(join(repo.dir, "plan/tasks.yaml"), "- id: W1-T999\n");
  return repo.dir;
}

/** The git commands that read the plan's objects. A wrapper around git on some hosts runs its own `rev-parse` and `config`. */
const READS = new Set(["grep", "show", "cat-file", "ls-tree", "archive", "log", "diff"]);

/** Every plan read one call started, from git's own trace. */
function gitCommands(t: TestContext, dir: string, call: () => Base): { base: Base; commands: string[] } {
  const trace = join(dir, ".git", "one-search-trace");
  const before = process.env.GIT_TRACE2_EVENT;
  process.env.GIT_TRACE2_EVENT = trace;
  t.after(() => { if (before === undefined) delete process.env.GIT_TRACE2_EVENT; else process.env.GIT_TRACE2_EVENT = before; });
  const base = call();
  if (before === undefined) delete process.env.GIT_TRACE2_EVENT; else process.env.GIT_TRACE2_EVENT = before;
  const rows = existsSync(trace) ? readFileSync(trace, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { event: string; name?: string }) : [];
  return { base, commands: rows.filter((r) => r.event === "cmd_name" && READS.has(r.name!)).map((r) => r.name!) };
}

/** Each declaring file read whole, one `git show` at a time: the answer the gate gave before. */
function readFileByFile(dir: string, ref: string): Base {
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", maxBuffer: 1 << 26 });
  const byId = new Map<string, Set<string>>();
  for (const file of git("ls-tree", "-r", "-z", "--name-only", ref, "--", "plan/tasks.yaml", "plan/tasks.d/").split("\0").filter(Boolean)) {
    for (const line of git("show", `${ref}:${file}`).split("\n")) {
      const id = DECLARED.exec(line)?.[1];
      if (id) byId.set(id, (byId.get(id) ?? new Set()).add(file));
    }
  }
  return { readable: true, byId };
}

const ODD: Record<string, string> = {
  "plan/tasks.yaml": "tasks:\n  - id: W1-T1\n    title: one\n  -   id:   W2-T20b  \n    title: two\n",
  "plan/tasks.d/W1-T3-crlf.yaml": "- id: W1-T3\r\n  title: crlf\r\n",
  "plan/tasks.d/W1-T4-no-newline.yaml": "- id: W1-T4",
  "plan/tasks.d/W1-T5-copy: of 1.yaml": "- id: W1-T5\n",
  "plan/tasks.d/W1-T6-nul.yaml": "# \0\n- id: W1-T6\n",
  "plan/tasks.d/W1-T1-again.yaml": "- id: W1-T1\n",
  "plan/tasks.d/W1-T7-not-ids.yaml": "- id: W1-T7 # a comment\n- id: \"W1-T8\"\n- id: W1-T9-x\nblocked: \"- id: W1-T10\"\n",
};

test("W1-T17829 criterion 1: the base plan is read with one git command, however many files declare an id", (t) => {
  const files = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`plan/tasks.d/W1-T${i + 1}.yaml`, `- id: W1-T${i + 1}\n`]));
  const dir = plan(t, { "plan/tasks.yaml": "[]\n", ...files });
  const { base, commands } = gitCommands(t, dir, () => gate.resolveBaseDeclaredIds("main", dir));
  assert.equal(base.byId.size, 40);
  assert.deepEqual(commands, ["grep"]);
});

test("W1-T17829 criterion 2: the ids and their files equal a read of each file, for every shape of line and name", (t) => {
  const dir = plan(t, { ...ODD, "plan/tasks.d/W1-T11-é.yaml": "- id: W1-T11\n" });
  const base = gate.resolveBaseDeclaredIds("main", dir);
  assert.equal(base.readable, true, "a name git would quote is still read");
  const sorted = (b: Base) => [...b.byId].map(([id, at]) => [id, [...at].sort()]).sort();
  assert.deepEqual(sorted(base), sorted(readFileByFile(dir, "main")));
  assert.deepEqual([...base.byId.keys()].sort(), ["W1-T1", "W1-T11", "W1-T3", "W1-T4", "W1-T5", "W1-T6", "W2-T20b"]);
  assert.deepEqual([...base.byId.get("W1-T1")!].sort(), ["plan/tasks.d/W1-T1-again.yaml", "plan/tasks.yaml"]);
});

test("W1-T17829 criterion 3: a ref git cannot read is unreadable, and a plan with no id is readable and empty", (t) => {
  const dir = plan(t, { "plan/tasks.yaml": "[]\n" });
  assert.deepEqual(gate.resolveBaseDeclaredIds("no-such-ref", dir), { readable: false, byId: new Map() });
  const { base, commands } = gitCommands(t, dir, () => gate.resolveBaseDeclaredIds("main", dir));
  assert.deepEqual(base, { readable: true, byId: new Map() });
  assert.deepEqual(commands, ["grep"]);
});
