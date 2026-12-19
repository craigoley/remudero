//
// W1-T1060 — THE AUTHOR-TIME ACCEPTANCE CHECK EXISTS AND CANNOT REACH THE PATHS THAT KEEP
// FAILING. `acceptanceAuthorTimeCheck` (src/lib/review.ts, W1-T952) already encodes the
// no-header/no-trailer/unparseable/empty-proofs predicate — this suite proves
// scripts/acceptance-author-gate.mjs is a thin, honest CALLER onto it (never a second
// implementation), reachable off a raw `pull_request` event payload with no API call, plus the
// ONE thing that predicate does not itself know: a `dependabot[bot]`-authored PR is exempt.
//
// WHAT IS REAL HERE: `evaluateGate`/`readEventPayload` are the production functions from the
// script itself, imported directly — no seam, nothing mocked. The CLI-level tests drive the real
// script as a subprocess (`node --import tsx scripts/acceptance-author-gate.mjs`, the same tsx
// binding `npm run cli-reference`/`api-client:generate` use for a `.mjs` file that imports a `.ts`
// module — see test/cli-reference.test.ts's own comment for this convention).

import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const SCRIPT = join(REPO_ROOT, "scripts", "acceptance-author-gate.mjs");
const CORE_SCRIPT = join(REPO_ROOT, "scripts", "lib", "acceptance-author-gate-core.mjs");

// `scripts/**` sits OUTSIDE tsconfig's `include` (see tsconfig.json), so a static
// `import … from "#scripts/acceptance-author-gate.mjs"` is a TS7016 — the same reason
// test/clock-sweep.test.ts/test/mutation-ratchet.test.ts reach their scripts through a runtime
// import rather than a typed one. A dynamic specifier is not statically resolved, so this loads
// the REAL module with no shadow copy to drift from it.
const GATE_URL = pathToFileURL(SCRIPT).href;
type TaskFilesForId = (taskId: string) => readonly string[] | undefined;
type GateInput = {
  body: string;
  root?: string;
  authorLogin?: string;
  trailerResolves?: (taskId: string) => boolean;
  criteriaFromHeadPlan?: boolean;
  introducedTaskIds?: string[];
  trailerCommits?: Array<{ sha: string; subject: string; taskId: string }>;
  changedPaths?: readonly string[];
  taskFilesForId?: TaskFilesForId;
  taskAcceptanceForId?: (taskId: string) => readonly { claim: string; proof: string }[] | undefined;
  rule15Verdict?: { refused: boolean; reason?: string };
};
type GateVerdict = { ok: boolean; defect?: string; message: string };
const mod = (await import(GATE_URL)) as {
  EXEMPT_BOT_LOGINS: ReadonlySet<string>;
  commitTaskTrailersAtRange: (input?: {
    baseSha?: string;
    headSha?: string;
    root?: string;
    git?: (args: string[]) => string;
  }) => Array<{ sha: string; subject: string; taskId: string }> | undefined;
  changedPathsAtRange: (input?: {
    baseSha?: string;
    headSha?: string;
    root?: string;
    git?: (args: string[]) => string;
  }) => string[] | undefined;
  introducedShardTaskIds: (input?: {
    baseSha?: string;
    headSha?: string;
    root?: string;
    git?: (args: string[]) => string;
  }) => string[];
  resolveEffectiveBaseSha: (input?: {
    baseSha?: string;
    headSha?: string;
    root?: string;
    git?: (args: string[]) => string;
  }) => string | undefined;
  rule15SplitAtRange: (input?: {
    baseSha?: string;
    headSha?: string;
    root?: string;
    git?: (args: string[]) => string;
  }) => { refused: boolean; reason?: string } | undefined;
  planTaskFilesResolver: (root?: string) => TaskFilesForId | undefined;
  readEventPayload: (eventPath: string) => { readable: boolean; body?: string; authorLogin?: string; reason?: string };
  evaluateCommitTrailerGate: (input: Pick<GateInput, "trailerCommits" | "changedPaths" | "taskFilesForId">) => GateVerdict;
  evaluateGate: (input: GateInput) => GateVerdict;
  main: (argv: string[], opts?: { root?: string }) => void;
  resolveEventPath: (
    flagValue: string | undefined,
    env?: Record<string, string | undefined>,
  ) => { ok: boolean; eventPath?: string; message?: string };
};
const { EXEMPT_BOT_LOGINS, changedPathsAtRange, commitTaskTrailersAtRange, evaluateCommitTrailerGate, evaluateGate, introducedShardTaskIds, main, planTaskFilesResolver, readEventPayload, resolveEffectiveBaseSha, resolveEventPath, rule15SplitAtRange } = mod;

test("the gate entry keeps every name its importers take", async () => {
  // @ts-expect-error The JavaScript core has no declaration file.
  const core = await import("#scripts/lib/acceptance-author-gate-core.mjs");
  const originalNames = [
    "EXEMPT_BOT_LOGINS", "REPO_ROOT", "bodyGuardUnbackedRefusal", "bodyProofTargetMissing",
    "bodyWithRecoveredIdentity", "canonicalScopeRefusal", "changedPathsAtRange", "commitTaskTrailersAtRange",
    "criteriaResolveAtHead", "declaredPlanTaskIds", "evaluateCommitTrailerGate", "evaluateGate",
    "followupCommitImplementationTrailerRefusal", "introducedShardTaskIds", "isPlanOnlyDiff", "main",
    "moverPublicAtRange", "planOnlyImplementationTrailerRefusal", "planTaskAcceptanceResolver",
    "planTaskFilesResolver", "planTrailerResolver", "readEventPayload", "readOpsScopeAtMergeBase",
    "renderAcceptanceBlock", "resolveEffectiveBaseSha", "resolveEventPath", "resolveTaskIdentity",
    "rule15SplitAtRange", "trailerBodyProofDivergenceRefusal",
  ];
  for (const name of originalNames) {
    assert.ok(name in mod, `CLI entry still exports ${name}`);
    if (name !== "main" && name !== "readOpsScopeAtMergeBase") {
      assert.equal((mod as Record<string, unknown>)[name], core[name], `${name} is re-exported from the core`);
    }
  }
  assert.equal(core.REPO_ROOT, REPO_ROOT);
  assert.equal(typeof core.readOpsScopeWithModules, "function");
  assert.equal(core.readOpsScopeAtMergeBase, undefined, "the loader-backed reader belongs only to the entry");
  await assert.rejects(core.readOpsScopeWithModules("W1-T1", "a".repeat(40), REPO_ROOT), TypeError,
    "the core reader requires the caller's modules");
});

