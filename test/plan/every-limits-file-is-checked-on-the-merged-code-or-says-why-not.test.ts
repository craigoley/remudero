import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { checkMergedHead, registerMergedTreeTypecheck } from "#src/lib/merged-head-check.js";
import * as safety from "#src/lib/plan-pr-merge-safety.js";
import { parseLogRequest, renderLogAnswer } from "#src/lib/log-request.js";
import { answerLogRequests } from "#src/log-request-child.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const FILE = "scripts/carried-step-ends-baseline.json";
const SUITE = "test/ledger/every-step-the-live-log-keeps-says-when-its-rows-end.test.ts";

test("W1-T20071 criterion 1: the carried-step limits file is judged on the merged tree by the suite that reads it", async (t) => {
  const repo = gitRepo({ kind: "t20071" });
  t.after(() => repo.cleanup());
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  };
  put("package.json", '{"type":"module","imports":{"#src/*":"./src/*"}}\n');
  put("package-lock.json", '{}\n');
  put("test/setup/tmp-hygiene.ts", "export {};\n");
  put(FILE, '{"max":1}\n');
  put("src/mine.ts", "export const value = 1;\n");
  put(SUITE, `import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { readFileSync } from 'node:fs';\nimport { value } from '#src/mine.js';\ntest('reads main and the PR together', () => { assert.equal(JSON.parse(readFileSync('${FILE}', 'utf8')).max, 2); assert.equal(value, 2); });\n`);
  repo.git("add", "."); repo.git("commit", "-qm", "base");
  repo.git("checkout", "-qb", "pr");
  put("src/mine.ts", "export const value = 2;\n");
  repo.git("commit", "-qam", "pr");
  const headSha = repo.git("rev-parse", "HEAD");
  repo.git("update-ref", "refs/pull/1/head", headSha);
  repo.git("checkout", "-q", "main");
  put(FILE, '{"max":2}\n'); repo.git("commit", "-qam", "main");
  repo.git("remote", "add", "origin", repo.dir);
  symlinkSync(join(REPO_ROOT, "node_modules"), join(repo.dir, "node_modules"));
  const binary = join(repo.dir, "sandbox");
  writeFileSync(binary, '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n');
  chmodSync(binary, 0o755);
  registerMergedTreeTypecheck(async () => ({ outcome: "passes" }));
  const answer = await checkMergedHead(repo.dir, { prNumber: 1, baseRef: "main", headSha }, { sandbox: () => ({ mode: "bwrap", binary }), install: async (wt) => { symlinkSync(join(REPO_ROOT, "node_modules"), join(wt, "node_modules")); return true; } });
  assert.equal(answer.verdict, "pass", JSON.stringify(answer));
  assert.deepEqual(answer.limitsSuites, [SUITE]);
  put(FILE, '{"max":3}\n'); repo.git("commit", "-qam", "main tightens again");
  const refused = await checkMergedHead(repo.dir, { prNumber: 1, baseRef: "main", headSha }, { sandbox: () => ({ mode: "bwrap", binary }), install: async (wt) => { symlinkSync(join(REPO_ROOT, "node_modules"), join(wt, "node_modules")); return true; } });
  assert.equal(refused.verdict, "refused", JSON.stringify(refused));
  assert.deepEqual(refused.limitsSuites, [SUITE]);
  assert.equal(safety.onlyOwnFilesRefresh(["src/mine.ts"], { files: [FILE], truncated: false }), true);
});

test("W1-T20071 criterion 2: every limits file has a suite or a written reason, and a new one with neither is named", () => {
  const files = readdirSync(join(REPO_ROOT, "scripts")).filter((f) => f.endsWith("-baseline.json")).map((f) => `scripts/${f}`);
  const refresh = safety.LIMITS_FILES_THAT_REFRESH;
  assert.ok(refresh, "the reason map exists");
  const problems = (names: string[], reasons: ReadonlyMap<string, string>): string[] => {
    const named = new Set(names);
    return [...new Set([
      ...names.filter((f) => Number(safety.MERGED_TREE_SUITES.has(f)) + Number(reasons.has(f)) !== 1),
      ...[...safety.MERGED_TREE_SUITES.keys(), ...reasons.keys()].filter((f) => !named.has(f)),
      ...[...reasons].filter(([, why]) => why.trim().split(/\s+/).filter(Boolean).length < 5).map(([f]) => f),
    ])].sort();
  };
  assert.deepEqual(problems(files, refresh), []);
  assert.deepEqual(problems([...files, "scripts/new-baseline.json"], refresh), ["scripts/new-baseline.json"]);
  const empty = new Map(refresh);
  const first = [...refresh.keys()][0]!;
  empty.set(first, "");
  assert.deepEqual(problems(files, empty), [first]);
});

test("W1-T20071 criterion 3: a log answer names the files that main changed under an updated pull request", async (t) => {
  const ts = new Date().toISOString();
  const dir = writeLedger([{ ts, step: "automerge.direct_merge_updated", main_changed_own_files: [FILE, "src/lib/example.ts", "/home/private/person.ts"] }], { scope: t }).dir;
  const parsed = parseLogRequest(JSON.stringify({ instance: "core", since: ts, steps: ["automerge.direct_merge_updated"], form: "rows", fields: ["main_changed_own_files"] }));
  assert.ok(parsed.ok);
  const answer = (await answerLogRequests(dir, [parsed.request]))[0]!;
  const page = renderLogAnswer("q-1", "{}", answer, ts);
  assert.ok(page.includes(FILE), page);
  assert.ok(page.includes("src/lib/example.ts"), page);
  assert.doesNotMatch(page, /\/home\/|private|person/);
});
