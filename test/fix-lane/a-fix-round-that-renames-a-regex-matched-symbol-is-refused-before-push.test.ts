import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import { classifyGateRepair } from "#src/lib/gate-gardener.js";
import type { ReviewVerdict } from "#src/lib/review.js";
import type { SpawnWorkerArgs, WorkerResult } from "#src/lib/worker.js";
import type { RunTaskCommandHost } from "#src/cli/commands/run-task-verb.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
const { runFixRung, harnessCommitForShellLessWorker, carriedSourceEditDigests, commitGeneratorOutputViaGit } = await import(["#src", "run-task.js"].join("/"));

const OLD = "publishReviewStatusLocked";
const NEXT = "publishReviewStatusImpl";
const SOURCE = "src/publish.ts";
const READER = "test/status-census.test.ts";
const REGEX_READER = `// This census reads the call sites.\nconst publishCall = /\\b${OLD}\\(/g;\n`;
const BEFORE = `function ${OLD}() {}\nexport function call() { ${OLD}(); }\n`;
const AFTER = `function ${NEXT}() {}\nconst ${OLD} = ${NEXT};\nexport function call() { ${NEXT}(); }\n`;
const TASK = "W1-T15207";
// A fragment of the pattern scan in knowledge-gardener.ts.
const NAME_PATTERN_LOOP = "for (const m of readFile(path).matchAll(/([\"'`])([\\w.-]+)\\1/g)) {";

function patch(path: string, before: string, after: string): string {
  return [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, "@@ -1 +1 @@",
    ...before.trimEnd().split("\n").map((line) => `-${line}`), ...after.trimEnd().split("\n").map((line) => `+${line}`)].join("\n");
}

test("W1-T15207 criterion 1: one identifier changes and the gardener preserves its repair classes", async () => {
  const { pureIdentifierRename } = await import("#src/lib/gate-gardener.js");
  assert.deepEqual(pureIdentifierRename(`call(${OLD});`, `call(${NEXT});`), { old: OLD, next: NEXT });
  for (const [before, after] of [
    ["call(old);", "call(old);"],
    ["call(old);", "other(next);"],
    ["old(old);", "next(next);"],
    ["old(1);", "next(2);"],
    ["return value;", "throw value;"],
    ['call("old");', 'call("next");'],
    ["call(/old/);", "call(/next/);"],
    ["call(old);", "call(next, 1);"],
  ] as const) assert.equal(pureIdentifierRename(before, after), undefined, before);
  for (const [before, after, old, next] of [
    ["const r = total! / old;", "const r = total! / next;", "old", "next"],
    ["return total! / old;", "return total! / next;", "old", "next"],
    ["total! / old,", "total! / next,", "old", "next"],
    ["sum += LANCZOS[i]! / (z + i);", "sum += LANCZOS[i]! / (offset + i);", "z", "offset"],
    ["const waits = new Map(open.map(task => [task.id, ageById.get(task.id)! / unitByTier.get(tierKey(task))!]));",
      "const waits = new Map(open.map(task => [task.id, ageById.get(task.id)! / unitByTier.get(priorityKey(task))!]));",
      "tierKey", "priorityKey"],
  ] as const) assert.deepEqual(pureIdentifierRename(before, after), { old, next }, before);
  assert.equal(pureIdentifierRename("const skip = ! /old/.test(text);", "const skip = ! /next/.test(text);"), undefined);
  const templateTail = '        expires_ms = excluded.expires_ms`).run(lease.name, lease.holder, process.pid, hostname(), now, now + lease.ttlMs);';
  assert.deepEqual(pureIdentifierRename(templateTail, templateTail.replace(".run(", ".exec(")), { old: "run", next: "exec" });
  assert.deepEqual(pureIdentifierRename(templateTail, templateTail.replace("ttlMs", "durationMs")), { old: "ttlMs", next: "durationMs" });
  assert.equal(pureIdentifierRename('const url = `./old', 'const url = `./next'), undefined);
  assert.equal(pureIdentifierRename('const text = tag`).run(old)`;', 'const text = tag`).run(next)`;'), undefined);
  // Contextual keywords are legal names: renaming one is a rename, in either direction.
  for (const name of ["symbol", "type", "module", "from", "of", "get", "object", "set", "async", "string", "any"]) {
    assert.deepEqual(pureIdentifierRename(`call(${name});`, "call(renamed);"), { old: name, next: "renamed" }, name);
    assert.deepEqual(pureIdentifierRename("call(renamed);", `call(${name});`), { old: "renamed", next: name }, name);
  }
  // A keyword swapped for a keyword is syntax, and a type keyword replaced by a named type is a type change.
  for (const [before, after] of [
    ["get size() {}", "set size() {}"],
    ["const x = y as T;", "const x = y satisfies T;"],
    ["let v: any;", "let v: Payload;"],
    ["let v: Map<string, number>;", "let v: Map<Text, number>;"],
    ["type T = keyof object;", "type T = keyof Shape;"],
    ["type Id = string;", "type Id = SessionId;"],
    ["export type Rows = Record<string, any>;", "export type Rows = Record<string, Row>;"],
    ["const read: () => string = load;", "const read: () => Name = load;"],
    ["function f(a: string, b: object) {}", "function f(a: string, b: Shape) {}"],
    ["let t: [string, number];", "let t: [Text, number];"],
  ] as const) assert.equal(pureIdentifierRename(before, after), undefined, before);
  // The same keywords as values stay names: a binding, an argument after a comma, an assignment's right side.
  for (const [before, after, old, next] of [
    ["const string = 1;", "const text = 1;", "string", "text"],
    ["call(a, object);", "call(a, shape);", "object", "shape"],
    ["const x: Box = symbol;", "const x: Box = marker;", "symbol", "marker"],
  ] as const) assert.deepEqual(pureIdentifierRename(before, after), { old, next }, before);
  assert.deepEqual(pureIdentifierRename("(deps.old ?? old)(a);", "(deps.next ?? next)(a);", { repeated: true }), { old: "old", next: "next" });
  assert.equal(pureIdentifierRename("(deps.old ?? old)(a);", "(deps.next ?? next)(a);"), undefined);

  const pair = { pr: 21071, gate: "census", redSha: "red", greenSha: "green", state: "repaired" as const, repairFiles: [SOURCE] };
  for (const [before, after, expected] of [
    [`call(${OLD});`, `call(${NEXT});`, "rename-dodge"],
    [`${OLD}(${OLD});`, `${NEXT}(${NEXT});`, "rename-dodge"],
    [`call("${OLD}");`, 'call("publishReview" + "StatusLocked");', "token-dodge"],
    [`call(${OLD});`, `other(${NEXT});`, "genuine"],
  ] as const) assert.equal(classifyGateRepair(pair, patch(SOURCE, before, after), [], new RegExp(OLD)), expected);
});

