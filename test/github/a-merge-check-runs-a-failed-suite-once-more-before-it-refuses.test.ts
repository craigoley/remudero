import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import "#src/cli/commands/sweep.js"; // registers the merged tree's type check, as every rmd process does
import * as check from "#src/lib/merged-head-check.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Files = Record<string, string>;
/** What a suite does on one run. `borrowed`: a test that a helper file defines fails. `none`: the file holds no test. */
type Act = "pass" | "fail" | "fail twice over" | "borrowed" | "none" | "hang";
const PR = 7;
/** Split, so the fixture's own imports do not read as this suite's. */
const [UP, HERE] = ["..", "."];
const shared = (first: string, last: string): string =>
  `export const limit = (): number => ${first};\n${Array.from({ length: 12 }, (_, i) => `// line ${i}`).join("\n")}\nexport const label = (): string => ${last};\n`;

function commit(repo: GitRepo, files: Files, message: string): string {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
    repo.git("add", "--", path);
  }
  repo.git("commit", "-q", "-m", message);
  return repo.git("rev-parse", "HEAD");
}

/** `test/<name>.test.ts`: it logs each run, then does the act listed for that run. The last act repeats. */
const suite = (name: string, acts: Act[], log: string): string => `import { test } from "node:test";
import { appendFileSync, readFileSync } from "node:fs";
import { limit } from "${UP}/src/shared.js";
import { borrowed } from "${HERE}/borrowed.js";
appendFileSync(${JSON.stringify(log)}, "${name}\\n");
const acts: string[] = ${JSON.stringify(acts)};
const run = readFileSync(${JSON.stringify(log)}, "utf8").split("\\n").filter((line) => line === "${name}").length;
const act = acts[Math.min(run, acts.length) - 1]!;
const fail = (): void => { throw new Error("run " + run); };
if (act === "borrowed") borrowed(fail);
else if (act !== "none") test("${name} run " + run, async () => {
  limit();
  if (act === "hang") await new Promise((done) => setTimeout(done, 90_000));
  if (act.startsWith("fail")) fail();
});
if (act === "fail twice over") test("${name} also", fail);
`;

interface Options { suites: Record<string, Act[]>; pr?: Files; main?: Files; thresholdMs?: number; instead?: [run: number, shell: string]; ports?: check.MergedHeadPorts }
interface Ran { judged: check.MergedHeadJudgement; row: Record<string, unknown>; suiteRuns: string[]; sandboxRuns: string[]; slots: number; released: number }

/** One check of a pull request and a main that both edit src/shared.ts. `instead` is shell that stands in for that sandbox run;
 *  its `@origin` is the repository that main moves in. */
