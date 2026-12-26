import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gitRepo } from "#test/helpers/git-repo.js";

type Scope = { outcome: "found"; files: readonly string[] | undefined }
  | { outcome: "absent" | "unreadable" | "ops-unreadable" };
type Verdict = { ok: boolean; defect?: string; message: string };
type Trailers = { state: "passed" | "refused" | "unreadable"; defect?: string; message: string };
type Range = { root: string; headSha: string; baseSha: string };

// @ts-expect-error The gate script is outside the TypeScript project.
const gate = await import("#scripts/acceptance-author-gate.mjs") as {
  evaluateCommitTrailerGate: (input: unknown) => Verdict;
  commitTaskTrailersAtRange: (input: Range) => { sha: string; subject: string; taskId: string }[] | undefined;
  changedPathsAtRange: (input: Range) => string[] | undefined;
  readCommitTrailerOpsScopes: (input: {
    trailerCommits: unknown; taskFilesForId: () => undefined; baseSha: string; headSha: string; root: string;
    readOpsScope: (...args: string[]) => Promise<Scope>;
  }) => Promise<Map<string, Scope>>;
  main: (args: string[], options: { root: string; readOpsScope: () => Promise<Scope> }) => void | Promise<void>;
};
// @ts-expect-error The preflight script is outside the TypeScript project.
const preflight = await import("#scripts/preflight-author.mjs") as {
  authorCommitTrailers: (
    input: Range, git: (args: string[]) => string,
    deps?: { readOpsScopes?: (input: Range) => [string, Scope][] },
  ) => Trailers;
  readTrailerOpsScopesInChild: (
    input: Range, deps?: { spawn?: (...args: unknown[]) => unknown; env?: NodeJS.ProcessEnv },
  ) => [string, Scope][];
};

const taskId = "W1-T900438";
const trailerMessage = `chore: add credit\n\nRemudero-Task: ${taskId}`;
const nonPlan: Scope = { outcome: "found", files: ["plan/tasks.yaml", "src/feature.ts"] };
const unreadable: Scope = { outcome: "unreadable" };

/** A plan-only branch whose one commit trailers an id the public plan does not declare. */
function fixture(t: TestContext) {
  const repo = gitRepo({ scope: t });
  mkdirSync(join(repo.dir, "plan"));
  writeFileSync(join(repo.dir, "plan/tasks.yaml"), "[]\n");
  repo.git("add", ".");
  repo.git("commit", "-qm", "base plan");
  const baseSha = repo.git("rev-parse", "HEAD");
  writeFileSync(join(repo.dir, "plan/filing.yaml"), "[]\n");
  repo.git("add", ".");
  repo.git("commit", "-qm", trailerMessage);
  const headSha = repo.git("rev-parse", "HEAD");
  const event = join(repo.dir, ".git/event.json");
  writeFileSync(event, JSON.stringify({ pull_request: {
    body: "## Acceptance\n\n- claim: filing\n  proof: unit test: fixture filing\n",
    base: { sha: baseSha },
    head: { sha: headSha, ref: "topic" },
  } }));
  return { repo, range: { root: repo.dir, headSha, baseSha }, event };
}

async function ci(t: TestContext, f: ReturnType<typeof fixture>, scope: Scope | "throw" | "production-reader") {
  const messages: string[] = [];
  const log = t.mock.method(console, "log", (message: string) => { messages.push(message); });
  const error = t.mock.method(console, "error", (message: string) => { messages.push(message); });
  const priorExit = process.exitCode;
  try {
    // "production-reader": main's own default reader, on a host with no config and so no plan destination, as on a CI runner.
    const home = process.env.HOME;
    if (scope === "production-reader") process.env.HOME = mkdtempSync(join(tmpdir(), "rmd-trailer-ci-home-"));
    try {
      await gate.main(["--event-path", f.event, "--commit-trailer-only"], scope === "production-reader" ? { root: f.range.root } as never
        : { root: f.range.root, readOpsScope: async () => { if (scope === "throw") throw new Error("ops catalog down"); return scope; } });
    } finally {
      process.env.HOME = home;
    }
    return { code: process.exitCode, text: messages.join("\n") };
  } finally {
    log.mock.restore();
    error.mock.restore();
    process.exitCode = priorExit;
  }
}

function preflightVerdict(f: ReturnType<typeof fixture>, scope: Scope) {
  return preflight.authorCommitTrailers(f.range, (args) => f.repo.git(...args),
    { readOpsScopes: () => [[taskId, scope]] });
}

test("W1-T16438 criterion 1: the commit-trailer-only run refuses an ops-catalog trailer with non-plan files", async (t) => {
  const f = fixture(t);
  const result = await ci(t, f, nonPlan);
  assert.equal(result.code, 1);
  assert.match(result.text, /REFUSED \(follow-up-implementation-trailer\).*src\/feature\.ts/);
  // The refusal's scope is the one the SHARED resolver reads: the same call preflight's child makes.
  const shared = await gate.readCommitTrailerOpsScopes({ trailerCommits: gate.commitTaskTrailersAtRange(f.range),
    taskFilesForId: () => undefined, ...f.range, readOpsScope: async (id, mergeBase, root) => {
      assert.deepEqual([id, mergeBase, root], [taskId, f.range.baseSha, f.range.root]);
      return nonPlan;
    } });
  assert.deepEqual([...shared], [[taskId, nonPlan]]);
});