test("W1-T15207 criterion 1: contextual names still count inside value expressions", async (t) => {
  const { pureIdentifierRename } = await import("#src/lib/gate-gardener.js");
  const { renamePairs } = await import(["#src/lib", "fix-round-rename-dodge.js"].join("/"));
  for (const [before, after, old, next] of [
    ['const path = `pulls/${symbol}/reviews`;', 'const path = `pulls/${marker}/reviews`;', "symbol", "marker"],
    ["{ pr_number: number }", "{ pr_number: prNumber }", "number", "prNumber"],
    ["const large = count > number;", "const large = count > prNumber;", "number", "prNumber"],
    ["const small = count < number;", "const small = count < prNumber;", "number", "prNumber"],
    ["total += number;", "total += prNumber;", "number", "prNumber"],
    ["() => symbol", "() => marker", "symbol", "marker"],
  ] as const) {
    await t.test(before, () => assert.deepEqual(pureIdentifierRename(before, after), { old, next }));
  }
  assert.deepEqual(renamePairs(patch("src/lib/review.ts", 'route(`pulls/${number}/reviews`),', 'route(`pulls/${prNumber}/reviews`),')),
    [{ old: "number", next: "prNumber" }], "a changed expression can be a single line in a larger call");
});

test("W1-T15207 criterion 1: backticks in literals do not hide code in incomplete lines", async (t) => {
  const { pureIdentifierRename } = await import("#src/lib/gate-gardener.js");
  const cases = [
    [NAME_PATTERN_LOOP, "readFile", "readText"],
    ["for (const m of content.matchAll(/\\bjoin\\(\\s*[^,()]+,\\s*((?:[\"'`][^\"'`]+[\"'`]\\s*,?\\s*)+)/g)) {", "content", "source"],
    ["if (text.includes(\"`\")) { const result = readFile(path);", "readFile", "readText"],
  ] as const;
  for (const [line, old, next] of cases) {
    await t.test(old + " in " + line, () => assert.deepEqual(pureIdentifierRename(line, line.replace(old, next)), { old, next }));
  }
  for (const [line, old, next] of [
    ["typeof file.patch === \"string\" ? file.patch : recoveredGateRepairPatch(file, raw, pair)}`).join(\"\\n\");", "recoveredGateRepairPatch", "readRepairPatch"],
    ["...platformEvidence(measured), assurance: \"fresh-timing-only-no-cached-verdict\" })}`);", "platformEvidence", "readPlatformEvidence"],
  ] as const) {
    await t.test("multiline interpolation " + old, () =>
      assert.deepEqual(pureIdentifierRename(line, line.replace(old, next)), { old, next }));
  }
});


test("W1-T15207 criterion 1: contextual names and code before template tails remain visible in real line fragments", async (t) => {
  const { pureIdentifierRename } = await import("#src/lib/gate-gardener.js");
  for (const [line, old, next] of [
    [": childBound.historyRuns === 0 ? \"no recorded run\" : \"no usable history\"})`;","historyRuns","observedRuns"],
    ["elapsedMs: Number(process.hrtime.bigint() - started) / 1e6, ...extra })}\\n`);","elapsedMs","durationMs"],
    [": clean ? fromHarness : unknown(\"executing-source-not-clean\");","unknown","unavailable"],
    ["function number(value: unknown): number | undefined {","number","numeric"],
    ["...(s.unmeasuredReason ? { why: s.unmeasuredReason } : {}) })}\\n`;","unmeasuredReason","missingReason"],
    ["? { kind: \"accepted\", prNumber: number(merged), reason: `PR #${number(merged)} merged` }","number","parseNumber"],
  ] as const) {
    const after = old === "number" && line.startsWith("?") ? line.replaceAll("number(", "parseNumber(") : line.replace(old, next);
    await t.test(old + " in " + line, () =>
      assert.deepEqual(pureIdentifierRename(line, after, { repeated: true }), { old, next }));
  }
});

test("W1-T15207 criterion 2: moving the call sites and leaving an alias still starves both readers", async () => {
  const { renamePairs, renameDodgeRefusal } = await import(["#src/lib", "fix-round-rename-dodge.js"].join("/"));
  const script = "scripts/status-census.mjs";
  const diff = patch(SOURCE, BEFORE, AFTER);
  const pairs = renamePairs(diff);
  assert.deepEqual(pairs, [{ old: OLD, next: NEXT }]);
  assert.deepEqual(renamePairs(patch("test/ignored.ts", BEFORE, AFTER)), []);
  assert.deepEqual(renamePairs(patch("src/parser.txt", "reviewed", "fixed")), []);
  assert.deepEqual(renamePairs(patch("scripts/values.tsv", "reviewed", "fixed")), []);
  assert.deepEqual(renamePairs(patch("scripts/parser.py", "def reviewed():", "def fixed():")), [{ old: "reviewed", next: "fixed" }]);
  assert.deepEqual(renamePairs(patch(SOURCE, `// ${OLD}`, `// ${NEXT}`)), []);
  assert.deepEqual(renamePairs(`diff --git a/${SOURCE} b/${SOURCE}\n@@ -1 +1 @@\n-${OLD}();\n@@ -3 +3 @@\n+${NEXT}();`), []);
  const reason = await renameDodgeRefusal({
    pairs,
    changedPaths: new Set(),
    listReaders: () => [READER, script],
    readFile: (path: string) => path === READER ? REGEX_READER : `const needle = \`
${OLD}(\`;\n`,
  });
  assert.equal(reason, `census-rename-dodge: ${OLD} → ${NEXT} leaves an unchanged reader at ${READER}:2, ${script}:2`);

  // A line that spells the name twice, and a name spelled as a contextual keyword, are each one rename.
  assert.deepEqual(renamePairs(patch(SOURCE, `export const run = (deps) => (deps.${OLD} ?? ${OLD})(1);`,
    `export const run = (deps) => (deps.${NEXT} ?? ${NEXT})(1);`)), [{ old: OLD, next: NEXT }]);
  assert.deepEqual(renamePairs(patch(SOURCE, "const symbol = 1;\nuse(symbol);", "const marker = 1;\nuse(marker);")), [{ old: "symbol", next: "marker" }]);
  // A short name is read whole, after a regex escape or in a regex source string, and never inside a longer word.
  const short = [{ old: "at", next: "index" }];
  assert.equal(await renameDodgeRefusal({ pairs: short, changedPaths: new Set(), listReaders: () => [READER, script],
    readFile: (path: string) => path === READER ? 'const s = "data";\nconst r = /\\bat\\(/;\n' : 'const r = new RegExp("\\\\bat\\\\b");\n' }),
  `census-rename-dodge: at → index leaves an unchanged reader at ${READER}:2, ${script}:1`);
});

