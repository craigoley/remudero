// @census-reads: src/lib/fix-round-rename-dodge.ts — the refusal it imports; reader text is round fixtures.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import { readRenameDodgeRound, renameDodgeRefusal } from "#src/lib/fix-round-rename-dodge.js";
import type { ReviewVerdict } from "#src/lib/review.js";
import type { SpawnWorkerArgs, WorkerResult } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const SOURCE = "src/lib/ci-friction-gardener.ts";
const READER = "test/ops-census.test.ts";
const SUBJECT = ["@source", "text-subject"].join("-");
const PATTERN = String.raw`/\b(named|destination|target)\.checkoutDir\b/`;
const LINE = '  if (!existsSync(join(named.checkoutDir, ".git"))) return unreadable("the plan destination has no checkout on this host");';
// The two replacements and the binding from core commit 10b027a7e.
const BEFORE = `export function readDestination(named) {\n${LINE}\n  let destination;\n  try {\n    destination = read(named.checkoutDir);\n  } catch { return unreadable(); }\n}\n`;
const AFTER = BEFORE.replace(LINE, `  const checkoutDir = named.checkoutDir;\n${LINE.replace("named.checkoutDir", "checkoutDir")}`)
  .replace("read(named.checkoutDir)", "read(checkoutDir)");
const reader = (pattern = PATTERN) => `const path = "${SOURCE}";\nconst pattern = ${pattern};\n`;

async function round(t: TestContext, options: {
  before?: string; after?: string; readers?: Record<string, string>; source?: string;
} = {}) {
  const repo = gitRepo({ scope: t, kind: "binding-rename-dodge" });
  const source = options.source ?? SOURCE;
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  };
  put(source, options.before ?? BEFORE);
  for (const [path, text] of Object.entries(options.readers ?? { [READER]: reader() })) put(path, text);
  repo.git("add", "-A");
  repo.git("commit", "-qm", "seed source and unchanged readers");
  const base = repo.git("rev-parse", "HEAD");
  put(source, options.after ?? AFTER);
  const judge = async (head?: "HEAD") => {
    const input = await readRenameDodgeRound(repo.dir, base, head);
    assert.ok(input, "a binding-only round reaches the production refusal check");
    return { input, refusal: await renameDodgeRefusal(input) };
  };
  return { repo, base, put, judge };
}

test("W1-T16698 criterion 1: core 10b027a7e blinds the checkout census despite its added binding", async (t) => {
  const { repo, judge } = await round(t);
  const { input, refusal } = await judge();
  assert.deepEqual(input.pairs, [], "the old equal-token rename rule sees no pair");
  assert.equal(input.bindingRewrites?.length, 2);
  assert.deepEqual(await input.listReaders("checkoutDir"), [READER], "positive control: production Git discovers the reader");
  assert.match(refusal!, /^census-rename-dodge:/);
  assert.ok(refusal!.includes(`${READER}:2`));
  assert.ok(refusal!.includes(`${SOURCE}:3`));
  assert.ok(refusal!.includes(LINE.replace("named.checkoutDir", "checkoutDir").trim()));
  repo.git("commit", "-qam", "bind the checkout directory");
  assert.equal((await judge("HEAD")).refusal, refusal, "the pre-push tree is refused too");
});

test("W1-T16698 criterion 1: declarations in another hunk, destructuring, scripts and subject globs reach the reader", async (t) => {
  for (const declaration of ["const checkoutDir = named.checkoutDir;", "let checkoutDir = named.checkoutDir;",
    "var checkoutDir = named.checkoutDir;", "const { checkoutDir } = named;"]) {
    await t.test(declaration, async (sub) => {
      const before = `export function readDestination(named) {\n${"  // context\n".repeat(12)}${LINE}\n}\n`;
      const after = before.replace("(named) {", `(named) {\n  ${declaration}`).replace(LINE, LINE.replace("named.checkoutDir", "checkoutDir"));
      const source = "scripts/catalog.mjs";
      const readerPath = "scripts/census.mjs";
      const { judge } = await round(sub, { before, after, source, readers: {
        [readerPath]: `// ${SUBJECT}: scripts/*.mjs\nconst pattern = ${PATTERN};\n`,
      } });
      const { input, refusal } = await judge();
      assert.equal(input.bindingRewrites?.length, 1);
      assert.ok(refusal?.includes(`${readerPath}:2`));
      assert.ok(refusal?.includes(`${source}:15`));
    });
  }
});