async function ask(t: TestContext, options: Options): Promise<Ran> {
  const root = makeTempDir("t18286");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [suiteLog, sandboxLog, binary] = [join(root, "suites.log"), join(root, "sandbox.log"), join(root, "sandbox")];
  const origin = gitRepo({ kind: "t18286-origin" });
  t.after(() => origin.cleanup());
  const base = commit(origin, {
    "package.json": `${JSON.stringify({ name: "fixture", type: "module" })}\n`, "package-lock.json": "{}\n",
    "tsconfig.json": `${JSON.stringify({ compilerOptions: { module: "nodenext", target: "es2022", strict: true, skipLibCheck: true, types: ["node"] }, include: ["src", "test"] })}\n`,
    "scripts/test-tier-manifest.json": `${JSON.stringify({ thresholdMs: options.thresholdMs ?? 60_000,
      files: Object.fromEntries(Object.keys(options.suites).map((name) => [`test/${name}.test.ts`, 1])) })}\n`,
    "src/shared.ts": shared("1", "\"a\""), "test/setup/tmp-hygiene.ts": "export {};\n",
    "test/borrowed.ts": "import { test } from \"node:test\";\nexport const borrowed = (body: () => void): void => { test(\"borrowed\", body); };\n",
    ...Object.fromEntries(Object.entries(options.suites).map(([name, acts]) => [`test/${name}.test.ts`, suite(name, acts, suiteLog)])),
  }, "base");
  const clone = gitRepo({ cloneFrom: origin.dir, kind: "t18286-clone" });
  t.after(() => clone.cleanup());
  mkdirSync(join(clone.dir, "node_modules", "@types"), { recursive: true });
  for (const name of ["tsx", "@types/node"]) symlinkSync(realpathSync(join(REPO_ROOT, "node_modules", name)), join(clone.dir, "node_modules", name));
  origin.git("checkout", "-q", "-b", "pr", base);
  const headSha = commit(origin, options.pr ?? { "src/shared.ts": shared("2", "\"a\"") }, "pr");
  origin.git("update-ref", `refs/pull/${PR}/head`, headSha);
  origin.git("checkout", "-q", "main");
  commit(origin, options.main ?? { "src/shared.ts": shared("1", "\"b\"") }, "main moved");
  // It logs its own bind arguments and tree, then runs what follows `--`.
  writeFileSync(binary, `#!/bin/sh\nbinds=""\nwhile [ "$1" != "--" ]; do binds="$binds $1"; shift; done\nshift\necho "$PWD $(git rev-parse HEAD)$binds" >> '${sandboxLog}'\n` +
    (options.instead === undefined ? "" : `if [ "$(wc -l < '${sandboxLog}')" -eq ${options.instead[0]} ]; then ${options.instead[1].replaceAll("@origin", origin.dir)}; fi\n`) + "exec \"$@\"\n");
  chmodSync(binary, 0o755);
  let slots = 0;
  let released = 0;
  const lock = join(root, "check.lock");
  const judged = await check.judgeMergedHead(clone.dir, { prNumber: PR, baseRef: "main", headSha }, lock, true, { ...options.ports,
    sandbox: () => ({ mode: "bwrap", binary }),
    slot: async () => { slots++; return { outcome: "acquired", concurrency: 1, waitedMs: 0, note: "", refresh: () => {}, release: () => { released++; } }; } });
  assert.equal(existsSync(lock), false, "the lock is free");
  const lines = (path: string): string[] => existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];
  return { judged, row: check.mergedHeadLedgerFields(judged), suiteRuns: lines(suiteLog).sort(), sandboxRuns: lines(sandboxLog), slots, released };
}

test("W1-T18286 criterion 1: a suite that fails once and then passes does not refuse the merge, and the judgement names it", async (t) => {
  await t.test("a failed suite", async (sub) => {
    const { judged, row } = await ask(sub, { suites: { slow: ["fail", "pass"], steady: ["pass"] } });
    assert.equal(judged.verdict, "pass", judged.reason);
    assert.equal(judged.reason, undefined);
    assert.deepEqual([judged.suites, judged.rerunSuites, row.rerun_suites], [2, ["test/slow.test.ts"], ["test/slow.test.ts"]]);
  });
  await t.test("a check with no failed suite names none", async (sub) => {
    const { judged, row, sandboxRuns } = await ask(sub, { suites: { steady: ["pass"] } });
    assert.equal(judged.verdict, "pass", judged.reason);
    assert.deepEqual([sandboxRuns.length, "rerunSuites" in judged, "rerun_suites" in row], [1, false, false]);
  });
});

test("W1-T18286 criterion 2: the second run holds only the suite files that failed", async (t) => {
  const { judged, suiteRuns, sandboxRuns, slots, released } = await ask(t, { suites: { one: ["fail twice over", "pass"], two: ["pass"], three: ["fail", "pass"] } });
  assert.equal(judged.verdict, "pass", judged.reason);
  assert.deepEqual(suiteRuns, ["one", "one", "three", "three", "two"]);
  assert.deepEqual([...judged.rerunSuites!].sort(), ["test/one.test.ts", "test/three.test.ts"]);
  assert.equal(sandboxRuns.length, 2);
  assert.equal(sandboxRuns[1], sandboxRuns[0], "the same merged tree and the same sandbox");
  assert.deepEqual([slots, released], [1, 1], "one test slot held for both runs");
});