test("W1-T16438 criterion 2: preflight and the CI trailer check reach the same verdict on an ops-catalog trailer", async (t) => {
  const f = fixture(t);
  for (const scope of [nonPlan, { outcome: "found", files: ["plan/tasks.yaml"] } as Scope, { outcome: "absent" } as Scope, unreadable]) {
    const hosted = await ci(t, f, scope);
    const local = preflightVerdict(f, scope);
    assert.equal(local.state === "passed", hosted.code === 0, JSON.stringify(scope));
    // The same words, once the two callers' own prefixes are removed.
    const words = (text: string) => text.slice(text.indexOf(" — ") + 3);
    assert.equal(words(hosted.text), local.defect === undefined ? local.message : local.message.slice(local.defect.length + 2), JSON.stringify(scope));
  }
  assert.equal(preflightVerdict(f, nonPlan).defect, "follow-up-implementation-trailer");
  // Both callers' PRODUCTION readers, on a host with no plan destination (a CI runner): the same unenforced verdict.
  const hosted = await ci(t, f, "production-reader");
  const home = mkdtempSync(join(tmpdir(), "rmd-trailer-pf-home-"));
  const local = preflight.authorCommitTrailers(f.range, (args) => f.repo.git(...args), { readOpsScopes: (input) =>
    preflight.readTrailerOpsScopesInChild(input, { env: { ...process.env, HOME: home, NODE_V8_COVERAGE: "" } }) });
  assert.equal(hosted.code, 0);
  assert.equal(local.state, "passed");
  assert.match(hosted.text, new RegExp(`${taskId} scope unenforced: ops record unreadable`));
  assert.equal(local.message, hosted.text.slice(hosted.text.indexOf(" — ") + 3));
});

test("W1-T16438 criterion 3: the CI trailer check names an unreadable ops catalog as unenforced", async (t) => {
  const f = fixture(t);
  for (const scope of [unreadable, "throw" as const]) {
    const result = await ci(t, f, scope);
    assert.equal(result.code, 0);
    assert.match(result.text, new RegExp(`${taskId} scope unenforced: ops record unreadable`));
  }
  // preflight, with no reader (a test or an unreachable child), names it too rather than passing silently.
  const local = preflight.authorCommitTrailers(f.range, (args) => f.repo.git(...args));
  assert.equal(local.state, "passed");
  assert.match(local.message, new RegExp(`${taskId} scope unenforced`));
});

test("W1-T16438 criterion 4: authorCommitTrailers returns evaluateCommitTrailerGate's verdict for an ops-catalog trailer", (t) => {
  const f = fixture(t);
  for (const scope of [nonPlan, unreadable]) {
    const direct = gate.evaluateCommitTrailerGate({
      trailerCommits: gate.commitTaskTrailersAtRange(f.range),
      changedPaths: gate.changedPathsAtRange(f.range),
      taskFilesForId: () => undefined,
      opsScopeForId: () => scope,
    });
    const local = preflightVerdict(f, scope);
    assert.equal(local.state, direct.ok ? "passed" : "refused");
    assert.equal(local.defect, direct.defect);
    assert.equal(local.message, direct.ok ? direct.message : `${direct.defect}: ${direct.message}`);
  }
});

test("W1-T16438 criterion 4: the preflight's ops reader is not asked when the public plan declares the task", (t) => {
  const f = fixture(t);
  writeFileSync(join(f.repo.dir, "plan/tasks.yaml"), `- id: ${taskId}\n  repo: remudero\n  title: public\n  type: implement\n  files: [src/feature.ts]\n`);
  const judged = preflight.authorCommitTrailers(f.range, (args) => f.repo.git(...args), {
    readOpsScopes: () => { assert.fail("a public-plan trailer must not read ops"); },
  });
  assert.equal(judged.state, "refused", "the public declaration answers before ops");
  assert.equal(judged.defect, "follow-up-implementation-trailer");
});

test("W1-T16438 criterion 4: the child reader answers entries, and nothing it cannot parse", (t) => {
  const f = fixture(t);
  const answer = (stdout: unknown) => () => ({ stdout, status: 0 });
  assert.deepEqual(preflight.readTrailerOpsScopesInChild(f.range, { spawn: answer(`noise\n${JSON.stringify([[taskId, nonPlan]])}\n`) }),
    [[taskId, nonPlan]]);
  assert.deepEqual(preflight.readTrailerOpsScopesInChild(f.range, { spawn: answer("not json") }), []);
  assert.deepEqual(preflight.readTrailerOpsScopesInChild(f.range, { spawn: answer('{"a":1}') }), []);
  // The real child, on a host with no config and so no plan destination: the shared resolver answers unreadable.
  const home = mkdtempSync(join(tmpdir(), "rmd-trailer-ops-home-"));
  const entries = preflight.readTrailerOpsScopesInChild(f.range, { env: { ...process.env, HOME: home, NODE_V8_COVERAGE: "" } });
  assert.deepEqual(entries, [[taskId, unreadable]]);
});