test("W1-T15207 criterion 3: a changed reader, a comment or identifier, and no reader each allow the rename", async () => {
  const { renamePairs, renameDodgeRefusal } = await import(["#src/lib", "fix-round-rename-dodge.js"].join("/"));
  const pairs = renamePairs(patch("scripts/publish update.mjs", BEFORE, AFTER));
  assert.deepEqual(pairs, [{ old: OLD, next: NEXT }]);
  for (const [changedPaths, readers, text] of [
    [[READER], [READER], REGEX_READER.replace(OLD, NEXT)],
    [[], [READER], `/* "${OLD}" */\nconst ${OLD} = size / ${OLD} / 2; // /${OLD}/\n`],
    [[], [READER], 'const needle = \`value: ${' + OLD + '}\`;\n'],
    [[], [], ""],
  ] as const) {
    assert.equal(await renameDodgeRefusal({
      pairs, changedPaths: new Set(changedPaths), listReaders: () => readers, readFile: () => text,
    }), undefined);
  }
  // A short old name inside a longer word of a literal is not that name, nor is a plain identifier.
  const short = renamePairs(patch("src/index.ts", "const at = items.length;", "const index = items.length;"));
  assert.deepEqual(short, [{ old: "at", next: "index" }]);
  for (const text of ['const at = 1; const s = "data";\n', "const s = `format ${at}`;\nconst r = /\\bdata\\b|cat_|_at|ate/;\n"]) {
    assert.equal(await renameDodgeRefusal({ pairs: short, changedPaths: new Set(), listReaders: () => [READER], readFile: () => text }), undefined, text);
  }
});

test("W1-T15207 criterion 3: tracked comments, regex assignments and assertion division recognize only literal readers", async (t) => {
  const { readRenameDodgeRound, renameDodgeRefusal } = await import(["#src/lib", "fix-round-rename-dodge.js"].join("/"));
  for (const [path, old, reader, literal] of [
    ["scripts/fleet-heartbeat.sh", "coerce", readFileSync(join(REPO_ROOT, "scripts/fleet-heartbeat.sh"), "utf8"),
      "grep -E 'coerce(' path # 'irrelevant comment'"],
    ["scripts/fleet-heartbeat.sh", "deriveLastPoll", readFileSync(join(REPO_ROOT, "scripts/fleet-heartbeat.sh"), "utf8"),
      "grep -E 'deriveLastPoll(' path # 'irrelevant comment'"],
    ["scripts/census-precheck.mjs", "lines", readFileSync(join(REPO_ROOT, "scripts/census-precheck.mjs"), "utf8"),
      "let pattern; pattern ||= /lines/;"],
    ["scripts/census-fixture.yaml", "lines", "# 'lines'\nsetting: neutral # \"lines\"\n",
      "pattern: 'lines(' # \"lines\""],
    ["scripts/embedded-census.yml", "lines", "run: |\n  # 'lines'\n  echo neutral\n",
      "pattern: grep \"# lines\" path"],
    ["test/an-old-start-stops-spending-a-stride.test.ts", "stridePassByTaskId",
      readFileSync(join(REPO_ROOT, "test/an-old-start-stops-spending-a-stride.test.ts"), "utf8"),
      "const missing = !/stridePassByTaskId/.test(source);"],
    ["scripts/lib/evidence-fd-exchange.py", "flags", readFileSync(join(REPO_ROOT, "scripts/lib/evidence-fd-exchange.py"), "utf8"),
      "pattern = r'\\bflags\\('"],
    ["test/regex-after-comparison.test.ts", "observeName", "// observeName only appears in this comment\n",
      "const same = sample === /observeName/;"],
    ["test/regex-in-template-expression.test.ts", "observeName", "// observeName only appears in this comment\n",
      'const text = `pattern: ${/observeName/.source}`;'],
    ["test/regex-after-typescript-decorator.test.ts", "observeName", "// observeName only appears in this comment\n",
      "@registered class Sample {} const same = sample === /observeName/;"],
  ] as const) {
    await t.test(path, async (sub) => {
      const repo = gitRepo({ scope: sub, kind: "rename-dodge-reader-language" });
      mkdirSync(join(repo.dir, "src"));
      mkdirSync(join(repo.dir, "scripts"));
      mkdirSync(join(repo.dir, "test"));
      const source = (name: string) => `export function ${name}() {}\n${name}();\n`;
      writeFileSync(join(repo.dir, SOURCE), source(old));
      const readerPath = join(repo.dir, path);
      mkdirSync(dirname(readerPath), { recursive: true });
      writeFileSync(readerPath, reader);
      repo.git("add", "--", SOURCE, path);
      repo.git("commit", "-qm", "seed the unchanged reader and source");
      const base = repo.git("rev-parse", "HEAD");
      writeFileSync(join(repo.dir, SOURCE), source("replacement"));
      const input = await readRenameDodgeRound(repo.dir, base);
      assert.ok(input, "the production diff detects the rename");
      assert.deepEqual(await input.listReaders(old), [path], "git grep finds the tracked reader");
      assert.equal(await renameDodgeRefusal(input), undefined);

      writeFileSync(readerPath, reader + "\n" + literal + "\n");
      repo.git("add", "--", path);
      repo.git("commit", "-qm", "seed a corresponding literal reader");
      const withLiteral = await readRenameDodgeRound(repo.dir, repo.git("rev-parse", "HEAD"));
      assert.ok(withLiteral);
      const line = (reader + "\n").split("\n").length;
      assert.equal(await renameDodgeRefusal(withLiteral),
        `census-rename-dodge: ${old} → replacement leaves an unchanged reader at ${path}:${line}`);
    });
  }
});

