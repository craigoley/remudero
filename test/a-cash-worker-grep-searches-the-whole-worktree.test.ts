import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  OPENWEIGHT_GREP_MAX_FILE_BYTES,
  OPENWEIGHT_SEARCH_MAX_RESULTS,
  openWeightGlob,
  openWeightGrep,
} from "#src/lib/openweight-file-search.js";
import { OPENWEIGHT_FUNCTIONS, spawnOpenWeightWorker } from "#src/lib/worker-provider.js";

/** A worktree whose first 150 files in name order sit in `.github/`, ahead of `plan/` and `src/`. */
function worktree(t: { after: (fn: () => void) => void }): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rmd-cash-grep-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".github"));
  for (let i = 0; i < 150; i++) writeFileSync(join(root, ".github", `w${String(i).padStart(3, "0")}.yml`), "on: push\n");
  mkdirSync(join(root, "plan", "tasks.d"), { recursive: true });
  writeFileSync(join(root, "plan", "tasks.yaml"), "- id: W1-T42\n  title: the dependency\n");
  writeFileSync(join(root, "plan", "tasks.d", "W1-T43.yaml"), "- id: W1-T43\n  depends_on: [W1-T42]\n");
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "plan.ts"), "export function emptyInputGuard(x: string) { return x; }\n");
  return root;
}

test("a grep finds a plan task and a source symbol that sit past the first hundred files", async (t) => {
  const root = worktree(t);
  const task = await openWeightGrep(root, root, "W1-T42");
  assert.deepEqual(task.matches.map((m) => `${m.path}:${m.line}`), ["plan/tasks.d/W1-T43.yaml:2", "plan/tasks.yaml:1"]);
  assert.equal(task.truncated, undefined);
  const symbol = await openWeightGrep(root, root, "emptyInputGuard(");
  assert.deepEqual(symbol.matches, [{ path: "src/plan.ts", line: 1, text: "export function emptyInputGuard(x: string) { return x; }" }]);
  const glob = await openWeightGlob(root, root, "*.ts");
  assert.deepEqual(glob.paths, ["src/plan.ts"]);
});

test("a path scopes the search, and a path with nothing at it comes back empty instead of failing the worker", async (t) => {
  const root = worktree(t);
  assert.deepEqual((await openWeightGrep(root, join(root, "plan", "tasks.yaml"), "W1-T42")).matches.map((m) => m.path), ["plan/tasks.yaml"]);
  assert.deepEqual((await openWeightGlob(root, join(root, "plan"), ".yaml")).paths, ["plan/tasks.d/W1-T43.yaml", "plan/tasks.yaml"]);
  assert.deepEqual(await openWeightGrep(root, join(root, "nope"), "W1-T42"), { matches: [], missing: "nope" });
  assert.deepEqual(await openWeightGlob(root, join(root, "nope"), ".ts"), { paths: [], missing: "nope" });
});

test("results stop at the cap and say so, a huge file is skipped, and a symlink out of the worktree is not followed", async (t) => {
  const root = worktree(t);
  const many = await openWeightGrep(root, join(root, ".github"), "on: push");
  assert.equal(many.matches.length, OPENWEIGHT_SEARCH_MAX_RESULTS);
  assert.equal(many.truncated, true);
  const globbed = await openWeightGlob(root, root, ".yml");
  assert.equal(globbed.paths.length, OPENWEIGHT_SEARCH_MAX_RESULTS);
  assert.equal(globbed.truncated, true);

  writeFileSync(join(root, "src", "bundle.js"), `needle\n${"x".repeat(OPENWEIGHT_GREP_MAX_FILE_BYTES)}`);
  assert.deepEqual((await openWeightGrep(root, join(root, "src"), "needle")).matches, []);

  const outside = realpathSync(mkdtempSync(join(tmpdir(), "rmd-cash-grep-outside-")));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, "secret.txt"), "needle\n");
  symlinkSync(outside, join(root, "src", "linked"));
  assert.deepEqual((await openWeightGrep(root, root, "needle")).matches, []);
});

test("the cash tool schema offers path as optional, and the worker's grep reaches plan/ through it", async (t) => {
  assert.deepEqual(OPENWEIGHT_FUNCTIONS.Grep?.required, ["query"]);
  assert.deepEqual(OPENWEIGHT_FUNCTIONS.Grep?.optional, ["path"]);
  assert.deepEqual(OPENWEIGHT_FUNCTIONS.Glob?.optional, ["path"]);

  const root = worktree(t);
  const requests: Array<{ messages?: unknown; tools?: unknown }> = [];
  const result = await spawnOpenWeightWorker(
    {
      cwd: root,
      workerHome: join(root, "worker-home"),
      prompt: "ground the draft",
      tools: ["Read", "Grep", "Glob"],
      maxTurns: 2,
      env: { RMD_OPENWEIGHT_API_KEY: "test-only-daemon-secret" },
      fetchImpl: async (_input, init) => {
        requests.push(JSON.parse(String(init?.body)) as { messages?: unknown; tools?: unknown });
        const payload = requests.length === 1
          ? { choices: [{ message: { tool_calls: [
            { id: "grep", type: "function", function: { name: "grep_files", arguments: '{"query":"W1-T42","path":"plan"}' } },
            { id: "escape", type: "function", function: { name: "grep_files", arguments: '{"query":"W1-T42","path":"../"}' } },
          ] } }] }
          : { choices: [{ message: { content: "grounded" } }] };
        return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
      },
    },
    { claudeBin: "/unused/claude", root, dailyCapUsd: 1, workerProviders: { enabled: ["openweight"], openweightEndpoint: "https://example.test/" } },
    { model: "gpt-oss-120b", effort: "low" },
  );
  assert.equal(result.isError, false);
  assert.equal(result.text, "grounded");
  assert.match(JSON.stringify(requests[0]?.tools), /"path":\{"type":"string"\}/);
  const required = Object.fromEntries((requests[0]?.tools as Array<{ function: { name: string; parameters: { required: string[] } } }>)
    .map((tool) => [tool.function.name, tool.function.parameters.required]));
  assert.deepEqual(required, { read_file: ["path"], grep_files: ["query"], glob_files: ["pattern"] }, "a search never requires path");
  const returned = JSON.stringify(requests[1]?.messages);
  assert.match(returned, /plan\/tasks\.d\/W1-T43\.yaml/);
  assert.match(returned, /escapes the worker cwd/, "a scoped grep cannot leave the worktree");
});
