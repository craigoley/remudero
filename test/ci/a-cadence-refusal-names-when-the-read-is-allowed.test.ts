import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs, { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
// @ts-ignore executable helper has no declaration file.
import { ghWhenEligible } from "#scripts/gh-when-eligible.mjs";
import { ghShim } from "#test/helpers/gh-shim.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const helper = join(REPO_ROOT, "scripts/gh-when-eligible.mjs");
const hook = join(REPO_ROOT, "hooks/deny-floor.sh");

function fixture(t: TestContext, window = "2") {
  const dir = mkdtempSync(join(tmpdir(), "rmd-eligible-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stamp = join(dir, "remudero/gh-last-read");
  mkdirSync(dirname(stamp), { recursive: true });
  const shim = ghShim([{ when: "", stdout: "read complete", stdoutFile: stamp, exit: 23 }], { parent: dir });
  const env = { ...process.env, RMD_GH_CACHE_HOME: dir, XDG_CACHE_HOME: dir, HOME: dir,
    RMD_GH_COOLDOWN_S: window, PATH: `${shim.dir}:${process.env.PATH}` };
  const fire = (command: string, extra = {}) => spawnSync("bash", [hook], {
    input: JSON.stringify({ tool_name: "Bash", cwd: REPO_ROOT, tool_input: { command } }),
    env: { ...env, ...extra }, encoding: "utf8", cwd: REPO_ROOT,
  });
  const seed = (path = stamp, ageMs = 0) => {
    writeFileSync(path, "previous admission\n");
    const at = (Date.now() - ageMs) / 1000;
    utimesSync(path, at, at);
    return statSync(path).mtimeMs;
  };
  const run = (args: string[], extra = {}) => spawnSync(process.execPath, ["--import", "tsx", helper, "--", ...args], {
    env: { ...env, ...extra }, encoding: "utf8", cwd: REPO_ROOT,
  });
  return { dir, stamp, shim, env, fire, seed, run };
}

test("W1-T7740: the refusal names eligibility and the bounded waiter reads once", async (t) => {
  await t.test("every refusal gives the stamp deadline without extending it", (t) => {
    const f = fixture(t, "180");
    for (const prefix of ["", "GH_TOKEN=app_fixture "]) {
      const stamp = f.stamp + (prefix ? "-app" : "");
      const previous = f.seed(stamp);
      const result = f.fire(`${prefix}gh pr view 1`);
      assert.equal(result.status, 2, result.stderr);
      const deadline = new Date((Math.floor(previous / 1000) + 180) * 1000).toISOString().replace(".000Z", "Z");
      assert.ok(result.stderr.includes(`next eligible at ${deadline}`), result.stderr);
      assert.match(result.stderr, /One bounded read-only wait: node --import tsx scripts\/gh-when-eligible.mjs -- <gh args>/);
      assert.equal(statSync(stamp).mtimeMs, previous);
    }
  });

  await t.test("the actual hook defers admission to the helper, which waits once and launches once", async (t) => {
    const f = fixture(t);
    const previous = f.seed();
    const admitted = f.fire("node --import tsx scripts/gh-when-eligible.mjs -- pr view 1 --json state");
    assert.equal(admitted.status, 0, admitted.stderr);
    assert.equal(statSync(f.stamp).mtimeMs, previous, "the hook must not spend the helper's slot");
    const result = f.run(["pr", "view", "1", "--json", "state"]);
    assert.equal(result.status, 23, result.stderr);
    assert.equal(result.stdout, "read complete\n", "gh sees the new empty admission stamp, never its previous text");
    assert.equal(result.stderr.match(/waiting until/g)?.length, 1, result.stderr);
    assert.deepEqual(f.shim.calls(), ["pr view 1 --json state"]);
    assert.ok(statSync(f.stamp).mtimeMs >= previous + 2000, "never admits before the shared floor expires");
    assert.equal(existsSync(`${f.stamp}.lock`), false);
    assert.equal(f.fire("gh pr view 2").status, 2, "the admitted read spends exactly one shared slot");
  });

  await t.test("helper recognition preserves routing and the rules for mixed commands and worker writes", (t) => {
    const f = fixture(t, "180");
    const previous = f.seed();
    const command = "node --import tsx scripts/gh-when-eligible.mjs -- pr view 1";
    const mixed = f.fire(`${command}; gh pr view 2`);
    assert.equal(mixed.status, 2, mixed.stderr);
    assert.match(mixed.stderr, /next eligible at/);
    const worker = spawnSync("bash", [hook, "--confine-file-tools"], {
      input: JSON.stringify({ tool_name: "Bash", cwd: REPO_ROOT,
        tool_input: { command: "node --import tsx scripts/gh-when-eligible.mjs -- pr merge 1" } }),
      env: f.env, encoding: "utf8", cwd: REPO_ROOT,
    });
    assert.equal(worker.status, 2, worker.stderr);
    assert.match(worker.stderr, /only the orchestrator may merge or arm it/);
    const broker = join(f.dir, "remudero/gh-broker");
    mkdirSync(broker);
    writeFileSync(join(broker, "heartbeat"), "30\n");
    const routed = f.fire(command);
    assert.equal(routed.status, 2, routed.stderr);
    assert.match(routed.stderr, /Re-run the read as: rmd gh/);
    assert.equal(statSync(f.stamp).mtimeMs, previous);
  });

  await t.test("a real competing admission ends the bounded wait with 75 and the updated instant", async (t) => {
    const f = fixture(t, "3");
    f.seed();
    const child = spawn(process.execPath, ["--import", "tsx", helper, "--", "pr", "view", "1"], {
      env: f.env, cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"],
    });
    t.after(() => { if (child.exitCode === null) child.kill(); });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    const waiting = new Promise<void>((resolve) => child.stderr.on("data", (chunk) => {
      stderr += chunk;
      if (stderr.includes("waiting until")) resolve();
    }));
    const exited = once(child, "exit");
    await Promise.race([waiting, exited.then(() => assert.fail(`waiter exited early: ${stderr}`))]);
    const competing = f.run(["pr", "view", "2"], { RMD_GH_COOLDOWN_S: "0" });
    assert.equal(competing.status, 23, competing.stderr);
    const updated = Math.round(statSync(f.stamp).mtimeMs);
    const [code] = await exited;
    assert.equal(code, 75, stderr);
    assert.ok(stderr.includes(`next eligible at ${new Date(updated + 3000).toISOString()}`), stderr);
    assert.equal(stderr.match(/waiting until/g)?.length, 1, "no second window is waited");
    assert.deepEqual(f.shim.calls(), ["pr view 2"], "the losing waiter never invokes gh");
    assert.equal(Math.round(statSync(f.stamp).mtimeMs), updated, "refusal preserves the competing admission");
  });

  await t.test("shared write classification refuses implicit POSTs, mutation files and porcelain before waiting", (t) => {
    const f = fixture(t, "180");
    const previous = f.seed();
    const query = join(f.dir, "mutation.graphql");
    writeFileSync(query, "mutation { addStar(input: {starrableId: \"x\"}) { clientMutationId } }");
    for (const args of [
      ["api", "repos/o/r/issues/1/comments", "-f", "body=x"],
      ["api", "--method=DELETE", "repos/o/r/issues/1"],
      ["api", "graphql", "-F", `query=@${query}`],
      ["api", "graphql", "--input", query],
      ["pr", "comment", "1", "--body", "x"],
      ["workflow", "run", "ci"],
      ["auth", "logout"],
    ]) {
      const result = f.run(args, { RMD_GH_COOLDOWN_S: "0" });
      assert.equal(result.status, 2, `${args.join(" ")}: ${result.stderr}`);
      assert.match(result.stderr, /read-only/);
      assert.doesNotMatch(result.stderr, /waiting until/);
    }
    assert.equal(f.run(["pr", "comment", "1", "--body", "x"]).status, 2, "a write is also refused with a spent 180-second floor");
    assert.deepEqual(f.shim.calls(), []);
    assert.equal(statSync(f.stamp).mtimeMs, previous);
  });

  await t.test("search uses its shared bucket and a busy lock is never removed or bypassed", (t) => {
    const f = fixture(t, "0");
    f.seed();
    mkdirSync(`${f.stamp}.lock`);
    const busy = f.run(["pr", "view", "1"]);
    assert.equal(busy.status, 75, busy.stderr);
    assert.match(busy.stderr, /admission lock; next eligible at/);
    assert.deepEqual(f.shim.calls(), []);
    assert.equal(existsSync(`${f.stamp}.lock`), true);
    const search = f.run(["search", "prs", "repo:o/r"]);
    assert.equal(search.status, 23, search.stderr);
    assert.ok(statSync(`${f.stamp}-search`).isFile());
    assert.deepEqual(f.shim.calls(), ["search prs repo:o/r"]);
  });

  await t.test("an absent stamp admits immediately and invalid overrides keep the shared default", (t) => {
    const f = fixture(t);
    assert.equal(existsSync(f.stamp), false);
    const first = f.run(["pr", "view", "1"]);
    assert.equal(first.status, 23, first.stderr);
    assert.equal(first.stderr, "");
    assert.equal(first.stdout, "read complete\n", "gh can already read the admission stamp");
    for (const cooldown of [undefined, "", "invalid"]) {
      f.seed(f.stamp, 190_000);
      const expired = f.run(["pr", "view", "2"], { RMD_GH_COOLDOWN_S: cooldown });
      assert.equal(expired.status, 23, expired.stderr);
      assert.equal(expired.stderr, "");
    }
    assert.equal(f.shim.calls().length, 4);
  });

  await t.test("a future stamp cannot make the helper wait longer than one window", (t) => {
    const f = fixture(t, "1");
    const future = f.seed(f.stamp, -5000);
    const result = f.run(["pr", "view", "1"]);
    assert.equal(result.status, 75, result.stderr);
    assert.match(result.stderr, /next eligible at/);
    assert.equal(result.stderr.match(/waiting until/g)?.length, 1);
    assert.deepEqual(f.shim.calls(), []);
    assert.equal(statSync(f.stamp).mtimeMs, future);
  });

  await t.test("invalid usage, unavailable state and launch failures never cause a second read", (t) => {
    const f = fixture(t, "0");
    const usage = f.run([]);
    assert.equal(usage.status, 2, usage.stderr);
    assert.match(usage.stderr, /usage:/);
    const noRoot = f.run(["pr", "view", "1"], { RMD_GH_CACHE_HOME: undefined, XDG_CACHE_HOME: undefined, HOME: undefined });
    assert.equal(noRoot.status, 2, noRoot.stderr);
    assert.match(noRoot.stderr, /no shared read stamp cache root/);
    f.seed();
    const blockedRoot = join(f.dir, "blocked-cache");
    writeFileSync(blockedRoot, "not a directory\n");
    const unavailable = f.run(["pr", "view", "1"], { RMD_GH_CACHE_HOME: blockedRoot });
    assert.equal(unavailable.status, 1, unavailable.stderr);
    assert.match(unavailable.stderr, /ENOTDIR/);
    const missingGh = f.run(["pr", "view", "1"], { PATH: "" });
    assert.equal(missingGh.status, 1, missingGh.stderr);
    assert.match(missingGh.stderr, /ENOENT/);
    assert.equal(existsSync(`${f.stamp}.lock`), false);
    assert.deepEqual(f.shim.calls(), []);
  });
});

test("W1-T7740: unexpected admission lock errors propagate without stamping or launching gh", async (t) => {
  const f = fixture(t, "0");
  const previous = f.seed();
  const lock = `${f.stamp}.lock`;
  const failure = Object.assign(new Error("admission lock access denied"), { code: "EACCES" });
  const realMkdir = fs.mkdirSync;
  const mkdir = t.mock.method(fs, "mkdirSync", (...args: Parameters<typeof fs.mkdirSync>) => {
    if (args[0] === lock) throw failure;
    return Reflect.apply(realMkdir, fs, args);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(ghWhenEligible(["--", "pr", "view", "1"], f.env), (error) => {
      assert.equal(error, failure, "preserve the unexpected filesystem error for the caller");
      return true;
    });
    assert.deepEqual(mkdir.mock.calls.map(({ arguments: args }) => args[0]), [dirname(f.stamp), lock]);
    assert.equal(statSync(f.stamp).mtimeMs, previous);
    assert.equal(existsSync(lock), false);
    assert.deepEqual(f.shim.calls(), []);
  } finally {
    mkdir.mock.restore();
    syncBuiltinESMExports();
  }
});