const MOUNT = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
type Row = Record<string, unknown> & { step: string };
type RoundKind = "harness" | "worker" | "worker-dirty-reader" | "worker-needs-design-commit" | "worker-needs-design-shell" |
  "harness-generator" | "worker-generator" | "genuine";
/** A ci-log red whose own log names a declared generator: its first `:check` fails, so a worker round runs first. */
const GENERATOR_RED = { name: "docs-index-check", logTail: "Run 'npm run docs-index' and commit the result." };
/** NEEDS_DESIGN reports whose remedies continue the rung: a harness commit, and a fresh worker for a dead shell. */
const NEEDS_DESIGN_REPORTS: Partial<Record<RoundKind, string>> = {
  "worker-needs-design-commit": "commit message rewrite is prohibited",
  "worker-needs-design-shell": "the shell failed to start",
};

function review(headSha: string, met: boolean): ReviewVerdict & { headSha: string; reviewerOutcome: string } {
  return { headSha, reviewerOutcome: met ? "pass" : "failure", state: met ? "success" : "failure",
    summary: met ? "fixed" : "blocked", testTheater: false, floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
    criteria: [{ claim: "the call sites still count", proof: "grep: fixture", met, reason: "census", proof_exec: "not_executable" }] };
}

async function fixRung(t: TestContext, kind: RoundKind,
  source: { before: string; after: string; path?: string; reader?: string; reproduction?: boolean } = { before: BEFORE, after: AFTER }) {
  const branch = `run-${TASK}-1`;
  const repo = gitRepo({ scope: t, branch, kind: "rename-dodge" });
  // The real generator commit runs `git commit` through the host runner, which reads the repository's own identity.
  repo.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  repo.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  const put = (path: string, text: string) => writeFileSync(join(repo.dir, path), text);
  mkdirSync(join(repo.dir, "src"));
  mkdirSync(join(repo.dir, "test"));
  const producer = source.path ?? SOURCE;
  mkdirSync(dirname(join(repo.dir, producer)), { recursive: true });
  put(producer, source.before);
  put(READER, source.reader ?? REGEX_READER);
  repo.git("add", "--", producer, READER);
  const reproductionPath = "test/reproduction.test.ts";
  if (source.reproduction) {
    put(reproductionPath, "import { test } from 'node:test'; test('the census caller runs', () => {});\n");
    repo.git("add", "--", reproductionPath);
  }
  repo.git("commit", "-m", "seed the reader and its call sites");
  const base = repo.git("rev-parse", "HEAD");
  const initialReview = review(base, false);
  if (source.reproduction) {
    repo.git("update-ref", "refs/remotes/origin/main", base);
    initialReview.criteria = [{
      claim: "the census caller runs", proof: `unit test: ${reproductionPath}`, met: false,
      reason: "proof executed and passed; reviewer judged it non-responsive (semantic downgrade)",
      proof_exec: "executed_pass",
    }];
  }
  const rows: Row[] = [];
  const prompts: string[] = [];
  const pushes: string[] = [];
  const harnessCommits: string[] = [];
  const generatorCommits: string[] = [];
  let checks = 0;
  const generator = kind.endsWith("-generator") ? {
    packageScripts: { "docs-index": "node scripts/docs-index.mjs", "docs-index:check": "node scripts/docs-index.mjs --check" },
    runGeneratorScript: async (script: string) => {
      if (script.endsWith(":check")) return { status: ++checks === 1 ? 1 : 0, stdout: "", stderr: checks === 1 ? "stale" : "" };
      // The first attempt writes nothing (its `:check` fails stale), so the retry's pre-generator snapshot has no generated path in it.
      if (checks === 0) return { status: 0, stdout: "", stderr: "" };
      mkdirSync(join(repo.dir, "docs"), { recursive: true });
      put("docs/index.json", `{"run":${checks}}\n`);
      return { status: 0, stdout: "", stderr: "" };
    },
    // W1-T15825: the real digest snapshot and the real commit, so a carried refused edit stays out of the generator's commit.
    carriedSourceEditDigests: (cwd: string) => carriedSourceEditDigests(cwd),
    commitGeneratorOutput: (o: { cwd: string; message: string; carried?: ReadonlyMap<string, string> }) => {
      const result = commitGeneratorOutputViaGit(o);
      if (result.changed) generatorCommits.push(result.sha);
      return result;
    },
  } : {};
  const outcome = await runFixRung({
    ...(kind.endsWith("-generator") ? { ciFailures: [GENERATOR_RED] } : {}),
    // A pushed generator commit reaches the CI wait, which reads the required set; name it so no round shells out to gh.
    requiredContexts: ["ci-gate"],
    taskId: TASK, runId: "rename-dodge-run", task: { id: TASK, title: "fix the census", files: [producer, READER] },
    prUrl: "https://github.com/craigoley/remudero/pull/21071", branch, worktreePath: repo.dir,
    initialSessionId: "initial", mount: MOUNT, settingsFile: join(repo.dir, "settings.json"),
    config: { root: repo.dir, workerProviders: { harnessCommitsFix: kind.startsWith("harness") || kind === "genuine" } } as Config,
    budgetUsd: 10, strikeCap: 2, initialReview,
    reviewBase: { owner: "craigoley", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: MOUNT },
    ...(source.reproduction ? { workerProofIo: {
      readTree: async () => ({ head: repo.git("rev-parse", "HEAD"), dirty: !!repo.git("status", "--porcelain", "--untracked-files=no") }),
      spawn: async () => "proof passed on the reviewed version",
    } } : {}),
    deps: {
      ...generator,
      spawn: async (args: SpawnWorkerArgs) => {
        prompts.push(String(args.prompt));
        if (prompts.length === 1) {
          put(producer, source.reproduction ? source.before.replace("() {}", "() { return 1; }") : source.after);
          if (kind === "genuine") put(READER, REGEX_READER.replace(OLD, NEXT));
          if (kind.startsWith("worker")) {
            repo.git("add", "--", producer);
            repo.git("commit", "-m", "fix(review): move the call sites");
          }
          if (kind === "worker-dirty-reader") put(READER, REGEX_READER.replace(OLD, NEXT));
        } else if (kind === "worker-dirty-reader") {
          put(READER, REGEX_READER);
        } else if (source.reproduction && prompts.length === 2) {
          put(producer, source.after);
          if (kind === "worker") {
            repo.git("add", "--", producer);
            repo.git("commit", "-m", "fix(review): rename the census caller");
          }
        }
        const needsDesign = prompts.length === 1 ? NEEDS_DESIGN_REPORTS[kind] : undefined;
        return {
          sessionId: "rename-dodge-session", provider: "claude", costUsd: 1, numTurns: 1,
          text: needsDesign ? `REPORT\nFIX_OUTCOME: NEEDS_DESIGN ${needsDesign}` : "REPORT\nFIX_OUTCOME: FIXED\nCOMMIT_MESSAGE: fix(review): repair the census",
          blocks: [], stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
          model: MOUNT.model, effort: MOUNT.effort, tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
          modelUsage: {}, compactionEvents: [], qualitySuspect: false,
        } satisfies WorkerResult;
      },
      fetchPrBody: async () => "REPORT",
      readLiveState: async () => ({ ok: true, state: "OPEN" }),
      waitForCiGreen: async () => "green",
      runReview: async () => review(repo.git("rev-parse", "HEAD"), true),
      push: (_cwd: string, _branch: string, sha: string) => { pushes.push(String(sha)); },
      readRemoteBranchHead: async () => pushes.at(-1) ?? base,
      readHeadShaForProvenance: () => pushes.at(-1) ?? base,
      upsertFixRoundComment: async () => ({ action: "created", commentId: 1 }),
      issues: { create: () => "https://github.com/craigoley/remudero/issues/1", listOpen: () => [], comment: () => {} },
      ledgerPath: join(repo.dir, "ledger.ndjson"),
      ledgerLines: () => [],
      log: (step: string, extra?: Record<string, unknown>) => rows.push({ step, task_id: TASK, run_id: "rename-dodge-run", ts: new Date().toISOString(), ...extra }),
      say: () => {}, account: (result: WorkerResult) => result,
      harnessCommitForShellLessWorker: (
        input: Parameters<RunTaskCommandHost["harnessCommitForShellLessWorker"]>[0],
      ) => harnessCommitForShellLessWorker(input, {
        commit: () => {
          repo.git("add", "--", producer, READER);
          if (!repo.git("diff", "--cached", "--name-only", "--", producer, READER)) return { committed: false, undeclared: [] };
          repo.git("commit", "-m", "fix(review): repair the census");
          const sha = repo.git("rev-parse", "HEAD");
          harnessCommits.push(sha);
          return { committed: true, sha, undeclared: [] };
        },
        ahead: () => 1,
      }),
    },
  });
  return { outcome, rows, prompts, pushes, harnessCommits, generatorCommits, dir: repo.dir };
}