test("W1-T18286 criterion 3: invariant:twice-red-refuses — a suite that fails both runs still refuses the merge", async (t) => {
  await t.test("the names come from the second run", async (sub) => {
    const { judged, suiteRuns } = await ask(sub, { suites: { broken: ["fail"], slow: ["fail", "pass"] } });
    assert.equal(judged.verdict, "refused");
    assert.equal(judged.reason, "the suites failed (exit 1): broken run 2");
    assert.deepEqual([...judged.rerunSuites!].sort(), ["test/broken.test.ts", "test/slow.test.ts"], "the row shows the second run");
    assert.deepEqual(suiteRuns, ["broken", "broken", "slow", "slow"], "and there is no third");
  });
  await t.test("a failure that names no suite of the run refuses at once", async (sub) => {
    const { judged, sandboxRuns } = await ask(sub, { suites: { helped: ["borrowed", "pass"], slow: ["fail", "pass"] } });
    assert.equal(judged.verdict, "refused");
    assert.match(judged.reason!, /borrowed/);
    assert.deepEqual([sandboxRuns.length, judged.rerunSuites], [1, undefined]);
  });
  await t.test("a first run that did not reach its end refuses at once", async (sub) => {
    // It names one failed suite, and nothing says how the other ended.
    const partial = (exit: number): string => `printf 'not ok 1 - early\\n  ---\\n  location: '\\''%s/test/slow.test.ts:1:1'\\''\\n  ...\\n' "$PWD"; exit ${exit}`;
    for (const exit of [1, 137]) {
      const { judged, sandboxRuns } = await ask(sub, { suites: { slow: ["pass"], steady: ["pass"] }, instead: [1, partial(exit)] });
      assert.deepEqual([judged.verdict, judged.reason], ["refused", `the suites failed (exit ${exit}): early`]);
      assert.deepEqual([sandboxRuns.length, judged.rerunSuites], [1, undefined]);
    }
  });
  const noAnswer: Array<[string, Options, RegExp]> = [
    ["a second run with no test summary", { suites: { slow: ["fail", "pass"] }, instead: [2, "exit 0"] }, /no test summary/],
    ["a second run of zero tests", { suites: { slow: ["fail", "pass"] }, instead: [2, "printf '# tests 0\\n# fail 0\\n'; exit 0"] }, /no test summary/],
    ["a second run in which a failed suite holds no test", { suites: { slow: ["fail", "none"], other: ["fail", "pass"] } }, /ran no test of test\/slow\.test\.ts/],
    ["a second run that hangs", { suites: { slow: ["fail", "hang"], steady: ["pass"] }, thresholdMs: 6_000 }, /none ended for 6000 ms, and 0 of 1 had ended/],
    ["a second run that is killed", { suites: { slow: ["fail", "pass"] }, instead: [2, "kill -9 $$"] }, /the suites did not finish/],
  ];
  for (const [name, options, reason] of noAnswer) {
    await t.test(`${name} is no answer`, async (sub) => {
      const { judged, sandboxRuns, released } = await ask(sub, options);
      assert.equal(judged.verdict, "cannot-run", judged.reason);
      assert.match(judged.reason!, reason);
      assert.deepEqual([sandboxRuns.length, judged.rerunSuites!.includes("test/slow.test.ts"), released], [2, true, 1]);
    });
  }
});

test("a pull request that merges or closes during the second run ends the check, as it does during the first", async (t) => {
  const { judged, sandboxRuns, released } = await ask(t, { suites: { slow: ["fail", "pass"] }, thresholdMs: 6_000,
    instead: [2, "git -C '@origin' -c user.name=fixture -c user.email=fixture@example.invalid commit -q --allow-empty -m 'the pull request merged'; exec sleep 60"],
    ports: { mainReadMs: 50, pullRequestEnded: async () => true } });
  assert.deepEqual([judged.verdict, judged.ended], ["cannot-run", true], judged.reason);
  assert.match(judged.reason!, /the pull request has ended/);
  assert.deepEqual([sandboxRuns.length, judged.rerunSuites, released], [2, ["test/slow.test.ts"], 1]);
});

test("W1-T18286 criterion 4: invariant:other-refusals-stand — a conflict or a failed type check refuses at once", async (t) => {
  const refusals: Array<[string, Files, Files, RegExp]> = [
    ["a conflict", { "src/shared.ts": shared("2", "\"a\"") }, { "src/shared.ts": shared("3", "\"a\"") }, /conflicts/],
    ["a failed type check", { "src/shared.ts": shared("2", "\"a\""), "src/user.ts": `import { label } from "${HERE}/shared.js";\nexport const used: string = label();\n` },
      { "src/shared.ts": shared("1", "\"b\"").replace("label = (): string", "tag = (): string") }, /does not type-check/],
  ];
  for (const [name, pr, main, reason] of refusals) {
    await t.test(name, async (sub) => {
      const { judged, sandboxRuns, slots } = await ask(sub, { suites: { slow: ["fail", "pass"] }, pr, main });
      assert.equal(judged.verdict, "refused", judged.reason);
      assert.match(judged.reason!, reason);
      assert.deepEqual([sandboxRuns, slots, judged.rerunSuites], [[], 0, undefined]);
    });
  }
});