test("W1-T16698 criterion 2: alias rewrites without a blinded unchanged reader land", async (t) => {
  const cases = {
    "matches both lines": reader(String.raw`/\bcheckoutDir\b/g`),
    "spells no expression name": reader(String.raw`/\./`),
    "generic member pattern is blinded but names no expression name": reader(String.raw`/\b\w+\.\w+\b/`),
    "no path or subject": `const pattern = ${PATTERN};\n`,
    "other subject": `// ${SUBJECT}: src/other/*.ts\nconst pattern = ${PATTERN};\n`,
    "comment path": `// ${SOURCE}\nconst pattern = ${PATTERN};\n`,
    "plain string": `const path = "${SOURCE}";\nconst pattern = "named.checkoutDir";\n`,
    "constructor regex": `const path = "${SOURCE}";\nconst pattern = new RegExp("named\\\\.checkoutDir");\n`,
    "invalid regex": reader("/[named/"),
    "longer name": reader("/renamed/"),
    "matches neither line": reader("/named\\.missing/"),
  };
  for (const [name, text] of Object.entries(cases)) {
    await t.test(name, async (sub) => {
      const { judge } = await round(sub, { readers: { [READER]: text } });
      const { input, refusal } = await judge();
      assert.equal(input.bindingRewrites?.length, 2, "the preservation case exercises the new binding path");
      assert.equal(refusal, undefined);
    });
  }
  await t.test("the round changed its reader", async (sub) => {
    const { put, judge } = await round(sub);
    put(READER, reader() + "// reader updated by this round\n");
    const { input, refusal } = await judge();
    assert.equal(input.bindingRewrites?.length, 2);
    assert.equal(refusal, undefined);
  });
});

test("W1-T16698 criterion 1: a reader spelling a Unicode member name is reached", async (t) => {
  const { judge } = await round(t, {
    before: "export function f(tree) {\n  return use(tree.π);\n}\n",
    after: "export function f(tree) {\n  const leaf = tree.π;\n  return use(leaf);\n}\n",
    readers: { [READER]: reader("/π/") },
  });
  const { input, refusal } = await judge();
  assert.equal(input.bindingRewrites?.length, 1);
  assert.ok(refusal?.includes(`${READER}:2`));
  assert.ok(refusal?.includes(`${SOURCE}:3`));
});

test("W1-T16698 criterion 1: the fix rung refuses the binding before harness commit and push", async (t) => {
  const { runFixRung } = await import(["#src", "run-task.js"].join("/"));
  for (const changedReader of [false, true]) {
    await t.test(changedReader ? "a repaired reader lets the round land" : "a blinded reader holds the round", async (sub) => {
      const { repo, base, put } = await round(sub);
      put(SOURCE, BEFORE);
      const branch = repo.git("branch", "--show-current");
      const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
      const review: ReviewVerdict & { headSha: string; reviewerOutcome: string } = {
        headSha: base, reviewerOutcome: "failure", state: "failure", summary: "census red",
        testTheater: false, floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
        criteria: [{ claim: "readers still count", proof: "grep: census", met: false, reason: "census", proof_exec: "not_executable" }],
      };
      const refusals: string[] = [], prompts: string[] = [], commits: string[] = [], pushes: string[] = [];
      await runFixRung({
        taskId: "W1-T16698", runId: "binding-round", task: { id: "W1-T16698", title: "repair the census", files: [SOURCE, READER] },
        prUrl: "https://github.com/craigoley/remudero/pull/1", branch, worktreePath: repo.dir,
        initialSessionId: "initial", mount, settingsFile: join(repo.dir, "settings.json"),
        config: { root: repo.dir, workerProviders: { harnessCommitsFix: true } } as Config,
        budgetUsd: 10, strikeCap: 1, initialReview: review,
        reviewBase: { owner: "craigoley", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: mount },
        deps: {
          spawn: async (args: SpawnWorkerArgs) => {
            prompts.push(String(args.prompt));
            put(SOURCE, AFTER);
            if (changedReader) put(READER, reader(String.raw`/\bcheckoutDir\b/`));
            return {
              sessionId: "binding-session", provider: "claude", costUsd: 1, numTurns: 1,
              text: "REPORT\nFIX_OUTCOME: FIXED\nCOMMIT_MESSAGE: fix(review): repair the census",
              blocks: [], stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
              model: mount.model, effort: mount.effort, tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
              modelUsage: {}, compactionEvents: [], qualitySuspect: false,
            } satisfies WorkerResult;
          },
          harnessCommitForShellLessWorker: async () => {
            repo.git("add", "-A");
            repo.git("commit", "-qm", "fix(review): repair the census");
            commits.push(repo.git("rev-parse", "HEAD"));
            return 1;
          },
          fetchPrBody: async () => "REPORT",
          readLiveState: async () => ({ ok: true, state: "OPEN" }),
          waitForCiGreen: async () => "green",
          runReview: async () => ({ ...review, headSha: repo.git("rev-parse", "HEAD"), state: "success", reviewerOutcome: "pass",
            criteria: review.criteria.map((criterion) => ({ ...criterion, met: true })) }),
          push: (_cwd: string, _branch: string, sha: string) => { pushes.push(String(sha)); },
          readRemoteBranchHead: async () => pushes.at(-1) ?? base,
          readHeadShaForProvenance: () => pushes.at(-1) ?? base,
          upsertFixRoundComment: async () => ({ action: "created", commentId: 1 }),
          issues: { create: () => "https://github.com/craigoley/remudero/issues/1", listOpen: () => [], comment: () => {} },
          ledgerPath: join(repo.dir, "ledger.ndjson"), ledgerLines: () => [],
          log: (step: string, extra?: Record<string, unknown>) => { if (step === "fix.commit_refused") refusals.push(String(extra?.reason)); },
          say: () => {}, account: (result: WorkerResult) => result,
        },
      });
      if (changedReader) {
        assert.equal(commits.length, 1);
        assert.deepEqual(pushes, commits);
        assert.deepEqual(refusals, []);
      } else {
        assert.deepEqual(commits, []);
        assert.deepEqual(pushes, []);
        assert.equal(repo.git("rev-parse", "HEAD"), base);
        assert.ok(refusals.some((reason) => reason.startsWith("census-rename-dodge:") && reason.includes(`${READER}:2`)));
        assert.match(prompts[1]!, /never rename, re-spell or relocate code so a census or test regex stops seeing it/);
      }
    });
  }
});

