import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// W1-T19910: a heredoc belongs to the command it is written on, and a shell further down that pipeline runs its text.
// Every case spawns the real hook with the PreToolUse JSON contract and a HOME of its own.
const HOOK = join(REPO_ROOT, "hooks", "deny-floor.sh");
const RUN = "git stash";

function status(t: TestContext, command: string): number | null {
  const home = mkdtempSync(join(tmpdir(), "rmd-heredoc-pipe-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const r = spawnSync("bash", [HOOK], {
    input: JSON.stringify({ tool_name: "Bash", cwd: home, tool_input: { command } }), encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: home, RMD_GH_CACHE_HOME: home, XDG_CACHE_HOME: home },
  });
  assert.ifError(r.error);
  assert.ok(r.status === 0 ? r.stderr === "" : /^deny-floor: blocked/.test(r.stderr), `${command}\n${r.stderr}`);
  return r.status;
}
const body = (head: string, text = RUN) => `${head}\n${text}\nEOF`;

test("W1-T19910: a banned command in a heredoc piped into a shell is refused", (t) => {
  for (const head of [
    "cat <<EOF | bash", "cat <<'EOF' | bash -s", "cat <<EOF | sh", "cat <<EOF | sudo bash", "cat <<EOF | /bin/bash",
    "cat <<EOF | env A=1 bash", "tee f <<EOF | bash", "cat <<EOF | tee f | bash",
  ]) assert.equal(status(t, body(head)), 2, head);
  for (const banned of ["git commit --no-verify -m x", "git -c core.hooksPath=/dev/null commit -m x", "ssh remudero 'docker restart x'"]) {
    assert.equal(status(t, body("cat <<EOF | bash", banned)), 2, banned);
  }
  assert.equal(status(t, body("cat <<EOF | bash", "git status")), 0, "a harmless script still runs");
});

test("W1-T19910: a group, a subshell and a stderr pipe carry the heredoc to the shell too", (t) => {
  for (const head of ["{ cat <<EOF; } | bash", "(cat <<EOF) | bash", "cat <<EOF | (bash)", "cat <<EOF | { bash; }", "cat <<EOF |& bash"]) {
    assert.equal(status(t, body(head)), 2, head);
  }
  assert.equal(status(t, `cat <<EOF |\n${RUN}\nEOF\nbash`), 2, "the shell on the line after the heredoc");
});

test("W1-T19910: heredoc text that no shell in its pipeline runs is still allowed", (t) => {
  for (const command of [
    body("cat > f <<EOF"), body("cat <<EOF | grep q"), body("git commit -F - <<EOF"),
    `${body("cat > f <<EOF")}\necho a | bash`, `${body("git commit -F - <<EOF")}\ncat s.sh | bash`,
  ]) assert.equal(status(t, command), 0, command);
});
