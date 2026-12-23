import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import "#src/cli/commands/sweep.js"; // registers the merged tree's type check, as every rmd process does
// The namespace form, so this suite still loads (and reddens on behaviour) against a source without the new entries.
import * as check from "#src/lib/merged-head-check.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Files = Record<string, string>;
const PR = 7;
/** Split, so the fixture's own import does not read as this suite's. */
const UP = "..";
const shared = (first: string, last: string): string =>
  `export const limit = (): number => ${first};\n${Array.from({ length: 12 }, (_, i) => `// line ${i}`).join("\n")}\nexport const label = (): string => ${last};\n`;
const suite = (name: string, waitMs: number): string =>
  `import { test } from "node:test";\nimport { limit } from "${UP}/src/shared.js";\n` +
  `test(${JSON.stringify(name)}, async () => { limit(); await new Promise((done) => setTimeout(done, ${waitMs})); });\n`;

function commit(repo: GitRepo, files: Files, message: string): string {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
    repo.git("add", "--", path);
  }
  repo.git("commit", "-q", "-m", message);
  return repo.git("rev-parse", "HEAD");
}

interface World { origin: GitRepo; clone: GitRepo; lock: string; target: check.MergedHeadTarget; ports: check.MergedHeadPorts; ask: () => Promise<check.MergedHeadJudgement> }

/** An origin whose main and pull request both edit src/shared.ts, a clone with an install, and a sandbox that runs what follows `--`. */
function world(t: TestContext, options: { waits?: number[]; thresholdMs?: number; concurrency?: number } = {}): World {
  const root = makeTempDir("t18112");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const waits = options.waits ?? [0];
  const origin = gitRepo({ kind: "t18112-origin" });
  t.after(() => origin.cleanup());
  const base = commit(origin, {
    "package.json": `${JSON.stringify({ name: "fixture", type: "module" })}\n`, "package-lock.json": "{}\n",
    "tsconfig.json": `${JSON.stringify({ compilerOptions: { module: "nodenext", target: "es2022", strict: true, skipLibCheck: true, types: ["node"] }, include: ["src", "test"] })}\n`,
    "scripts/test-tier-manifest.json": `${JSON.stringify({ thresholdMs: options.thresholdMs ?? 60_000, files: Object.fromEntries(waits.map((_, i) => [`test/s${i}.test.ts`, 1])) })}\n`,
    "src/shared.ts": shared("1", "\"a\""), "test/setup/tmp-hygiene.ts": "export {};\n",
    ...Object.fromEntries(waits.map((ms, i) => [`test/s${i}.test.ts`, suite(`suite ${i}`, ms)])),
  }, "base");
  const clone = gitRepo({ cloneFrom: origin.dir, kind: "t18112-clone" });
  t.after(() => clone.cleanup());
  mkdirSync(join(clone.dir, "node_modules", "@types"), { recursive: true });
  for (const name of ["tsx", "@types/node"]) symlinkSync(realpathSync(join(REPO_ROOT, "node_modules", name)), join(clone.dir, "node_modules", name));
  origin.git("checkout", "-q", "-b", "pr", base);
  const headSha = commit(origin, { "src/shared.ts": shared("2", "\"a\"") }, "pr");
  origin.git("update-ref", `refs/pull/${PR}/head`, headSha);
  origin.git("checkout", "-q", "main");
  commit(origin, { "src/shared.ts": shared("1", "\"b\"") }, "main moved");
  const binary = join(root, "sandbox");
  writeFileSync(binary, "#!/bin/sh\nwhile [ \"$1\" != \"--\" ]; do shift; done\nshift\nexec \"$@\"\n");
  chmodSync(binary, 0o755);
  const w: World = { origin, clone, lock: join(root, "check.lock"), target: { prNumber: PR, baseRef: "main", headSha },
    ports: { sandbox: () => ({ mode: "bwrap", binary }),
      slot: async () => ({ outcome: "acquired", concurrency: options.concurrency ?? 1, waitedMs: 0, note: "", refresh: () => {}, release: () => {} }) },
    ask: () => check.judgeMergedHead(clone.dir, w.target, w.lock, true, w.ports) };
  return w;
}

/** The same world, with main gaining `files()` while each check runs. */
function advancing(w: World, files: () => Files): World {
  const sandbox = w.ports.sandbox!;
  w.ports = { ...w.ports, sandbox: () => { commit(w.origin, files(), "main moved again"); return sandbox(); } };
  return w;
}

