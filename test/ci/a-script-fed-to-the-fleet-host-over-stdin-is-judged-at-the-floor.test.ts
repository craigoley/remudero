import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const HOOK = join(REPO_ROOT, "hooks/deny-floor.sh");

function fixture(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "rmd-fleet-stdin-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return {
    cwd,
    write(name: string, body: string) {
      writeFileSync(join(cwd, name), body);
    },
    run(command: string, reason?: RegExp, override = "") {
      const result = spawnSync("bash", [HOOK], {
        cwd: tmpdir(),
        input: JSON.stringify({ tool_name: "Bash", cwd, tool_input: { command } }),
        encoding: "utf8",
        env: { ...process.env, HOME: cwd, RMD_HOUSE_RULE_OVERRIDE: override, RMD_DENY_FLOOR_ONLY: "" },
      });
      assert.ifError(result.error);
      assert.equal(result.status, reason && !override ? 2 : 0, `${command}\n${result.stderr}`);
      if (reason) {
        assert.match(result.stderr, /fleet host is READ-ONLY for sessions/, command);
        assert.match(result.stderr, reason, command);
      }
      if (override) assert.match(result.stderr, /house rule "host" OVERRIDDEN/, command);
    },
  };
}

test("W1-T10790: a shell script fed to the fleet host from a local file is judged by the host rules", (t) => {
  const { cwd, write, run } = fixture(t);
  write("write body.sh", "ps\nrm -f /tmp/fixture.lock\n");
  write("read body.sh", "ps\nls\n");
  for (const [command, file] of [
    ["ssh remudero 'docker exec -e KEY=value -it core sh -s' <", '"%s body.sh"'],
    ["ssh -o BatchMode=yes node@remudero bash<", `"${cwd}/%s body.sh"`],
    ["ssh <", '"%s body.sh" remudero bash'],
    ["ssh remudero<", '"%s body.sh"'],
    ["ssh remudero dash <", "~/%s\\ body.sh"],
  ]) {
    run(command + file.replace("%s", "write"), /destructive process control.*rm -f/);
    run(command + file.replace("%s", "read"));
  }
  run('cat -- "write body.sh" |\nssh remudero docker container exec --interactive core zsh -s', /rm -f/);
  run('cat -- "read body.sh" |\nssh remudero docker container exec --interactive core zsh -s');
  write("redirect.sh", "ps > /tmp/fixture.log\n");
  run("ssh remudero ksh 0<redirect.sh", /file write on the fleet host.*fixture\.log/);
  run('ssh remudero sh -s < "write body.sh"', /rm -f/, "host");
});

test("W1-T10790: a node or python body fed to the fleet host is refused when it writes or kills", (t) => {
  const { write, run } = fixture(t);
  const cases = [
    ["docker exec -i core node -", "const fs = require('node:fs');\nfs.rmSync('/tmp/fixture');", /node call rmSync/],
    ["node", "process.kill(123);", /node call process\.kill/],
    ["node -", "require('node:fs').promises.appendFile('/tmp/fixture', 'x');", /node call appendFile/],
    ["node -", "require('node:child_process').execSync('rm -f /tmp/fixture');", /node call child_process\.execSync: `rm -f`/],
    ["python", "import os\nos.kill(123, 15)", /python call os\.kill/],
    ["docker exec --interactive core python3 -", "open('fixture', mode='ab')", /python call open/],
    ["python3.12 -", "import shutil\nshutil.rmtree('/tmp/fixture')", /python call shutil\.rmtree/],
    ["python3 -", "import subprocess\nsubprocess.run('kill 123', shell=True)", /python call subprocess\.run: `kill 123`/],
  ] as const;
  for (const [remote, body, reason] of cases) {
    write("program", body);
    run(`ssh remudero '${remote}' <program`, reason);
    run(`ssh remudero '${remote}' <<'BODY' | cat\n${body}\nBODY`, reason);
  }
  run("ssh remudero node <<'BODY'\nconsole.log(require('node:fs').existsSync('fixture'));\nBODY");
  run("ssh remudero python3 <<'BODY'\nprint(open('fixture', mode='rb').read())\nBODY");
});

test("W1-T10790: an unreadable stdin body sent to the fleet host is refused", (t) => {
  const { write, run } = fixture(t);
  write("probe.sh", "ps\n");
  run("ssh remudero sh <missing", /stdin file is missing/);
  run("ssh remudero sh <.", /not a regular file/);
  run('ssh remudero sh < "$SCRIPT"', /unresolved expansion/);
  run('cat "`printf probe.sh`" | ssh remudero sh', /unresolved expansion/);
  run("printf '%s' ps | ssh remudero bash", /pipe producer must be cat/);
  run("cat probe.sh missing | ssh remudero sh", /pipe producer must be cat/);
  run("ssh remudero 'docker exec -i core ruby -' <probe.sh", /unsupported.*interpreter/);
  run("ssh remudero python3 - <<'BODY'\nprint('probe')", /unfinished heredoc/);
  run("ssh remudero sh <<BODY\n$SCRIPT\nBODY", /unresolved expansion in stdin heredoc/);
  run("cat probe.sh | ssh remudero sh");
  run("ssh remudero wc -l <missing");
  // Data consumers do not treat stdin as a program, regardless of the local producer.
  run("printf '%s\\n' 'rm -f /tmp/fixture.lock' | ssh remudero wc -l");
  // Local heredoc and pipe text are treated as data, not as fleet commands.
  run("cat <<'BODY' | cat\nssh remudero 'rm -f /tmp/fixture.lock'\nBODY");
  run("printf '%s\\n' 'ssh remudero rm -f /tmp/fixture.lock' | cat");
  // The local parser still reaches executable commands after a heredoc and after a pipe.
  run("cat <<'BODY'\nignored text\nBODY\nssh remudero 'rm -f /tmp/fixture.lock'", /rm -f/);
  run("printf ok | ssh remudero 'rm -f /tmp/fixture.lock'", /rm -f/);
});

test("W1-T10790: read-only stdin probes and stdin data still run", (t) => {
  const { write, run } = fixture(t);
  write("probe.sh", "ps\ndocker ps\ncat /tmp/fixture\nls\n");
  write("probe.js", "const fs = require('node:fs');\nconsole.log(fs.existsSync('fixture'), !!fs.readFileSync('fixture'));\n");
  write("probe.py", "print(open('fixture', 'r').read())\n");
  write("data", "rm -f /tmp/fixture.lock\n");
  run("ssh remudero sh -s <probe.sh");
  run("cat probe.js | ssh remudero 'docker exec -i core node -'");
  run("ssh remudero 'docker exec -i core python3.12 -' <probe.py");
  run("ssh remudero 'wc -l' <data");
  run("cat data | ssh remudero 'wc -l'");
  run("ssh remudero 'wc -l' <<'BODY'\nrm -f /tmp/fixture.lock\nBODY");
  run("ssh remudero 'docker exec core sh' <data");
  run("ssh remudero 'sh -c \"wc -l\"' <data");
  run("ssh remudero 'sh <remote-probe.sh' <data");
  run("ssh remudero 'bash script.sh' <data");
  run("ssh -n remudero sh <data");
  run("ssh other-host sh -s <data");
  run("sh -s <data");
  run("ssh remudero sh -s <data", /rm -f/);
});