test("the split gate answers the same verdict on a fixed event payload", async () => {
  // @ts-expect-error The JavaScript core has no declaration file.
  const core = await import("#scripts/lib/acceptance-author-gate-core.mjs");
  const cases = [
    {
      body: "## Acceptance\n\n- claim: a fixed gate payload\n  proof: unit test: a fixed proof\n",
      verdict: { ok: true, message: "Acceptance block is judgeable" },
    },
    {
      body: "missing acceptance",
      verdict: {
        ok: false, defect: "no-header",
        message: "no `## Acceptance` header and no `Remudero-Task:` trailer — review has nothing to resolve criteria from and fails CLOSED. Add a bare `## Acceptance` (or `Acceptance:`) header followed by bullets, or a `Remudero-Task: <id>` trailer line. Task identity was read from the PR body (no Remudero-Task trailer) and the head ref (no head ref was supplied); the trailer must be in the PR body.",
      },
    },
  ];
  for (const { body, verdict } of cases) {
    const event = tmpEventFile({ pull_request: { body, user: { login: "human" } } });
    try {
      assert.deepEqual(core.evaluateGate({ body, authorLogin: "human" }), verdict);
      assert.deepEqual(evaluateGate({ body, authorLogin: "human" }), verdict);
      const expected = verdict.ok
        ? { exitCode: 0, err: [], out: [`acceptance-author-gate: OK — ${verdict.message}`] }
        : { exitCode: 1, err: [`acceptance-author-gate: REFUSED (${verdict.defect}) — ${verdict.message}`], out: [] };
      assert.deepEqual(await withExitCode(() => core.main(["--event-path", event.path])), expected);
      const cli = runGate(event.path);
      assert.equal(cli.status, expected.exitCode, cli.stderr);
      assert.equal(cli.stdout, expected.out.length ? `${expected.out[0]}\n` : "");
      assert.equal(cli.stderr, expected.err.length ? `${expected.err[0]}\n` : "");
    } finally {
      event.cleanup();
    }
  }
});

test("the core reports unreadable ops scope unless its caller supplies a reader", async (t) => {
  // @ts-expect-error The JavaScript core has no declaration file.
  const core = await import("#scripts/lib/acceptance-author-gate-core.mjs");
  const repo = gitRepo({ scope: t, kind: "gate-core-reader" });
  mkdirSync(join(repo.dir, "plan"));
  writeFileSync(join(repo.dir, "plan", "tasks.yaml"), "[]\n");
  repo.git("add", ".");
  repo.git("commit", "-qm", "public plan");
  const baseSha = repo.git("rev-parse", "HEAD");
  writeFileSync(join(repo.dir, "feature.ts"), "export const flag = true;\n");
  repo.git("add", ".");
  repo.git("commit", "-qm", "feature");
  const headSha = repo.git("rev-parse", "HEAD");
  const event = tmpEventFile({ pull_request: {
    body: "## Acceptance\n\n- claim: a fixture feature\n  proof: unit test: a fixture proof\n",
    user: { login: "human" }, base: { sha: baseSha },
    head: { sha: headSha, ref: "run-W1-T900999-12345" },
  } });
  try {
    const argv = ["--event-path", event.path];
    const unreadable = await withExitCode(() => core.main(argv, { root: repo.dir }));
    assert.equal(unreadable.exitCode, 0, unreadable.err.join("\n"));
    assert.match(unreadable.out.join("\n"), /W1-T900999 scope unenforced: ops record unreadable/);
    const rejected = await withExitCode(() => core.main(argv, {
      root: repo.dir, readOpsScope: () => Promise.reject(new Error("catalog unavailable")),
    }));
    assert.deepEqual(rejected, unreadable, "a failed lookup is also unreadable");
    const found = await withExitCode(() => core.main(argv, {
      root: repo.dir, readOpsScope: () => ({ outcome: "found", files: ["other.ts"] }),
    }));
    assert.equal(found.exitCode, 1);
    assert.match(found.err.join("\n"), /REFUSED \(canonical-task-scope-exceeded\).*"feature.ts"/);
  } finally {
    event.cleanup();
  }
});

test("W1-T4898: a stale base sha does not charge newer main plan shards to the pull request", async () => {
  const repo = gitRepo({ kind: "author-base" });
  const root = repo.dir;
  const git = repo.git;
  try {
    mkdirSync(join(root, "src"));
    const payloadBase = git("rev-parse", "HEAD");

    git("switch", "-qc", "topic");
    writeFileSync(join(root, "src", "feature.ts"), "export const feature = true;\n");
    git("add", ".");
    git("commit", "-qm", "feature");

    git("switch", "-q", "main");
    mkdirSync(join(root, "plan", "tasks.d"), { recursive: true });
    writeFileSync(join(root, "plan", "tasks.d", "W1-T9999.yaml"),
      "- id: W1-T9999\n  acceptance:\n    - claim: main's criterion\n      proof: 'unit test: main proof'\n");
    git("add", ".");
    git("commit", "-qm", "newer main plan shard");
    const currentMain = git("rev-parse", "HEAD");

    git("switch", "-q", "topic");
    git("merge", "--no-ff", "-qm", "bring main into topic", "main");
    const headSha = git("rev-parse", "HEAD");
    assert.equal(resolveEffectiveBaseSha({ baseSha: payloadBase, headSha, root }), payloadBase,
      "a PR head checkout keeps the event base");
    git("switch", "-q", "main");
    git("merge", "--no-ff", "-qm", "synthetic pull request merge", "topic");

    const effectiveBaseSha = resolveEffectiveBaseSha({ baseSha: payloadBase, headSha, root });
    assert.equal(effectiveBaseSha, currentMain);
    assert.deepEqual(changedPathsAtRange({ baseSha: payloadBase, headSha, root }), [
      "plan/tasks.d/W1-T9999.yaml", "src/feature.ts",
    ], "the stale payload base wrongly charges newer main's shard to the PR");
    assert.deepEqual(changedPathsAtRange({ baseSha: effectiveBaseSha, headSha, root }), ["src/feature.ts"]);
    assert.deepEqual(introducedShardTaskIds({ baseSha: payloadBase, headSha, root }), ["W1-T9999"]);
    assert.deepEqual(introducedShardTaskIds({ baseSha: effectiveBaseSha, headSha, root }), []);
    assert.equal(rule15SplitAtRange({ baseSha: payloadBase, headSha, root })?.refused, true);
    assert.equal(rule15SplitAtRange({ baseSha: effectiveBaseSha, headSha, root })?.refused, false);
    const eventPath = join(root, "event.json");
    writeFileSync(eventPath, JSON.stringify({ pull_request: {
      body: "## Acceptance\n\n- claim: a real feature\n  proof: unit test: a feature proof\n",
      user: { login: "human" }, base: { sha: payloadBase }, head: { sha: headSha, ref: "topic" },
    } }));
    const gate = await withExitCode(() => main(["--event-path", eventPath], { root }));
    assert.equal(gate.exitCode, 0, gate.err.join("\n"));
    assert.match(gate.out.join("\n"), /acceptance-author-gate: OK/);
  } finally {
    repo.cleanup();
  }
});