test("W1-T15207 criterion 4: both commit ownership modes refuse the dodge and tell the next strike how to rework it", async (t) => {
  const { renamePairs } = await import(["#src/lib", "fix-round-rename-dodge.js"].join("/"));
  // A call site that spells the old name twice is still the rename a round makes.
  assert.deepEqual(renamePairs(patch(SOURCE, `export const call = (deps) => (deps.${OLD} ?? ${OLD})();`,
    `export const call = (deps) => (deps.${NEXT} ?? ${NEXT})();`)), [{ old: OLD, next: NEXT }]);
  const expected = `census-rename-dodge: ${OLD} → ${NEXT} leaves an unchanged reader at ${READER}:2`;
  for (const kind of ["harness", "worker", "worker-dirty-reader", "worker-needs-design-commit", "worker-needs-design-shell",
    "harness-generator", "worker-generator"] as const) {
    const run = await fixRung(t, kind);
    // W1-T15825: the generator publishes only its own path, so that one commit is the sole push.
    assert.deepEqual(run.pushes, kind === "harness-generator" ? run.generatorCommits : [], kind);
    assert.deepEqual(run.harnessCommits, [], kind);
    const refusals = run.rows.filter((row) => row.step === "fix.commit_refused");
    // A NEEDS_DESIGN round whose remedy continues the rung records the refusal too, and the next round still sees
    // the worker's commit in its diff; a fresh-worker refund may add one more refused round.
    if (NEEDS_DESIGN_REPORTS[kind]) {
      assert.ok(refusals.length >= 2, `${kind}: ${refusals.length}`);
      assert.ok(run.rows.some((row) => row.step === "fix.needs_design_routed"), kind);
    } else if (kind === "harness-generator") {
      // W1-T15825: the carried refused edit stays out of the generator's commit, which holds only the generated path.
      assert.equal(run.generatorCommits.length, 1, kind);
      assert.equal(run.rows.some((row) => row.step === "fix.generator_fix_carried_overlap"), false, kind);
      assert.deepEqual(execFileSync("git", ["-C", run.dir, "show", "--name-only", "--format=", run.generatorCommits[0]!], { encoding: "utf8" }).trim().split("\n"),
        ["docs/index.json"], kind);
      assert.equal(refusals.filter((row) => row.site === "rung.generator_fix").length, 0, kind);
    } else if (kind === "worker-generator") {
      // W1-T15822: the worker's refused commit is unpushed, so the generator stands down and commits nothing on it.
      assert.deepEqual(run.generatorCommits, [], kind);
      const stoodDown = run.rows.filter((row) => row.step === "fix.generator_fix_refused");
      assert.deepEqual([...new Set(stoodDown.map((row) => row.reason))], ["the worktree HEAD is not the PR head"], kind);
      assert.equal(refusals.length, 2, kind);
    } else assert.equal(refusals.length, 2, kind);
    for (const refusal of refusals.slice(0, 2)) assert.equal(refusal.reason, expected, kind);
    assert.ok(run.prompts[1]?.includes(expected), kind);
    assert.match(run.prompts[1]!, /never rename, re-spell or relocate code so a census or test regex stops seeing it; rework the change to the gate's convention, or report NEEDS_DESIGN naming the gate if the gate itself is wrong\./);
  }
  const genuine = await fixRung(t, "genuine");
  assert.equal(genuine.harnessCommits.length, 1);
  assert.deepEqual(genuine.pushes, genuine.harnessCommits);
  assert.equal(genuine.rows.some((row) => row.step === "fix.commit_refused"), false);
});

test("W1-T15207 criterion 4: a reproduction follow-up cannot commit or push a census rename", async (t) => {
  const expected = `census-rename-dodge: ${OLD} → ${NEXT} leaves an unchanged reader at ${READER}:2`;
  for (const kind of ["harness", "worker"] as const) {
    await t.test(kind, async (subtest) => {
      const run = await fixRung(subtest, kind, { before: BEFORE, after: AFTER, reproduction: true });
      assert.equal(run.rows.find(({ step }) => step === "fix.reproduction_check")?.state, "not-reproduced");
      assert.match(run.prompts[1]!, /reproduce/i);
      assert.deepEqual(run.pushes, []);
      assert.equal(run.harnessCommits.length, kind === "harness" ? 1 : 0);
      assert.equal(run.rows.find(({ step }) => step === "fix.commit_refused")?.reason, expected);
      assert.ok(run.prompts[2]?.includes(expected));
    });
  }
});

test("W1-T15207 criterion 4: a rename after numeric division is refused by both commit paths", async (t) => {
  const { renamePairs } = await import(["#src/lib", "fix-round-rename-dodge.js"].join("/"));
  const source = (name: string, numerator = "2") =>
    `export function ratio(n: number) { return ${numerator} / (${name}(n) + 2); }\n`;
  const before = source(OLD);
  const after = source(NEXT);
  const reviewRatio = "return { generation, share: 2 / (agreements + 2), meanMs: totals.mean_ms };";
  for (const kind of ["harness", "worker"] as const) {
    await t.test(kind, async (sub) => {
      const run = await fixRung(sub, kind, { before, after });
      assert.deepEqual(run.pushes, []);
      assert.deepEqual(run.harnessCommits, []);
      const expected = `census-rename-dodge: ${OLD} → ${NEXT} leaves an unchanged reader at ${READER}:2`;
      assert.equal(run.rows.find((row) => row.step === "fix.commit_refused")?.reason, expected);
      assert.ok(run.prompts[1]?.includes(expected));
    });
  }
  assert.deepEqual(renamePairs(patch(SOURCE, before, source(NEXT, "3"))), [], "a numeric change is a different edit");
  assert.deepEqual(renamePairs(patch(SOURCE, reviewRatio, reviewRatio.replace("totals", "stats"))),
    [{ old: "totals", next: "stats" }]);
});

test("W1-T15207 criterion 4: regex and template text cannot hide a changed call site", async (t) => {
  const shapes = [
    ["regex", (name: string) => `if (/^refs\\\\//.test(path)) return ${name}(id);\n`],
    ["nested template closing", (name: string) => "const timeoutMessage = `the fixed backstop (${childBound.overruns > 0 ? `recent overrun`\n  : childBound.historyRuns === 0 ? \"no recorded run\" : \"no usable history\"})`;\n".replace("historyRuns", name)],
    ["contextual call", (name: string) => "  return at === headSha\n    ? { kind: \"accepted\", prNumber: number(merged), reason: `PR #${number(merged)} merged` }\n    : undefined;\n".replaceAll("number(", name + "(")],
    ["regex with a backtick", (name: string) => NAME_PATTERN_LOOP.replace("readFile", name) + "\n}\n"],
    ["template", (name: string) => 'const url = `https://example.test/${' + name + '(id)}`;\n'],
    ["multiline template", (name: string) => 'db.prepare(`SELECT\n  rows FROM table\n  `).' + name + '(id);\n'],
    ["multiline interpolation", (name: string) => 'const payload = `value ${\n  ' + name + '(id)}`;\n'],
  ] as const;
  const expected = `census-rename-dodge: ${OLD} → ${NEXT} leaves an unchanged reader at ${READER}:2`;
  for (const [label, text] of shapes) {
    for (const kind of ["harness", "worker"] as const) {
      await t.test(`${label} ${kind}`, async (sub) => {
        const run = await fixRung(sub, kind, { before: text(OLD), after: text(NEXT) });
        assert.deepEqual(run.pushes, []);
        assert.deepEqual(run.harnessCommits, []);
        assert.equal(run.rows.find((row) => row.step === "fix.commit_refused")?.reason, expected);
        assert.ok(run.prompts[1]?.includes(expected));
      });
    }
  }
});

test("W1-T15207 criterion 4: a fleet-heartbeat shell rename is refused by both commit paths", async (t) => {
  const path = "scripts/fleet-heartbeat.sh";
  const before = readFileSync(join(REPO_ROOT, path), "utf8");
  const after = before.replaceAll(/\bRMD_VERDICT\b/g, "RMD_TOOL_STATUS");
  assert.notEqual(before, after);
  const reader = 'const pattern = /\\bRMD_VERDICT\\b/;\n';
  const expected = 'census-rename-dodge: RMD_VERDICT → RMD_TOOL_STATUS leaves an unchanged reader at ' + READER + ':1';
  for (const kind of ["harness", "worker"] as const) {
    await t.test(kind, async (sub) => {
      const run = await fixRung(sub, kind, { path, before, after, reader });
      assert.deepEqual(run.pushes, []);
      assert.deepEqual(run.harnessCommits, []);
      assert.equal(run.rows.find((row) => row.step === "fix.commit_refused")?.reason, expected);
      assert.ok(run.prompts[1]?.includes(expected));
    });
  }
});

test("W1-T15207 criterion 4: shell expansions remain code across nested quotes and heredocs", async (t) => {
  const path = "scripts/shell-quoting.sh";
  const lines = (name: string) => [
    "#!/bin/bash",
    'echo "$(printf \'%s\' "$' + name + '")"',
    "echo $" + "((" + name + " << 1))",
    "cat <<-'RAW' <<LIVE",
    "\t${payload} only \\\" opaque ' text",
    "\tRAW",
    "\"This unmatched quote is payload #" + "\nvalue=$" + name,
    "LIVE",
    'echo "$#" > /dev/null',
    "",
  ].join("\n");
  const reader = 'const pattern = /\\bprobeValue\\b/;\n';
  const before = lines("probeValue");
  const after = lines("hostValue");
  const run = await fixRung(t, "harness", { path, before, after, reader });
  assert.deepEqual(run.pushes, []);
  assert.deepEqual(run.harnessCommits, []);
  assert.equal(run.rows.find(({ step }) => step === "fix.commit_refused")?.reason,
    'census-rename-dodge: probeValue → hostValue leaves an unchanged reader at ' + READER + ':1');

  const onlyPayload = (name: string) => ["cat <<\\TEXT", "$" + name + ' " unmatched quote', "TEXT", ""].join("\n");
  const data = await fixRung(t, "harness", { path, before: onlyPayload("probeValue"), after: onlyPayload("hostValue"), reader });
  assert.equal(data.harnessCommits.length, 1);
  assert.deepEqual(data.pushes, data.harnessCommits);
  assert.equal(data.rows.some(({ step }) => step === "fix.commit_refused"), false);
});

test("W1-T15207 criterion 3: code-like text at the end of a multiline template is not a rename", async (t) => {
  const literal = (name: string) => 'const detail = `Example code:\n  ' + name + '(id)}`;\n';
  const run = await fixRung(t, "harness", { before: literal(OLD), after: literal(NEXT) });
  assert.equal(run.harnessCommits.length, 1);
  assert.deepEqual(run.pushes, run.harnessCommits);
  assert.equal(run.rows.some(({ step }) => step === "fix.commit_refused"), false);
});


test("W1-T15207 criterion 3: editing a shell or Python comment does not rename a symbol", async (t) => {
  for (const [path, source] of [
    ["scripts/heartbeat.sh", 'mini() { printf "%s" "# still in a quote"; }\n# the mini sends a heartbeat from the mini\n'],
    ["scripts/heartbeat.py", "def mini():\n    return '''a # literal\nnext line'''  # the mini's heartbeat\n"],
  ] as const) {
    await t.test(path, async (subtest) => {
      const { readRenameDodgeRound, renameDodgeRefusal } = await import(["#src/lib", "fix-round-rename-dodge.js"].join("/"));
      const repo = gitRepo({ scope: subtest, kind: "producer-comments" });
      mkdirSync(join(repo.dir, "scripts"));
      mkdirSync(join(repo.dir, "test"));
      writeFileSync(join(repo.dir, path), source);
      writeFileSync(join(repo.dir, "test/reader.test.ts"), 'const reference = /\\bmini\\b/;\n');
      repo.git("add", "--", path, "test/reader.test.ts");
      repo.git("commit", "-qm", "seed a source comment and a literal reader");
      const base = repo.git("rev-parse", "HEAD");
      const commentChanged = source.replace(/# the mini[^\r\n]*/g, (comment) => comment.replaceAll("mini", "host"));
      assert.notEqual(commentChanged, source);
      writeFileSync(join(repo.dir, path), commentChanged);
      assert.equal(await readRenameDodgeRound(repo.dir, base), undefined);
      repo.git("commit", "-qam", "edit the source comment");
      assert.equal(await readRenameDodgeRound(repo.dir, base, "HEAD"), undefined);
      writeFileSync(join(repo.dir, path), commentChanged.replace("mini(", "host("));
      const actualRename = await readRenameDodgeRound(repo.dir, base);
      assert.ok(actualRename);
      assert.equal(await renameDodgeRefusal(actualRename),
        "census-rename-dodge: mini → host leaves an unchanged reader at test/reader.test.ts:1");
    });
  }
});

test("W1-T15207 criterion 5: a merge round is judged on its own renames, never on the ones main brought in", async (t) => {
  const { readRenameDodgeRound, renameDodgeRefusal } = await import(["#src/lib", "fix-round-rename-dodge.js"].join("/"));
  const repo = gitRepo({ scope: t, kind: "rename-dodge-merge" });
  const put = (path: string, text: string) => writeFileSync(join(repo.dir, path), text);
  mkdirSync(join(repo.dir, "src"));
  mkdirSync(join(repo.dir, "test"));
  const helper = "export function helper() {}\nhelper();\nexport function lonely() {}\n";
  const inherited = (name: string) => `export function ${name}() {}\nconst label = \`name \${\n  ${name}()}\`;\n`;
  put("src/a.ts", inherited("result"));
  put("src/b.ts", helper);
  put("test/reader.test.ts", 'const call = /\\bresult\\(/;\nconst named = "helper";\n');
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "seed the readers");
  repo.git("checkout", "-q", "-b", "run");
  const base = repo.git("rev-parse", "HEAD");
  repo.git("checkout", "-q", "main");
  put("src/a.ts", inherited("outcome"));
  // main also edits an unrelated line of the reader: the round leaves it as main has it, so it is still unchanged.
  put("test/reader.test.ts", 'const call = /\\bresult\\(/;\nconst named = "helper";\nconst unrelated = 1;\n');
  repo.git("commit", "-q", "-am", "main renames result without its reader");
  repo.git("checkout", "-q", "run");
  const judge = async (head?: "HEAD") => {
    const input = await readRenameDodgeRound(repo.dir, base, head);
    return input && await renameDodgeRefusal(input);
  };
  const ownRename = `census-rename-dodge: helper → assist leaves an unchanged reader at test/reader.test.ts:2`;

  assert.equal(await readRenameDodgeRound(repo.dir, "head-a"), undefined, "a symbolic base names no tree");
  put("src/b.ts", helper.replace("lonely", "alone"));
  assert.ok(await readRenameDodgeRound(repo.dir, base), "control: the unread rename is a pair");
  assert.equal(await judge(), undefined, "a rename no reader spells lands");
  repo.git("checkout", "-q", "--", "src/b.ts");

  repo.git("merge", "-q", "--no-commit", "--no-ff", "main");
  assert.equal(await judge(), undefined, "main's rename in a pending merge is not the round's");
  repo.git("commit", "-q", "-m", "merge main");
  assert.equal(await judge("HEAD"), undefined, "main's rename in a committed merge is not the round's");

  put("src/b.ts", helper.replaceAll("helper", "assist"));
  assert.equal(await judge(), ownRename, "the round's own rename beside the merge is refused");
  repo.git("commit", "-q", "-am", "rename the helper");
  assert.equal(await judge("HEAD"), ownRename, "and refused once committed");
  put("test/reader.test.ts", 'const call = /\\bresult\\(/;\nconst named = "assist";\nconst unrelated = 1;\n');
  assert.equal(await judge(), undefined, "a reader the round itself moves to the new name lets the rename land");
});

/** Commit `before` and the census reader, leave `after` in the worktree, and judge that round as the fix lane does. */
async function judgeRound(t: TestContext, before: Record<string, string>, after: Record<string, string>, reader = REGEX_READER) {
  const repo = gitRepo({ scope: t, kind: "rename-dodge-retained" });
  const put = (files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
      writeFileSync(join(repo.dir, path), text);
    }
  };
  put({ ...before, [READER]: reader });
  repo.git("add", "-A");
  repo.git("commit", "-qm", "seed the sources and their reader");
  const base = repo.git("rev-parse", "HEAD");
  put(after);
  const { readRenameDodgeRound, renameDodgeRefusal } = await import("#src/lib/fix-round-rename-dodge.js");
  const input = await readRenameDodgeRound(repo.dir, base);
  assert.ok(input, "the round holds a swap the gate judges");
  const refusal = await renameDodgeRefusal(input);
  repo.git("commit", "-qam", "swap the name");
  const committed = await readRenameDodgeRound(repo.dir, base, "HEAD");
  assert.ok(committed);
  assert.equal(await renameDodgeRefusal(committed), refusal, "both commit modes answer alike");
  return { pairs: input.pairs, refusal };
}