test("W1-T18112 criterion 1: a run whose suites keep ending is not stopped, even past twice their recorded cost", async (t) => {
  const w = world(t, { waits: [4_000, 4_000, 4_000, 4_000], thresholdMs: 12_000 });
  const judged = await w.ask();
  assert.equal(judged.verdict, "pass", judged.reason);
  assert.equal(judged.suites, 4);
  assert.ok(judged.elapsedMs! > 16_000, `the run outlasted the 12,000 ms limit: ${judged.elapsedMs}`);
});

test("W1-T18112 criterion 2: a stopped run's reason names the limit and how many suites ended, before any command text", async (t) => {
  const w = world(t, { waits: [0, 90_000], thresholdMs: 6_000, concurrency: 2 });
  const judged = await w.ask();
  assert.equal(judged.verdict, "cannot-run");
  assert.equal(judged.reason, "the suites did not finish: none ended for 6000 ms, and 1 of 2 had ended");
});

test("W1-T18112 criterion 3: a pass still counts after main gains commits that touch none of the pull request's own files", async (t) => {
  let n = 0;
  const w = advancing(world(t), () => ({ "src/other.ts": `export const other = ${++n};\n` }));
  const judged = await w.ask();
  assert.equal(judged.verdict, "pass", judged.reason);
  assert.equal(n, 1, "main moved while the check ran");
  assert.notEqual(judged.mainSha, w.origin.git("rev-parse", "main"));
  assert.equal(await check.mergedHeadMoved(w.clone.dir, w.target, judged.mainSha), undefined, "and it still counts at the write");
});

test("W1-T18112 criterion 4: invariant:own-file-change-is-never-skipped — a pass is not used once main changes one of the pull request's own files again", async (t) => {
  await t.test("an own file, asked again once and then left to the update", async (sub) => {
    let n = 0;
    const w = advancing(world(sub), () => ({ "src/shared.ts": shared("1", `"c${++n}"`) }));
    const [first, second] = [await w.ask(), await w.ask()];
    assert.deepEqual([first.verdict, second.verdict], ["running", "cannot-run"]);
    for (const judged of [first, second]) assert.match(judged.reason!, /^main moved from [0-9a-f]{40} to [0-9a-f]{40}, changing src\/shared\.ts$/);
    assert.equal(existsSync(w.lock), false);
  });
  await t.test("a path that refreshes every pull request", async (sub) => {
    const judged = await advancing(world(sub), () => ({ "scripts/some-baseline.json": "{}\n" })).ask();
    assert.deepEqual([judged.verdict, /changing scripts\/some-baseline\.json$/.test(judged.reason!)], ["running", true], judged.reason);
  });
  await t.test("a main that did not only move forward", async (sub) => {
    const w = world(sub);
    const judged = await w.ask();
    assert.equal(judged.verdict, "pass", judged.reason);
    w.origin.git("reset", "-q", "--hard", "HEAD~1");
    commit(w.origin, { "src/other.ts": "export const other = 1;\n" }, "rewritten");
    const moved = await check.mergedHeadMoved(w.clone.dir, w.target, judged.mainSha);
    assert.equal(moved?.again, true);
    assert.match(moved!.reason, /its new commits were not read: .*merge-base/);
  });
  await t.test("an origin that does not answer, and a pass that names no main", async (sub) => {
    const w = world(sub);
    assert.match((await check.mergedHeadMoved(w.clone.dir, w.target, undefined))!.reason, /^main moved from undefined/);
    w.clone.git("remote", "set-url", "origin", join(w.clone.dir, "gone"));
    const unread = await check.mergedHeadMoved(w.clone.dir, w.target, w.target.headSha);
    assert.equal(unread?.again, false, "this head was outrun once already");
  });
  await t.test("a head that moved is never asked again", async (sub) => {
    const w = world(sub);
    const moved = await check.mergedHeadMoved(w.clone.dir, { ...w.target, headSha: "e".repeat(40) }, w.origin.git("rev-parse", "main"));
    assert.deepEqual([moved?.again, /^the head moved from e{40}/.test(moved!.reason)], [false, true]);
  });
});

test("W1-T18112 criterion 5: invariant:hung-run-is-stopped — a run in which no suite ends within the limit is stopped and gives no pass", async (t) => {
  const w = world(t, { waits: [90_000], thresholdMs: 3_000 });
  const judged = await w.ask();
  assert.equal(judged.verdict, "cannot-run", judged.reason);
  assert.match(judged.reason!, /did not finish/);
  assert.ok(judged.elapsedMs! < 60_000, `stopped long before the suite would end: ${judged.elapsedMs}`);
  assert.equal(existsSync(w.lock), false);
});