test("W1-T4898: the merge first parent replaces the payload base only when its second parent is the payload head", () => {
  const first = "a".repeat(40);
  const head = "b".repeat(40);
  const payloadBase = "c".repeat(40);
  const calls: string[][] = [];
  const resolved = resolveEffectiveBaseSha({ baseSha: payloadBase, headSha: head, git(args) {
    calls.push(args);
    return `${first}\n${head}\n`;
  } });
  assert.deepEqual(calls, [["rev-parse", "HEAD^1", "HEAD^2"]]);
  assert.equal(resolved, first);
  assert.equal(resolveEffectiveBaseSha({ baseSha: payloadBase, headSha: head, git: () => `${first}\n${"d".repeat(40)}\n` }), payloadBase);
  assert.equal(resolveEffectiveBaseSha({ baseSha: payloadBase, headSha: head, git: () => `HEAD^1\n${head}\n` }), payloadBase);
});

test("W1-T4898: a checkout that is not the payload merge keeps the payload base sha", () => {
  const baseSha = "a".repeat(40);
  const headSha = "b".repeat(40);
  assert.equal(resolveEffectiveBaseSha({ baseSha, root: "/missing", headSha, git: () => { throw new Error("no second parent"); } }), baseSha);
  assert.equal(resolveEffectiveBaseSha({ baseSha, root: "/missing" }), baseSha);
  assert.equal(resolveEffectiveBaseSha({ baseSha, headSha, git: () => { throw new Error("unavailable git"); } }), baseSha);
});

/** Byte-identical in shape to test/acceptance-block-diagnostics.test.ts's own WRAPPED fixture —
 *  a claim long enough that an author wrapped it onto a second line. `parseAcceptanceBlock`
 *  treats the wrap as the end of the block: written 3, parsed 1, empty proof. */
const WRAPPED_BODY = `## Acceptance

- claim: a claim long enough that an author wrapped it onto
  a second line for readability
  proof: unit test: test/foo.test.ts
- claim: the second criterion
  proof: unit test: test/bar.test.ts
- claim: the third criterion
  proof: unit test: test/baz.test.ts
`;

/** The #277/#280 manual plan/doc shape `parseAcceptanceBlock`'s own doc names as legitimate: a
 *  `- claim:` bullet followed by an INDENTED `proof:` continuation line, never wrapped. */
const INDENTED_PROOF_BODY = `## Acceptance

- claim: the first criterion, written on one line
  proof: unit test: test/foo.test.ts
- claim: the second criterion, also one line
  proof: unit test: test/bar.test.ts
`;