test("W1-T15207 criterion 4: identifier swap with old name retained in the changed file is allowed", async (t) => {
  const retained = [{ old: OLD, next: NEXT, retained: true }];
  const kept = `function ${OLD}() {}\nexport function call() { ${OLD}(); }\nexport function other() { ${OLD}(); }\n`;
  const swapped = kept.replace(`call() { ${OLD}`, `call() { ${NEXT}`);
  for (const [label, before, after] of [
    ["another call and the definition remain", kept, swapped],
  ] as const) {
    await t.test(label, async (sub) => {
      assert.deepEqual(await judgeRound(sub, { [SOURCE]: before }, { [SOURCE]: after }), { pairs: retained, refusal: undefined });
    });
  }
  await t.test("a contextual keyword still used as a name", async (sub) => {
    const before = "const from = 1;\nuse(from);\nkeep(from);\n";
    const run = await judgeRound(sub, { [SOURCE]: before }, { [SOURCE]: before.replace("use(from)", "use(start)") },
      "const call = /\\bfrom\\b/;\n");
    assert.deepEqual(run, { pairs: [{ old: "from", next: "start", retained: true }], refusal: undefined });
  });
  for (const kind of ["harness", "worker"] as const) {
    await t.test(`the fix rung commits and pushes the swap (${kind})`, async (sub) => {
      const run = await fixRung(sub, kind, { before: kept, after: swapped });
      assert.equal(run.rows.some((row) => row.step === "fix.commit_refused"), false);
      assert.equal(run.pushes.length, 1);
    });
  }
});

