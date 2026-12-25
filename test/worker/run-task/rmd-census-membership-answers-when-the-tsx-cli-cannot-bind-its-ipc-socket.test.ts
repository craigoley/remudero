// @not-a-rule-suite: runs one verb of the real bin/rmd against a throwaway repository; it walks no population of this one.
//
// W1-T15784: `rmd census-membership` answers where the tsx CLI cannot bind its IPC socket. Two ways to stop the bind are
// driven here, each with the CLI itself as the positive control: a listen that is refused with EPERM, as the worker
// sandbox refuses it, and a TMPDIR that is a regular file, where no socket directory (and no loader cache) can be made.
// Every run is the real launcher or the real CLI, started from a fixture repository that carries its own `base` branch.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

interface Fixture { repo: string; home: string; tmp: string; notADirectory: string; refuseListen: string; answerListen: string }
interface Run { status: number | null; files: string[]; stderr: string }

const VERB = ["census-membership", "--files", "--base", "base"];
const RMD = join(REPO_ROOT, "bin", "rmd");
const TSX_CLI = join(REPO_ROOT, "node_modules", ".bin", "tsx");

/** Preload: every listen fails the way the sandbox fails the CLI's IPC pipe. */
const REFUSE_LISTEN = `require("node:net").Server.prototype.listen = function () {
  process.nextTick(() => this.emit("error", Object.assign(new Error("listen EPERM: operation not permitted"), { code: "EPERM" })));
  return this;
};`;
/** Preload: every listen reports success and binds nothing, so the CLI route also runs inside the sandbox. */
const ANSWER_LISTEN = `require("node:net").Server.prototype.listen = function (...args) {
  const done = args.find((arg) => typeof arg === "function");
  if (done) process.nextTick(done);
  return this;
};`;

function write(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

function fixture(t: TestContext): Fixture {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t15784-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = gitRepo({ scope: t, branch: "work", kind: "w1-t15784-repo" });
  const f: Fixture = {
    repo: repo.dir, home: join(root, "home"), tmp: join(root, "tmp"), notADirectory: join(root, "not-a-directory"),
    refuseListen: join(root, "refuse-listen.cjs"), answerListen: join(root, "answer-listen.cjs"),
  };
  for (const dir of [f.home, f.tmp]) mkdirSync(dir);
  writeFileSync(f.notADirectory, "");
  writeFileSync(f.refuseListen, REFUSE_LISTEN);
  writeFileSync(f.answerListen, ANSWER_LISTEN);

  repo.git("branch", "base");
  write(f.repo, "src/lib/added.ts", "export const added = 1;\n");
  write(f.repo, "test/added.test.ts", 'import { test } from "node:test";\ntest("added", () => {});\n');
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "change");
  return f;
}

function run(f: Fixture, command: string, args: string[], env: Record<string, string> = {}): Run {
  const r = spawnSync(command, args, {
    cwd: f.repo, encoding: "utf8", timeout: 480_000,
    env: {
      PATH: process.env.PATH ?? "", HOME: f.home, TMPDIR: f.tmp, NODE_V8_COVERAGE: "", RMD_SELF_SYNC_DONE: "1",
      GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", ...env,
    },
  });
  return { status: r.status, files: String(r.stdout ?? "").split("\n").filter(Boolean), stderr: String(r.stderr ?? "") };
}

test("census-membership names the same census suites when the tsx CLI cannot bind its IPC socket", (t) => {
  const f = fixture(t);
  const healthy = run(f, RMD, VERB);
  assert.equal(healthy.status, 0, healthy.stderr);
  assert.ok(healthy.files.length > 0, `the fixture's diff must enter a census, or equal lists prove nothing: ${healthy.stderr}`);
  assert.ok(healthy.files.every((file) => file.startsWith("test/") && file.endsWith(".test.ts")), healthy.files.join(" "));

  const refusals: Array<[string, Record<string, string>]> = [
    ["a refused listen", { NODE_OPTIONS: `--require=${f.refuseListen}` }],
    ["a TMPDIR that is a regular file", { TMPDIR: f.notADirectory }],
  ];
  for (const [name, env] of refusals) {
    const cli = run(f, TSX_CLI, ["--version"], env);
    assert.notEqual(cli.status, 0, `positive control: the tsx CLI cannot start under ${name}`);
    assert.match(cli.stderr, /EPERM|ENOTDIR/, cli.stderr);

    const answered = run(f, RMD, VERB, env);
    assert.equal(answered.status, 0, `census-membership under ${name}: ${answered.stderr}`);
    assert.deepEqual(answered.files, healthy.files, `the same suites under ${name}`);
  }
});

test("census-membership prints the same file list through either loader route", (t) => {
  const f = fixture(t);
  const launcher = run(f, RMD, VERB);
  const cli = run(f, TSX_CLI, [join(REPO_ROOT, "src", "run-task.ts"), ...VERB], { NODE_OPTIONS: `--require=${f.answerListen}` });
  assert.equal(launcher.status, 0, launcher.stderr);
  assert.equal(cli.status, 0, cli.stderr);
  assert.ok(launcher.files.length > 0, `an empty list equal to an empty list proves nothing: ${launcher.stderr}`);
  assert.deepEqual(cli.files, launcher.files);
});
