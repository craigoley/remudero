import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planArchitectPrompt } from "#src/lib/plan-architect.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { triagePrompt } from "#src/lib/triage.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// A planner listed the PARENT of its worktree, was refused, and concluded that it could not read the repository at
// all: it then wrote a task without opening the code. The floor was right to refuse; the refusal has to say what works.

type Call = [name: string, input: Record<string, unknown>];

function withFloor(body: (paths: { worktree: string; root: string; scratch: string }, run: (call: Call) => { status: number | null; stderr: string }) => void): void {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1t18523-`));
  try {
    const worktree = join(root, "worktrees", "run-1"), scratch = join(root, "scratch"), home = join(root, "worker-home-run1");
    for (const dir of [join(worktree, "app"), join(root, "worktrees", "run-2"), scratch, home]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(worktree, "app", "page.tsx"), "export {};\n");
    symlinkSync(join(root, "worktrees", "run-2"), join(worktree, "escape"));
    body({ worktree, root, scratch }, ([name, input]) => {
      const out = spawnSync("bash", [join(REPO_ROOT, "hooks", "deny-floor.sh"), "--confine-file-tools"], {
        input: JSON.stringify({ cwd: worktree, tool_name: name, tool_input: input }), encoding: "utf8",
        env: { ...process.env, HOME: home, TMPDIR: scratch, XDG_CACHE_HOME: join(root, "cache"), CLAUDE_PROJECT_DIR: worktree },
      });
      return { status: out.status, stderr: out.stderr };
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("W1-T18523: a refused look outside the worktree names the worktree and says what works there", () => {
  withFloor(({ worktree, root }, run) => {
    const { status, stderr } = run(["Glob", { path: root, pattern: "*" }]);
    assert.equal(status, 2);
    assert.ok(stderr.includes(`worktree ${worktree}`), stderr);
    assert.match(stderr, /Look there instead: name a path under it, or give Grep and Glob no path to search all of it/);
  });
});

test("W1-T18523 invariant: the floor refuses and allows the same file-tool calls as before", () => {
  withFloor(({ worktree, root, scratch }, run) => {
    const page = join(worktree, "app", "page.tsx"), sibling = join(root, "worktrees", "run-2");
    const refused: Call[] = [
      ["Glob", { path: root, pattern: "*" }], ["Grep", { path: join(root, "worktrees"), pattern: "x" }],
      ["Glob", { pattern: `${sibling}/**/*.ts` }], ["Read", { file_path: join(sibling, "a.ts") }],
      ["Read", { file_path: join(worktree, "escape", "a.ts") }], ["Read", { file_path: "../run-2/a.ts" }],
      ["Write", { file_path: join(root, "new.ts"), content: "" }], ["Edit", { file_path: "/etc/hosts" }],
      ["Read", { file_path: "~/notes" }], ["Read", {}],
    ];
    const allowed: Call[] = [
      ["Glob", { pattern: "*" }], ["Grep", { pattern: "x" }], ["Grep", { path: ".", pattern: "x" }],
      ["Grep", { path: "app", pattern: "x" }], ["Glob", { path: worktree, pattern: "app/**" }], ["Read", { file_path: page }],
      ["Read", { file_path: "app/page.tsx" }], ["Write", { file_path: join(worktree, "app", "new.tsx"), content: "" }],
      ["Write", { file_path: join(scratch, "note"), content: "" }],
    ];
    for (const call of refused) assert.equal(run(call).status, 2, `must stay refused: ${JSON.stringify(call)}`);
    for (const call of allowed) assert.equal(run(call).status, 0, `must stay allowed: ${JSON.stringify(call)}`);
  });
});

test("W1-T18523: planner and triage prompts name no example record that only core holds", () => {
  const entry = { id: "fb-1", ts: "2026-12-23T00:00:00.000Z", text: "a note", attachments: [], status: "new" } as never;
  const prompts = { create: planArchitectPrompt("create", "a brief", "r"), expand: planArchitectPrompt("expand", "", "r"),
    triage: triagePrompt(entry, "r", "W1-T999") };
  for (const [name, prompt] of Object.entries(prompts)) {
    assert.deepEqual(prompt.match(/plan\/tasks\.d\/[A-Z][\w-]*-T\d+[\w-]*\.yaml/g), null, `${name} names a record by file`);
    assert.match(prompt, /Any shard already in plan\/tasks\.d\//, `${name} still names a model for the record's structure`);
  }
});