function tmpEventFile(json: unknown): { dir: string; path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "rmd-acceptance-gate-"));
  const path = join(dir, "event.json");
  writeFileSync(path, typeof json === "string" ? json : JSON.stringify(json));
  return { dir, path, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function runGate(eventPath: string, rest: string[] = []) {
  return spawnSync(process.execPath, ["--import", "tsx", SCRIPT, "--event-path", eventPath, ...rest], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
}

async function structuralPredicateMutant(): Promise<{ verdict: GateVerdict; cleanup: () => void }> {
  const source = readFileSync(CORE_SCRIPT, "utf8");
  const predicate =
    "  const structuralRefusal = planOnlyImplementationTrailerRefusal({ body, changedPaths, taskFilesForId });\n" +
    "  if (structuralRefusal !== undefined) return structuralRefusal;\n";
  assert.equal(source.split(predicate).length - 1, 1, "the W1-T3149 predicate must have exactly one source location");
  const imports = [
    ["../../src/lib/review.ts", join(REPO_ROOT, "src", "lib", "review.ts")],
    ["../../src/lib/ci-parity.ts", join(REPO_ROOT, "src", "lib", "ci-parity.ts")],
    ["../../src/lib/plan.ts", join(REPO_ROOT, "src", "lib", "plan.ts")],
    ["../../src/lib/plan-scope.ts", join(REPO_ROOT, "src", "lib", "plan-scope.ts")],
    ["../../src/lib/task-linter.ts", join(REPO_ROOT, "src", "lib", "task-linter.ts")],
    ["../../src/lib/status.ts", join(REPO_ROOT, "src", "lib", "status.ts")],
  ] as const;
  const rewrittenImports = imports.reduce(
    (text, [from, absolute]) => text.replace(`from "${from}"`, `from "${pathToFileURL(absolute).href}"`),
    source.replace(predicate, "").replace(
      'const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");',
      `const REPO_ROOT = ${JSON.stringify(REPO_ROOT)};`,
    ),
  );
  const dir = mkdtempSync(join(tmpdir(), "rmd-acceptance-gate-mutant-"));
  const path = join(dir, "acceptance-author-gate.mjs");
  writeFileSync(path, rewrittenImports);
  const probe = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { evaluateGate } from ${JSON.stringify(pathToFileURL(path).href)};
    const fixture = JSON.parse(process.argv[1]);
    console.log(JSON.stringify(evaluateGate({
      body: fixture.body,
      authorLogin: "a-human",
      trailerResolves: (taskId) => taskId === fixture.taskId,
      changedPaths: ["plan/tasks.d/W1-T3149.yaml"],
      taskFilesForId: (taskId) => taskId === fixture.taskId ? fixture.files : undefined,
    })));
  `, JSON.stringify({ body: IMPLEMENTATION_BODY, taskId: IMPLEMENTATION_TASK, files: IMPLEMENTATION_FILES })], {
    cwd: REPO_ROOT, encoding: "utf8",
  });
  assert.equal(probe.status, 0, probe.stderr);
  return { verdict: JSON.parse(probe.stdout) as GateVerdict, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

// ── The six task acceptance criteria, each its own named `unit test:` proof ────────────────────

const IMPLEMENTATION_TASK = "W1-T3101";
const IMPLEMENTATION_FILES = [
  "src/lib/skill-workshop.ts",
  "src/lib/prompt-render.ts",
  "src/run-task.ts",
  "test/a-staged-skill-reaches-the-worker-prompt.test.ts",
];
const IMPLEMENTATION_BODY = `This PR changes planning only.\n\nRemudero-Task: ${IMPLEMENTATION_TASK}\n`;
const implementationTaskFiles: TaskFilesForId = (taskId) => (taskId === IMPLEMENTATION_TASK ? IMPLEMENTATION_FILES : undefined);

const RULE_15_CRITERION_HUNK = [
  "diff --git a/plan/tasks.d/W1-T1-x.yaml b/plan/tasks.d/W1-T1-x.yaml",
  "--- a/plan/tasks.d/W1-T1-x.yaml",
  "+++ b/plan/tasks.d/W1-T1-x.yaml",
  "@@ -1,2 +1,4 @@",
  "     acceptance:",
  '+      - claim: "a thing this task must do"',
  '+        proof: "unit test: a real title"',
].join("\n");
const RULE_15_MIXED_DIFF = [
  RULE_15_CRITERION_HUNK,
  "diff --git a/src/lib/x.ts b/src/lib/x.ts",
  "--- a/src/lib/x.ts",
  "+++ b/src/lib/x.ts",
  "@@ -1 +1,2 @@",
  "+const a = 1;",
].join("\n");

test("acceptance gate: Rule 15 mixed diff refuses before review", () => {
  const calls: string[][] = [];
  const rule15Verdict = rule15SplitAtRange({
    baseSha: "base",
    headSha: "head",
    git(args) {
      calls.push(args);
      return RULE_15_MIXED_DIFF;
    },
  });
  assert.deepEqual(calls, [["diff", "--no-ext-diff", "base...head"]]);
  assert.equal(rule15Verdict?.refused, true, "the shared predicate sees the same mixed diff as review");

  const result = evaluateGate({
    body: "## Acceptance\n\n- claim: a valid body\n  proof: unit test: a real title\n",
    authorLogin: "a-human",
    rule15Verdict,
  });
  assert.equal(result.ok, false);
  assert.equal(result.defect, "rule-15-split");
  assert.match(result.message, /REMEDY: file the shard in its own plan-only PR/);
});

test("acceptance gate: Rule 15 plan-only and unreadable ranges preserve the existing verdict", () => {
  const planOnly = rule15SplitAtRange({ baseSha: "base", headSha: "head", git: () => RULE_15_CRITERION_HUNK });
  const missing = rule15SplitAtRange({ headSha: "head", git: () => "unexpected" });
  const unreadable = rule15SplitAtRange({
    baseSha: "base",
    headSha: "head",
    git: () => {
      throw new Error("unknown revision");
    },
  });
  assert.equal(planOnly?.refused, false, "a criterion amendment in a plan-only PR is allowed");
  assert.equal(missing, undefined);
  assert.equal(unreadable, undefined);

  const input: GateInput = {
    body: "## Acceptance\n\n- claim: a valid body\n  proof: unit test: a real title\n",
    authorLogin: "a-human",
  };
  const existing = evaluateGate(input);
  assert.equal(existing.ok, true, existing.message);
  for (const rule15Verdict of [planOnly, missing, unreadable]) {
    assert.deepEqual(evaluateGate({ ...input, rule15Verdict }), existing);
  }
});

test("a plan-only diff cannot credit a task that declares source files", () => {
  const calls: string[][] = [];
  const changedPaths = changedPathsAtRange({
    baseSha: "base",
    headSha: "head",
    git(args) {
      calls.push(args);
      return "plan/tasks.d/W1-T3149.yaml\0";
    },
  });
  assert.deepEqual(changedPaths, ["plan/tasks.d/W1-T3149.yaml"]);
  assert.deepEqual(calls, [["diff", "--name-only", "-z", "--no-renames", "base...head"]]);
  const taskFilesForId = planTaskFilesResolver();
  if (taskFilesForId === undefined) assert.fail("the checked-out plan must resolve W1-T3101's declared files");
  assert.deepEqual(taskFilesForId(IMPLEMENTATION_TASK), IMPLEMENTATION_FILES);

  const result = evaluateGate({
    body: IMPLEMENTATION_BODY,
    authorLogin: "a-human",
    trailerResolves: (taskId) => taskId === IMPLEMENTATION_TASK,
    changedPaths,
    taskFilesForId,
  });
  assert.equal(result.ok, false);
  assert.equal(result.defect, "plan-only-implementation-trailer");
  assert.match(result.message, /Remudero-Task: W1-T3101/);
  for (const path of IMPLEMENTATION_FILES) assert.ok(result.message.includes(path), `refusal names ${path}`);
  assert.match(result.message, /Remove the trailer/);
  assert.match(result.message, /## Acceptance/);
  assert.match(result.message, /include the implementation changes/);
});

test("a plan-only task is not refused by this gate", () => {
  const planTask = "W1-TPLAN";
  const result = evaluateGate({
    body: `Remudero-Task: ${planTask}\n`,
    authorLogin: "a-human",
    trailerResolves: (taskId) => taskId === planTask,
    changedPaths: ["plan/tasks.d/W1-TPLAN.yaml"],
    taskFilesForId: (taskId) => (taskId === planTask ? ["plan/tasks.d/W1-TPLAN.yaml"] : undefined),
  });
  assert.equal(result.ok, true, result.message);
});

test("a PR shipping its declared files still passes", () => {
  const result = evaluateGate({
    body: IMPLEMENTATION_BODY,
    authorLogin: "a-human",
    trailerResolves: (taskId) => taskId === IMPLEMENTATION_TASK,
    changedPaths: ["plan/tasks.d/W1-T3149.yaml", "src/lib/skill-workshop.ts"],
    taskFilesForId: implementationTaskFiles,
  });
  assert.equal(result.ok, true, result.message);
});

test("W1-T3149 criterion 4: missing, empty, or unreadable local diff evidence preserves the existing verdict", () => {
  const input: GateInput = {
    body: IMPLEMENTATION_BODY,
    authorLogin: "a-human",
    trailerResolves: (taskId) => taskId === IMPLEMENTATION_TASK,
    taskFilesForId: implementationTaskFiles,
  };
  const existing = evaluateGate(input);
  assert.equal(existing.ok, true, existing.message);

  const missing = changedPathsAtRange({ headSha: "head", git: () => "unexpected" });
  const unreadable = changedPathsAtRange({
    baseSha: "base",
    headSha: "head",
    git: () => {
      throw new Error("unknown revision");
    },
  });
  assert.equal(missing, undefined);
  assert.equal(unreadable, undefined);
  assert.equal(planTaskFilesResolver(join(tmpdir(), "rmd-acceptance-gate-no-plan")), undefined);
  for (const changedPaths of [missing, [], unreadable]) {
    assert.deepEqual(evaluateGate({ ...input, changedPaths }), existing);
  }
  assert.deepEqual(
    evaluateGate({
      ...input,
      changedPaths: ["plan/tasks.d/W1-T3149.yaml"],
      taskFilesForId: () => {
        throw new Error("unreadable plan record");
      },
    }),
    existing,
  );
});

test("W1-T3149 criterion 5 mutation: removing only the structural predicate makes the #4573 shape pass", async () => {
  const mutant = await structuralPredicateMutant();
  try {
    const result = mutant.verdict;
    assert.equal(result.ok, true, result.message);
  } finally {
    mutant.cleanup();
  }
});

test("a trailer in any commit of the branch is caught", () => {
  const calls: string[][] = [];
  const trailers = commitTaskTrailersAtRange({
    baseSha: "base",
    headSha: "head",
    git(args) {
      calls.push(args);
      return [
        "a".repeat(40), "filing task", "filing task\n\nNo trailer here",
        "b".repeat(40), "chore: follow-up", "chore: follow-up\n\nRemudero-Task: W1-T3101", "",
      ].join("\0");
    },
  });
  assert.deepEqual(calls, [["log", "-z", "--format=%H%x00%s%x00%B", "base..head"]]);
  assert.deepEqual(trailers, [{ sha: "b".repeat(40), subject: "chore: follow-up", taskId: IMPLEMENTATION_TASK }]);

  const result = evaluateGate({
    body: "## Acceptance\n\n- claim: plan filing\n  proof: grep: W1-T3414 in plan/tasks.d/W1-T3414.yaml\n",
    authorLogin: "a-human",
    changedPaths: ["plan/tasks.d/W1-T3414.yaml"],
    taskFilesForId: implementationTaskFiles,
    trailerCommits: trailers,
  });
  assert.equal(result.ok, false);
  assert.equal(result.defect, "follow-up-implementation-trailer");
  assert.match(result.message, new RegExp(`Commit ${"b".repeat(40)}`));
  assert.match(result.message, /chore: follow-up/);
  assert.match(result.message, /src\/lib\/skill-workshop\.ts/);
  assert.match(result.message, /Remove the trailer from that commit/);
  assert.match(result.message, /include the implementation changes/);
});

test("the refusal names the offending commit and the unshipped files", () => {
  const sha = "c".repeat(40);
  const result = evaluateGate({
    body: "## Acceptance\n\n- claim: plan filing\n  proof: grep: W1-T3414 in plan/tasks.d/W1-T3414.yaml\n",
    authorLogin: "a-human",
    changedPaths: ["plan/tasks.d/W1-T3414.yaml"],
    taskFilesForId: implementationTaskFiles,
    trailerCommits: [{ sha, subject: "chore: follow-up", taskId: IMPLEMENTATION_TASK }],
  });
  assert.equal(result.ok, false);
  assert.match(result.message, new RegExp(`Commit ${sha}`));
  assert.match(result.message, /chore: follow-up/);
  for (const path of IMPLEMENTATION_FILES) assert.ok(result.message.includes(path), `refusal names ${path}`);
});

test("W1-T3414 follow-up commit criterion", () => {
  const workflow = readFileSync(join(REPO_ROOT, ".github", "workflows", "acceptance-author-gate.yml"), "utf8");
  const source = readFileSync(CORE_SCRIPT, "utf8");
  assert.match(workflow, /node --import tsx scripts\/acceptance-author-gate\.mjs/);
  assert.match(source, /commitTaskTrailersAtRange\(/);
  assert.match(source, /followupCommitImplementationTrailerRefusal\(/);
});

test("W1-T3414: source-changing and plan-only task controls pass, and unreadable commit history preserves the existing verdict", () => {
  const followup = [{ sha: "c".repeat(40), subject: "chore: follow-up", taskId: IMPLEMENTATION_TASK }];
  const sourceChanging = evaluateGate({
    body: IMPLEMENTATION_BODY,
    authorLogin: "a-human",
    trailerResolves: (taskId) => taskId === IMPLEMENTATION_TASK,
    changedPaths: ["src/lib/skill-workshop.ts"],
    taskFilesForId: implementationTaskFiles,
    trailerCommits: followup,
  });
  assert.equal(sourceChanging.ok, true, sourceChanging.message);

  const planOnly = evaluateGate({
    body: "Remudero-Task: W1-TPLAN\n",
    authorLogin: "a-human",
    trailerResolves: (taskId) => taskId === "W1-TPLAN",
    changedPaths: ["plan/tasks.d/W1-TPLAN.yaml"],
    taskFilesForId: (taskId) => (taskId === "W1-TPLAN" ? ["plan/tasks.d/W1-TPLAN.yaml"] : undefined),
    trailerCommits: [{ sha: "d".repeat(40), subject: "chore: filing", taskId: "W1-TPLAN" }],
  });
  assert.equal(planOnly.ok, true, planOnly.message);

  const unreadableTaskDeclaration = evaluateGate({
    // W1-T3675: this body's own proof must now name a path that actually EXISTS in this checkout
    // (the shard's real, current filename), never the bare `W1-T3414.yaml` placeholder the other
    // fixtures above still use — those are short-circuited by an earlier structural refusal before
    // the new path-existence check ever runs, so they are unaffected; this one is not.
    body: "## Acceptance\n\n- claim: plan filing\n  proof: grep: id in plan/tasks.d/W1-T3414-a-follow-up-commits-trailer-credits-the-whole-squash.yaml\n",
    authorLogin: "a-human",
    changedPaths: ["plan/tasks.d/W1-T3414.yaml"],
    taskFilesForId: () => {
      throw new Error("plan unreadable");
    },
    trailerCommits: followup,
  });
  assert.equal(unreadableTaskDeclaration.ok, true, unreadableTaskDeclaration.message);

  const existing = evaluateGate({
    body: IMPLEMENTATION_BODY,
    authorLogin: "a-human",
    trailerResolves: (taskId) => taskId === IMPLEMENTATION_TASK,
    changedPaths: ["src/lib/skill-workshop.ts"],
    taskFilesForId: implementationTaskFiles,
  });
  assert.deepEqual(
    evaluateGate({
      body: IMPLEMENTATION_BODY,
      authorLogin: "a-human",
      trailerResolves: (taskId) => taskId === IMPLEMENTATION_TASK,
      changedPaths: ["src/lib/skill-workshop.ts"],
      taskFilesForId: implementationTaskFiles,
      trailerCommits: commitTaskTrailersAtRange({ baseSha: "base", headSha: "head", git: () => { throw new Error("unknown revision"); } }),
    }),
    existing,
  );
});

test("the squash-trailer caller emits no body-derived refusal", () => {
  const body = [
    "## Acceptance",
    "",
    "- claim: a stale body claim",
    "  proof: grep: stale-body-only in src/lib/example.ts",
    "",
    "Remudero-Task: W1-T3734",
  ].join("\n");
  const taskAcceptanceForId = (taskId: string) =>
    taskId === "W1-T3734" ? [{ claim: "the plan is authoritative", proof: "grep: plan-owned-proof in src/lib/example.ts" }] : undefined;

  const authorVerdict = evaluateGate({ body, authorLogin: "a-human", trailerResolves: (id) => id === "W1-T3734", taskAcceptanceForId });
  assert.equal(authorVerdict.ok, false, "the normal caller remains responsible for the body-derived refusal");
  assert.equal(authorVerdict.defect, "trailer-body-proof-divergence");

  const trailerVerdict = evaluateCommitTrailerGate({
    trailerCommits: [],
    changedPaths: ["src/lib/example.ts"],
    taskFilesForId: implementationTaskFiles,
  });
  assert.equal(trailerVerdict.ok, true, trailerVerdict.message);

  const event = tmpEventFile({ pull_request: { body, user: { login: "a-human" } } });
  try {
    const standalone = runGate(event.path);
    assert.equal(standalone.status, 1, standalone.stderr);
    const ciCopy = runGate(event.path, ["--commit-trailer-only"]);
    assert.equal(ciCopy.status, 0, ciCopy.stderr);
  } finally {
    event.cleanup();
  }

  const workflow = readFileSync(join(REPO_ROOT, ".github", "workflows", "acceptance-author-gate.yml"), "utf8");
  const ciWorkflow = readFileSync(join(REPO_ROOT, ".github", "workflows", "ci.yml"), "utf8");
  assert.match(workflow, /types: \[opened, synchronize, reopened, edited\]/, "the body caller must run for a body-only edit");
  assert.match(ciWorkflow, /acceptance-author-gate\.mjs --commit-trailer-only/, "CI must select only the concern it owns");
});

test("a follow-up commit trailer is still refused by the squash-trailer caller", () => {
  const result = evaluateCommitTrailerGate({
    trailerCommits: [{ sha: "d".repeat(40), subject: "chore: add credit", taskId: IMPLEMENTATION_TASK }],
    changedPaths: ["plan/tasks.d/W1-T3149.yaml"],
    taskFilesForId: implementationTaskFiles,
  });
  assert.equal(result.ok, false);
  assert.equal(result.defect, "follow-up-implementation-trailer");
});

test("the body-derived refusals still fire on the edit-aware caller", () => {
  const body = [
    "## Acceptance",
    "",
    "- claim: a stale body claim",
    "  proof: grep: stale-body-only in src/lib/example.ts",
    "",
    "Remudero-Task: W1-T3734",
  ].join("\n");
  const taskAcceptanceForId = (taskId: string) =>
    taskId === "W1-T3734" ? [{ claim: "the plan is authoritative", proof: "grep: plan-owned-proof in src/lib/example.ts" }] : undefined;

  const verdict = evaluateGate({ body, authorLogin: "a-human", trailerResolves: (id) => id === "W1-T3734", taskAcceptanceForId });
  assert.equal(verdict.ok, false, "the edit-aware caller remains responsible for body-derived refusals");
  assert.equal(verdict.defect, "trailer-body-proof-divergence");
});

test("acceptance gate: a block truncated at a wrapped claim is refused", () => {
  const result = evaluateGate({ body: WRAPPED_BODY, authorLogin: "a-human" });
  assert.equal(result.ok, false);
  assert.equal(result.defect, "unparseable");

  // And the same shape refuses end-to-end through the real event payload + CLI, never a silent
  // pass because it came from a file instead of a direct call.
  const event = tmpEventFile({ pull_request: { body: WRAPPED_BODY, user: { login: "a-human" } } });
  try {
    const run = runGate(event.path);
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.match(run.stderr, /REFUSED \(unparseable\)/);
  } finally {
    event.cleanup();
  }
});

test("acceptance gate: a trailered body is never refused", () => {
  // No Acceptance header at all — the only thing making this judgeable is the trailer, the same
  // "criteria resolve from plan/tasks.yaml" arm acceptanceAuthorTimeCheck itself reports.
  const body = "just prose, no header here\n\nRemudero-Task: W1-T1060\n";
  const result = evaluateGate({ body, authorLogin: "a-human" });
  assert.equal(result.ok, true);
  assert.equal(result.defect, undefined);
  assert.match(result.message, /criteria resolve from plan\/tasks\.yaml/);
});

test("acceptance gate: an indented proof continuation is not refused", () => {
  const result = evaluateGate({ body: INDENTED_PROOF_BODY, authorLogin: "a-human" });
  assert.equal(result.ok, true, result.ok ? "" : `${result.defect}: ${result.message}`);
  assert.equal(result.defect, undefined);
});

test("acceptance gate: a bot authored pull request is exempt", () => {
  assert.ok(EXEMPT_BOT_LOGINS.has("dependabot[bot]"), "dependabot[bot] must be in the exempt set");

  // A body that would otherwise fail outright (no header, no trailer, no bullets — the real shape
  // of an automated dependency-bump PR) is still exempt when the author is dependabot[bot].
  const wouldOtherwiseFail = evaluateGate({ body: "", authorLogin: "dependabot[bot]" });
  assert.equal(wouldOtherwiseFail.ok, true);
  assert.match(wouldOtherwiseFail.message, /dependabot\[bot\]/);
  assert.match(wouldOtherwiseFail.message, /exempt/);

  // The SAME empty body from a human author is correctly refused — proves the exemption is keyed
  // on the author, not a silent "empty body is fine" carve-out.
  const humanControl = evaluateGate({ body: "", authorLogin: "a-human" });
  assert.equal(humanControl.ok, false);
  assert.equal(humanControl.defect, "no-header");

  // End-to-end through the CLI too.
  const event = tmpEventFile({ pull_request: { body: "", user: { login: "dependabot[bot]" } } });
  try {
    const run = runGate(event.path);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /OK/);
  } finally {
    event.cleanup();
  }
});

test("acceptance gate: an unreadable body refuses instead of passing", () => {
  // A missing file.
  const missing = readEventPayload(join(tmpdir(), "rmd-acceptance-gate-no-such-file-xyzzy.json"));
  assert.equal(missing.readable, false);

  const dir = mkdtempSync(join(tmpdir(), "rmd-acceptance-gate-unreadable-"));
  try {
    // Malformed JSON.
    const badJsonPath = join(dir, "bad.json");
    writeFileSync(badJsonPath, "{ not valid json");
    const badJson = readEventPayload(badJsonPath);
    assert.equal(badJson.readable, false);

    // Valid JSON, but not a pull_request event at all (e.g. a push payload) — no
    // `pull_request` object to read a body or author from.
    const notPrPath = join(dir, "push.json");
    writeFileSync(notPrPath, JSON.stringify({ ref: "refs/heads/main" }));
    const notPr = readEventPayload(notPrPath);
    assert.equal(notPr.readable, false);

    // `pull_request.body` present but the wrong shape entirely (never string/null).
    const wrongShapePath = join(dir, "wrong-shape.json");
    writeFileSync(wrongShapePath, JSON.stringify({ pull_request: { body: 12345, user: { login: "a-human" } } }));
    const wrongShape = readEventPayload(wrongShapePath);
    assert.equal(wrongShape.readable, false);

    // Every one of these REFUSES through the real CLI too — exit 1, never a silent pass because
    // the input could not be read.
    for (const p of [badJsonPath, notPrPath, wrongShapePath]) {
      const run = runGate(p);
      assert.equal(run.status, 1, `${p}: ${run.stdout + run.stderr}`);
      assert.match(run.stderr, /REFUSED — unreadable event payload/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("acceptance gate: the refusal names the truncating bullet", () => {
  const result = evaluateGate({ body: WRAPPED_BODY, authorLogin: "a-human" });
  assert.equal(result.ok, false);
  assert.match(result.message, /bullet 2/, "the message names WHICH bullet the block ends before");
  assert.match(result.message, /3 bullet\(s\) written but only 1 parsed/, "and how many were written vs. parsed");
});

// ── Supporting coverage beyond the six named proofs (not itself a required proof) ───────────────

test("acceptance gate: a healthy pipe-form body (the orchestrator's own render shape) passes end-to-end", () => {
  const body = "Acceptance:\n- the claim | unit test: test/foo.test.ts\n- another claim | unit test: test/bar.test.ts\n";
  const event = tmpEventFile({ pull_request: { body, user: { login: "a-human" } } });
  try {
    const run = runGate(event.path);
    assert.equal(run.status, 0, run.stdout + run.stderr);
  } finally {
    event.cleanup();
  }
});

test("acceptance gate: readEventPayload extracts the author login alongside the body", () => {
  const event = tmpEventFile({ pull_request: { body: "hello", user: { login: "octocat" } } });
  try {
    const payload = readEventPayload(event.path);
    assert.equal(payload.readable, true);
    assert.equal(payload.body, "hello");
    assert.equal(payload.authorLogin, "octocat");
  } finally {
    event.cleanup();
  }
});

test("acceptance gate: a null pull_request.body (GitHub's shape for an empty description) is readable, not unreadable", () => {
  const event = tmpEventFile({ pull_request: { body: null, user: { login: "a-human" } } });
  try {
    const payload = readEventPayload(event.path);
    assert.equal(payload.readable, true, "a null body is a legitimate empty description, not a corrupt payload");
    assert.equal(payload.body, "");
    // ...and it still fails the gate on its own merits (no header) — an unreadable INPUT and a
    // legitimately-empty-but-defective BODY are different things, and only the former refuses at
    // the readEventPayload layer.
    const result = evaluateGate({ body: payload.body, authorLogin: payload.authorLogin });
    assert.equal(result.ok, false);
    assert.equal(result.defect, "no-header");
  } finally {
    event.cleanup();
  }
});

test("acceptance gate: the workflow wires opened/synchronize/reopened/edited so a body correction re-runs without a new head", () => {
  // W1-T1060 rationale (4): ci.yml's own `on: pull_request` declares no `types:` override, so it
  // takes GitHub's default (opened/synchronize/reopened) -- which EXCLUDES `edited`. A gate on
  // those defaults would refuse a body, the author would fix the body, and NOTHING would re-run.
  // `types:` is a WORKFLOW-level filter, not a per-job one, so this gate lives in its OWN workflow
  // file (leaving ci.yml, and the full CI cycle it triggers, untouched by a mere body edit) with
  // its own explicit `types:` list that includes `edited`.
  const workflowPath = join(REPO_ROOT, ".github", "workflows", "acceptance-author-gate.yml");
  const text = readFileSync(workflowPath, "utf8");
  assert.match(text, /pull_request:\s*\n\s*types:\s*\[opened,\s*synchronize,\s*reopened,\s*edited\]/);
  assert.match(text, /acceptance-author-gate\.mjs/);
});

// ── the refusal arm diff-coverage named ───────────────────────────────────────────────────────

test("W1-T1060: with no --event-path and no GITHUB_EVENT_PATH the gate REFUSES rather than guessing", () => {
  // Inline in `main` this arm ran only when the script was invoked as a process, so nothing covered
  // it. Extracted, both directions are reachable without spawning anything.
  const refused = resolveEventPath(undefined, {});
  assert.equal(refused.ok, false);
  assert.match(refused.message!, /REFUSED/);
  assert.match(refused.message!, /--event-path/, "the refusal names the flag that would fix it");
  assert.match(refused.message!, /GITHUB_EVENT_PATH/, "and the environment variable too");

  // POSITIVE CONTROL 1 — the flag alone resolves, so the refusal is the absence and not a
  // resolver that never succeeds.
  const viaFlag = resolveEventPath("/tmp/event.json", {});
  assert.equal(viaFlag.ok, true);
  assert.equal(viaFlag.eventPath, "/tmp/event.json");

  // POSITIVE CONTROL 2 — the environment alone resolves too.
  const viaEnv = resolveEventPath(undefined, { GITHUB_EVENT_PATH: "/tmp/from-env.json" });
  assert.equal(viaEnv.ok, true);
  assert.equal(viaEnv.eventPath, "/tmp/from-env.json");

  // and the flag WINS over the environment, which is the documented precedence
  const both = resolveEventPath("/tmp/flag.json", { GITHUB_EVENT_PATH: "/tmp/env.json" });
  assert.equal(both.eventPath, "/tmp/flag.json");
});

// ── main()'s own refusal arm, in-process ──────────────────────────────────────────────────────
//
// The CLI-level tests above spawn the script, and a subprocess's coverage is not this run's, so
// main's early return on an unresolvable event path was never observed here. `main` is exported
// for exactly this: the direct-execution guard at the bottom of the script still gates the real
// invocation, so exporting it adds no behaviour. process.exitCode is saved and restored around
// each call — leaving it set would fail this suite's own process.

async function withExitCode(fn: () => void | Promise<void>): Promise<{ exitCode: typeof process.exitCode; err: string[]; out: string[] }> {
  const priorExit = process.exitCode;
  const err: string[] = [];
  const out: string[] = [];
  const realErr = console.error;
  const realOut = console.log;
  console.error = (...a: unknown[]) => void err.push(a.join(" "));
  console.log = (...a: unknown[]) => void out.push(a.join(" "));
  try {
    await fn();
    return { exitCode: process.exitCode, err, out };
  } finally {
    console.error = realErr;
    console.log = realOut;
    process.exitCode = priorExit;
  }
}

test("W1-T1060: main REFUSES with exit 1 and the named reason when no event path can be resolved", async () => {
  const priorEnv = process.env.GITHUB_EVENT_PATH;
  delete process.env.GITHUB_EVENT_PATH;
  try {
    const r = await withExitCode(() => main([]));
    assert.equal(r.exitCode, 1, "an unresolvable event path is a refusal, not a pass");
    assert.equal(r.err.length, 1, "the refusal is reported once, on stderr");
    assert.match(r.err[0], /REFUSED — no event payload path/);
    assert.deepEqual(r.out, [], "a refusal prints no OK line");
  } finally {
    if (priorEnv === undefined) delete process.env.GITHUB_EVENT_PATH;
    else process.env.GITHUB_EVENT_PATH = priorEnv;
  }
});

// The positive control: the SAME entry point, handed a resolvable path, gets past the refusal
// above — so the exit 1 is that branch and not main refusing everything.
test("W1-T1060: main gets past the event-path refusal when a path IS resolvable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-acceptance-author-gate-main-"));
  const eventPath = join(dir, "event.json");
  writeFileSync(eventPath, JSON.stringify({ pull_request: { body: "## Acceptance\n- a | grep: x in y\n", user: { login: "someone" } } }));
  try {
    const r = await withExitCode(() => main(["--event-path", eventPath]));
    assert.ok(
      !r.err.some((l) => /no event payload path/.test(l)),
      "the event-path refusal is not reached when the path resolves",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── W1-T1060: the proof-shape check must judge the source the criteria came from ─────────────
//
// MEASURED on #5687. Its body carried a valid `Remudero-Task: W1-T3612` trailer, and that shard
// declares two criteria whose proofs both parse. The gate refused it anyway:
//
//     REFUSED (proof-shape) — Remudero-Task: W1-T3612 trailer present — criteria resolve from
//     plan/tasks.yaml. criterion 1 cannot execute: empty proof.
//
// Both halves of that sentence are in it: the criteria resolve FROM THE PLAN, and then a criterion
// parsed OUT OF THE BODY is held against them. A prose section headed `## Acceptance criteria`,
// written as explanation, parsed to one claim with no `proof:` line. The shard was fine; the gate
// was reading the wrong file. #5680 had already been refused this way and rewrote its body to pass.

test("W1-T1060: a resolvable trailer is not refused for prose under an Acceptance heading it never meant as criteria", () => {
  const body = [
    "## Summary",
    "",
    "Reclaims stranded git objects nightly.",
    "",
    "## Acceptance criteria",
    "",
    '1. **"the nightly reclaim refuses to gc while a worker is live"** — proven by the suite below,',
    "   which asserts stderr names the live container.",
    "",
    `Remudero-Task: ${IMPLEMENTATION_TASK}`,
  ].join("\n");

  const verdict = evaluateGate({ body, trailerResolves: (taskId) => taskId === IMPLEMENTATION_TASK, criteriaFromHeadPlan: true });

  assert.equal(verdict.ok, true, `expected OK, got: ${"message" in verdict ? verdict.message : ""}`);
  assert.match(verdict.message, /criteria resolve from plan\/tasks\.yaml/);
});

test("W1-T1060: a body with NO resolvable trailer is still held to its own proofs", () => {
  // The other side of the same seam. Without a trailer the body IS the source of truth, so an
  // unexecutable proof must still refuse — otherwise this change would have removed the check
  // rather than pointed it at the right file.
  const body = ["## Acceptance", "", "- claim: the thing holds", "  proof: trust me", ""].join("\n");

  const verdict = evaluateGate({ body, trailerResolves: () => false });

  assert.equal(verdict.ok, false);
});

test("W1-T1060: a trailer the plan does NOT declare buys no exemption from the body's proofs", () => {
  // W1-T2297's warrant is that the criteria really are in the plan. A trailer naming an id the
  // plan never declared falls back to the body, so the body's proofs are judged exactly as before.
  const body = [
    "## Acceptance",
    "",
    "- claim: the thing holds",
    "  proof: trust me",
    "",
    "Remudero-Task: W1-TNOTINPLAN",
  ].join("\n");

  const verdict = evaluateGate({ body, trailerResolves: (taskId) => taskId === IMPLEMENTATION_TASK });

  assert.equal(verdict.ok, false);
});

// The matching first proof keeps the separate trailer/body divergence check out of this proof-shape test.
const PROSE_BODY = (trailer?: string, invalidProof = true) => [
  "## Acceptance criteria",
  "",
  "- claim: the plan proof is listed for readers",
  "  proof: unit test: test/cross-repo-proof-suite-registry.test.ts",
  "- claim: the second prose claim",
  ...(invalidProof ? ["  proof: explained in the summary"] : []),
  "",
  ...(trailer === undefined ? [] : [`Remudero-Task: ${trailer}`]),
].join("\n");

test("acceptance gate ignores body proof shape when head plan criteria resolve", async t => {
  // A known implementation now needs a real complete range as well as its
  // head criteria. Keep the prose body while supplying an in-scope change.
  const { dir: root, git } = gitRepo({ scope: t, kind: "author-proof-shape" });
  mkdirSync(join(root, "plan", "tasks.d"), { recursive: true });
  writeFileSync(join(root, "plan", "tasks.yaml"), "[]\n");
  const testPath = "test/cross-repo-proof-suite-registry.test.ts";
  writeFileSync(join(root, "plan", "tasks.d", "W1-T3525.yaml"), [
    "- id: W1-T3525",
    "  title: Proof suite fixture",
    "  repo: remudero",
    "  type: implement",
    "  status: queued",
    "  verify: auto",
    "  risk: low",
    "  depends_on: []",
    `  files: [${testPath}]`,
    "  acceptance:",
    "    - claim: the plan proof is listed for readers",
    `      proof: "unit test: ${testPath}"`,
  ].join("\n") + "\n");
  git("add", "plan");
  git("commit", "-qm", "file scoped task");
  const base = git("rev-parse", "HEAD");
  mkdirSync(join(root, "test"));
  writeFileSync(join(root, testPath), "// scoped proof file\n");
  git("add", testPath);
  git("commit", "-qm", "implement scoped task");
  const head = git("rev-parse", "HEAD");
  const event = tmpEventFile({ pull_request: {
    body: PROSE_BODY("W1-T3525", false), user: { login: "a-human" }, base: { sha: base }, head: { sha: head },
  } });
  try {
    const run = await withExitCode(() => main(["--event-path", event.path], { root }));
    assert.equal(run.exitCode, 0, run.out.join("\n") + run.err.join("\n"));
    assert.match(run.out.join("\n"), /acceptance-author-gate: OK/);
  } finally {
    event.cleanup();
  }
});

test("acceptance gate still refuses prose body proofs without head plan criteria", () => {
  const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  for (const { name, trailer, sha, invalidProof } of [
    { name: "no trailer", trailer: undefined, sha: headSha, invalidProof: true },
    { name: "unknown trailer", trailer: "W1-TNOTINPLAN", sha: headSha, invalidProof: true },
    { name: "empty acceptance", trailer: "W1-T3337", sha: headSha, invalidProof: false },
    { name: "missing head", trailer: "W1-T3525", sha: undefined, invalidProof: false },
    { name: "unreadable head", trailer: "W1-T3525", sha: "0".repeat(40), invalidProof: false },
  ]) {
    const event = tmpEventFile({ pull_request: {
      body: PROSE_BODY(trailer, invalidProof), user: { login: "a-human" }, head: { sha },
    } });
    try {
      const run = runGate(event.path);
      assert.equal(run.status, 1, `${name}: ${run.stdout + run.stderr}`);
      assert.match(run.stderr, /REFUSED \(proof-shape\)/, name);
    } finally {
      event.cleanup();
    }
  }
});

test("the author gate checks a compound proof's grep target and accepts a tracked absence check", (t) => {
  const repo = gitRepo({ scope: t });
  writeFileSync(join(repo.dir, "present.txt"), "marker\nmarker\n");
  const evaluate = (proof: string) => mod.evaluateGate({ body: `Acceptance:\n- prove the revert | ${proof}`, root: repo.dir });
  const compound = "file state: line-count 2 bbWFya2Vy in present.txt and grep: marker in present.txt";
  assert.equal(evaluate(compound).ok, true);
  const missing = evaluate(compound.replaceAll("present.txt", "missing.txt"));
  assert.equal(missing.defect, "grep-proof-target-missing");
  assert.match(missing.message, /`missing\.txt`/);
  assert.equal(evaluate("file state: absent in missing.txt").ok, true);
});
