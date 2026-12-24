import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const scriptPath = join(REPO_ROOT, ".github/scripts/leak-grep.sh");

// Built at runtime, so this file holds no line that leak-grep itself would refuse.
const key = "gh" + "p_" + "Q7".repeat(18);

/** Runs the real script, from `cwd` inside a temp repository holding `files`. */
function scan(files: Record<string, string>, cwd = ".") {
  const repo = gitRepo({ kind: "leak-grep-location", seedCommit: false });
  try {
    for (const [path, contents] of Object.entries(files)) {
      mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
      writeFileSync(join(repo.dir, path), contents);
    }
    repo.git("add", ".");
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
    for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete env[name];
    const result = spawnSync("bash", [scriptPath], { cwd: join(repo.dir, cwd), env, encoding: "utf8", timeout: 30_000 });
    assert.equal(result.error, undefined, "the scanner must start and finish");
    return { status: result.status, stdout: result.stdout, output: result.stdout + result.stderr };
  } finally {
    repo.cleanup();
  }
}

test("W1-T9650: leak-grep reports where a planted key is without printing the key", () => {
  const result = scan({ "config/app.env": `# settings\nTOKEN=${key} # neighbouring-text\n` });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /^config\/app\.env:2: starts "ghp_" \(rest withheld\)$/m);
  assert.match(result.stdout, /matching \/gh\[pousr\]_\S+\/ \(GitHub tokens \(PAT\/OAuth\/app\/refresh\)\):/);
  assert.ok(!result.output.includes(key), "the key must not be reprinted");
  assert.ok(!result.output.includes(key.slice(0, 5)), "at most 4 characters of the match are shown");
  assert.ok(!result.output.includes("neighbouring-text"), "the rest of the line is not reprinted either");
});

test("W1-T9650: every hit is located, including several on one line and a path holding a colon", () => {
  const result = scan({ "a:1:b.txt": `${key} ${key}\n`, "second.txt": `\n\n${key}\n` });
  assert.equal(result.status, 1);
  assert.equal(result.stdout.match(/^a:1:b\.txt:1: starts "ghp_"/gm)?.length, 2);
  assert.match(result.stdout, /^second\.txt:3: starts "ghp_"/m);
  assert.ok(!result.output.includes(key));
});

test("W1-T9650: the failure text says a real secret must be rotated and keeps the false-positive remedy", () => {
  const result = scan({ "tracked.txt": `${key}\n` });
  assert.match(result.output, /A real secret on a pushed branch is already exposed:\nrotate it at the provider\. Rewording or deleting it does not un-leak it\./);
  assert.match(result.output, /genuine false positive, reword it/);
});