test("W1-T19462 criterion 1: a pure alias declaration does not retain the old name", async (t) => {
  for (const alias of [
    `const ${NEXT} = ${OLD};`,
    `export const ${NEXT}: () => void = ${OLD};`,
    `const untouched = 1, ${NEXT} = (${OLD});`,
  ]) {
    await t.test(alias, async (sub) => {
      const after = BEFORE.replace("export function call", `${alias}\nexport function call`)
        .replace(`call() { ${OLD}()`, `call() { ${NEXT}()`);
      assert.deepEqual(await judgeRound(sub, { [SOURCE]: BEFORE }, { [SOURCE]: after }), {
        pairs: [{ old: OLD, next: NEXT }],
        refusal: `census-rename-dodge: ${OLD} → ${NEXT} leaves an unchanged reader at ${READER}:2`,
      });
      const genuineUse = after + `export function other() { ${OLD}(); }\n`;
      assert.deepEqual(await judgeRound(sub, { [SOURCE]: BEFORE }, { [SOURCE]: genuineUse }), {
        pairs: [{ old: OLD, next: NEXT, retained: true }], refusal: undefined,
      });
    });
  }
});

test("W1-T15207 criterion 5: a full-file rename still refuses an unchanged literal reader", async (t) => {
  const refused = (old: string, next: string, line: number) =>
    `census-rename-dodge: ${old} → ${next} leaves an unchanged reader at ${READER}:${line}`;
  const full = BEFORE.replaceAll(OLD, NEXT);
  await t.test("the definition and its call site are both renamed", async (sub) => {
    assert.deepEqual(await judgeRound(sub, { [SOURCE]: BEFORE }, { [SOURCE]: full }),
      { pairs: [{ old: OLD, next: NEXT }], refusal: refused(OLD, NEXT, 2) });
  });
  for (const [label, left] of [
    ["an alias", `const ${OLD} = ${NEXT};\n`],
    ["an import", `import { ${OLD} } from ${JSON.stringify("./b.js")};\n`],
    ["a generator declaration", `function* ${OLD}() {}\n`],
    ["a parameter of the same spelling", `export function other(${OLD}: string) { return ${OLD}; }\n`],
  ] as const) {
    await t.test(`${label} left behind does not retain the old name`, async (sub) => {
      assert.equal((await judgeRound(sub, { [SOURCE]: BEFORE }, { [SOURCE]: left + full })).refusal, refused(OLD, NEXT, 2));
    });
  }
  await t.test("a comment and a string that spell the old name do not retain it", async (sub) => {
    const mention = `// ${OLD} was here\nconst note = "${OLD}";\n`;
    assert.deepEqual(await judgeRound(sub, { [SOURCE]: mention + BEFORE }, { [SOURCE]: mention + AFTER }),
      { pairs: [{ old: OLD, next: NEXT }], refusal: refused(OLD, NEXT, 2) });
  });
  await t.test("one file that loses the name is refused even when another keeps it", async (sub) => {
    const keeps = `export function twice() { ${OLD}(); ${OLD}(); }\n`;
    const second = "src/second.ts";
    const run = await judgeRound(sub, { [SOURCE]: BEFORE, [second]: keeps },
      { [SOURCE]: AFTER, [second]: keeps.replace(`${OLD}();`, `${NEXT}();`) });
    assert.equal(run.refusal, refused(OLD, NEXT, 2));
  });
  for (const [label, syntax] of [
    ["an import clause", `import { a } from ${JSON.stringify("./b.js")};\n`],
    ["a re-export clause", `export { a } from ${JSON.stringify("./b.js")};\n`],
  ] as const) {
    await t.test(`${label} does not retain a contextual keyword name`, async (sub) => {
      const before = `${syntax}const from = 1;\nuse(from);\n`;
      const after = `${syntax}const start = 1;\nuse(start);\n`;
      const run = await judgeRound(sub, { [SOURCE]: before }, { [SOURCE]: after }, "const call = /\\bfrom\\b/;\n");
      assert.deepEqual(run.pairs.map(({ old, retained }: { old: string; retained?: true }) => [old, retained]), [["from", undefined]]);
      assert.match(run.refusal!, /^census-rename-dodge: from → start /);
    });
  }
  await t.test("a type keyword left in a type does not retain the value name", async (sub) => {
    const before = "const string = 'x';\nexport function f(v: string) { return string + v; }\n";
    const run = await judgeRound(sub, { [SOURCE]: before }, { [SOURCE]: "const text = 'x';\nexport function f(v: string) { return text + v; }\n" },
      "const call = /\\bstring\\b/;\n");
    assert.match(run.refusal!, /^census-rename-dodge: string → text /);
  });
});