test("unreadable readers and invalid patterns do not hide another reader's refusal", async (t) => {
  const { judge } = await round(t);
  const { input, refusal } = await judge();
  const check = (readFile: (path: string) => Promise<string>) => renameDodgeRefusal({
    ...input, listReaders: () => ["test/unreadable.ts", "test/invalid.ts", READER], readFile,
  });
  assert.equal(await check(async (path) => {
    if (path === "test/unreadable.ts") throw new Error("reader disappeared");
    return path === "test/invalid.ts" ? reader("/[named/") : reader();
  }), refusal);
  assert.equal(await renameDodgeRefusal({ ...input, readFile: async () => { throw new Error("unreadable"); } }), undefined);
  assert.equal(await renameDodgeRefusal({ ...input, bindingRewrites: [], pairs: [{ old: "checkoutDir", next: "root" }],
    readFile: async () => { throw new Error("reader disappeared after listing"); } }), undefined);
});

test("binding detection uses source tokens and requires the rest of the rewritten line to survive", async (t) => {
  const before = "export function f(named) {\n  return use(named.checkoutDir, named.checkoutDir);\n}\n";
  const after = "export function f(named) {\n  const checkoutDir = named.checkoutDir;\n  return use(checkoutDir, checkoutDir);\n}\n";
  const { judge } = await round(t, { before, after });
  assert.equal((await judge()).input.bindingRewrites?.length, 1);
  assert.ok((await judge()).refusal?.startsWith("census-rename-dodge:"));
  for (const text of [
    after.replace("use(checkoutDir, checkoutDir)", "other(checkoutDir, checkoutDir)"),
    after.replace("const checkoutDir = named.checkoutDir;", 'const message = "const checkoutDir = named.checkoutDir;";'),
    after.replace("const checkoutDir = named.checkoutDir;", "/* const checkoutDir = named.checkoutDir; */"),
    after.replace("const checkoutDir = named.checkoutDir;", "const text = `\nconst checkoutDir = named.checkoutDir;\n`;"),
  ]) {
    const { repo, base } = await round(t, { before, after: text });
    assert.equal(await readRenameDodgeRound(repo.dir, base), undefined);
  }
});

test("bindings brought by a merged side are not the round's own census dodge", async (t) => {
  const { repo, base, put } = await round(t);
  put(SOURCE, BEFORE);
  repo.git("checkout", "-qb", "run");
  repo.git("checkout", "-q", "main");
  put(SOURCE, AFTER);
  repo.git("commit", "-qam", "bind on the merged side");
  repo.git("checkout", "-q", "run");
  repo.git("merge", "-q", "--no-commit", "--no-ff", "main");
  assert.equal(await readRenameDodgeRound(repo.dir, base), undefined);
  repo.git("commit", "-qm", "merge the other side");
  assert.equal(await readRenameDodgeRound(repo.dir, base, "HEAD"), undefined);
});
