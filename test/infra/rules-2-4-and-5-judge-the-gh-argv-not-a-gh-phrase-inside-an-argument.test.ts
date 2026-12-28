import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const HOOK = join(REPO_ROOT, "hooks/deny-floor.sh");
type Lane = "operator" | "worker";
type Case = { command: string; lane: Lane; reason?: string };
const AUTH = "gh auth mutation";
const MERGE = "a worker may author or repair a PR, but only the orchestrator may merge or arm it";
const API_MERGE = "gh api PUT to a pull-request merge endpoint";
const STATUS = "gh api POST to a commit-status endpoint (remudero-review provenance, W1-T203)";
const GRAPHQL = "gh api GraphQL mutation that merges or arms a pull request";
const PHRASES = [
  "gh auth logout",
  "gh pr merge 1",
  "gh api -X PUT repos/o/r/pulls/1/merge ",
  "gh api -X POST repos/o/r/statuses/abc -f state=success",
];

function judge(t: TestContext, cases: Case[]): void {
  const home = mkdtempSync(join(tmpdir(), "rmd-gh-safety-argv-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const wrong: string[] = [];
  for (const { command, lane, reason } of cases) {
    const result = spawnSync("bash", lane === "worker" ? [HOOK, "--confine-file-tools"] : [HOOK], {
      input: JSON.stringify({ tool_name: "Bash", cwd: home, tool_input: { command } }),
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: home, RMD_GH_CACHE_HOME: home, XDG_CACHE_HOME: home },
    });
    assert.ifError(result.error);
    const expected = reason === undefined ? "" : `deny-floor: blocked — ${reason}\n`;
    if (result.status !== (reason === undefined ? 0 : 2) || result.stderr !== expected) {
      wrong.push(`${lane} ${JSON.stringify(command)}: exit ${result.status}, stderr=${JSON.stringify(result.stderr)}, expected=${JSON.stringify(expected)}`);
    }
  }
  assert.deepEqual(wrong, []);
}

test("W1-T18944 criterion 1: an argument word naming a refused gh call is allowed on both lanes", (t) => {
  const cases: Case[] = [];
  for (const lane of ["operator", "worker"] as const) {
    for (const phrase of PHRASES) {
      for (const command of [
        `git commit -m '${phrase}'`, `grep -F '${phrase}' notes.md`, `echo '${phrase}'`,
        `echo ${phrase}`, `printf '%s\\n' '${phrase}'`, `gh pr comment 1 -b '${phrase}'`,
      ]) cases.push({ command, lane });
    }
  }
  judge(t, cases);
});

test("W1-T18944 criterion 2: a heredoc body or multi-line message naming a refused gh call is allowed on the worker lane", (t) => {
  const cases: Case[] = [];
  for (const phrase of PHRASES) {
    for (const command of [
      `cat > notes.md <<'EOF'\n${phrase}\nEOF`,
      `cat <<EOF\n${phrase}\nEOF`,
      `gh api repos/o/r/issues/1/comments -f body=hi <<'EOF'\n${phrase}\nEOF`,
      `git commit -F - <<'EOF'\nfix: document the guard\n\n${phrase}\nEOF`,
      `git commit -m "fix: document the guard\n\n${phrase}"`,
      `git commit -m 'fix: document the guard\n\n${phrase}'`,
      `git commit -m "$(cat <<'EOF'\nfix: document the guard\n${phrase}\nEOF\n)"`,
    ]) cases.push({ command, lane: "worker" });
  }
  judge(t, cases);
});

test("W1-T18944 criterion 3: a-real-gh-call-is-still-refused with its existing message", (t) => {
  const calls: Array<[string, string, Lane[]]> = [
    ...["login", "logout", "refresh", "token", "setup-git"].map((verb): [string, string, Lane[]] => [
      `gh auth ${verb}`, AUTH, ["operator", "worker"],
    ]),
    ["gh pr merge 1", MERGE, ["worker"]],
    ["gh api -X PUT repos/o/r/pulls/1/merge ", API_MERGE, ["worker"]],
    ["gh api -X POST repos/o/r/statuses/abc -f state=success", STATUS, ["operator", "worker"]],
  ];
  const cases: Case[] = [];
  for (const [call, reason, lanes] of calls) {
    for (const lane of lanes) {
      if (reason !== STATUS) cases.push({ command: `for n in 1; do ${call}; sleep 20; done`, reason, lane });
      for (const command of [
        call,
        `echo "$(${call})"`, `bash -c '${call}'`, `env FOO=1 ${call}`,
        `./bin/rmd gh -- ${call.slice(3)}`, `echo '${call}'; ${call}`,
        `cat <<'EOF'\n${call}\nEOF\n${call}`,
      ]) cases.push({ command, reason, lane });
    }
  }
  for (const [command, reason] of [
    ["bash -c 'gh auth \"logout\"'", AUTH],
    ["echo \"$(gh 'pr' 'merge' 1)\"", MERGE],
    ["bash <<'EOF'\ngh api -XPUT repos/o/r/pulls/1/merge\nEOF", API_MERGE],
    ["cat <<EOF\n$(gh api repos/o/r/statuses/abc -f state=success)\nEOF", STATUS],
    ["gh api graphql -f 'query=mutation { mergePullRequest(input: {}) { clientMutationId } }'", GRAPHQL],
  ]) cases.push({ command, reason, lane: "worker" });
  judge(t, cases);
  judge(t, [
    { command: "gh pr merge 1", lane: "operator" },
    { command: "gh api -X PUT repos/o/r/pulls/1/merge", lane: "operator" },
    { command: "gh auth status", lane: "worker" },
  ]);
});

test("W1-T18944 criterion 4: a command the argv parser cannot finish still refused by its raw text", (t) => {
  const cases: Case[] = [];
  for (const [call, reason] of PHRASES.map((call, i) => [call, [AUTH, MERGE, API_MERGE, STATUS][i]])) {
    cases.push({ command: `echo "${call}"`, lane: "worker" });
    let nested = call;
    for (let depth = 0; depth < 8; depth++) nested = `bash -c ${JSON.stringify(nested)}`;
    for (const command of [`echo "unfinished\n${call}`, `${call} 'unfinished`, nested]) {
      cases.push({ command, reason, lane: "worker" });
    }
  }
  for (const [command, reason] of [
    ["gh 'auth' 'logout'\necho \"unfinished", AUTH],
    ["gh 'pr' 'merge' 1\necho \"unfinished", MERGE],
    ["gh api -X'PUT' repos/o/r/pulls/1/merge\necho \"unfinished", API_MERGE],
    ["gh api -XPOST repos/o/r/statuses/abc\necho \"unfinished", STATUS],
  ]) cases.push({ command, reason, lane: "worker" });
  judge(t, cases);
});
