import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { gitRepo } from "#test/helpers/git-repo.js";

type CommitTrailers = { state: "passed" | "refused" | "unreadable"; defect?: string; message: string };
const subject = "#scripts/preflight-author.mjs";
const author = (await import(subject)) as {
  main: (argv: string[], deps: { root: string; select: () => unknown }) => number;
  authorCommitTrailers: (
    input: { root: string; headSha: string; baseSha: string },
    git: (args: string[]) => string,
  ) => CommitTrailers;
};

const TASK = "W1-T1";
const PLAN = `- id: ${TASK}
  repo: remudero
  title: fixture implementation task
  type: implement
  files: [src/leaf.ts, test/leaf.test.ts]
`;
const PLAN_EDIT = { "plan/notes.md": "A plan-only change.\n" };
const TRAILED = `chore(plan): amend the filing\n\nRemudero-Task: ${TASK}`;

// A real, tiny Git fixture. Every main() call is a dry run: no census, dependency, slot or test child.
function fixture(t: TestContext, changes: Record<string, string>, message: string, plan = PLAN) {
  const repo = gitRepo({ kind: "author-commit-trailers", seedCommit: false });
  t.after(() => repo.cleanup());
  const write = (files: Record<string, string>) => {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
      writeFileSync(join(repo.dir, path), content);
    }
    repo.git("add", ".");
  };
  write({
    ".nvmrc": `${process.versions.node}\n`,
    ".gitignore": "coverage\n",
    "plan/tasks.yaml": plan,
    "src/leaf.ts": "export const leaf = 1;\n",
    "test/leaf.test.ts": "// A physical selection target; never executed.\n",
  });
  repo.git("commit", "-m", "test: trailer fixture baseline");
  const baseSha = repo.git("rev-parse", "HEAD");
  repo.addRemote("origin", repo.dir);
  repo.git("checkout", "-b", "run-unfiled-1796708799366");
  write(changes);
  repo.git("commit", "-m", message);
  const headSha = repo.git("rev-parse", "HEAD");
  return { ...repo, baseSha, headSha, write };
}

function dryRun(f: { dir: string }) {
  let selections = 0;
  const status = author.main(["--dry-run"], {
    root: f.dir,
    select: () => {
      selections += 1;
      return { fullRun: false, suites: ["test/leaf.test.ts"], reasons: ["trailer fixture"] };
    },
  });
  const receipt = JSON.parse(readFileSync(join(f.dir, "coverage/preflight-author.json"), "utf8"));
  return { status, selections, receipt, trailers: receipt.commitTrailers as CommitTrailers };
}

test("W1-T14669: a plan-only branch with an implementation trailer is refused at preflight", (t) => {
  const f = fixture(t, PLAN_EDIT, TRAILED);
  // A later clean commit must not hide the earlier one: a squash credits every branch commit's trailer.
  f.write({ "plan/more.md": "A second plan-only change.\n" });
  f.git("commit", "-m", "chore(plan): a follow-up without a trailer");
  const result = dryRun(f);
  assert.equal(result.status, 1);
  assert.equal(result.selections, 0, "refused before selection");
  assert.equal(result.receipt.verdict, "refused");
  assert.equal(result.receipt.pushEligible, false);
  assert.equal(result.trailers.state, "refused");
  assert.equal(result.trailers.defect, "follow-up-implementation-trailer");
  for (const text of [result.receipt.error, result.receipt.pushEligibleReason]) {
    assert.match(text, /follow-up-implementation-trailer/);
    assert.ok(text.includes(f.headSha), `names the trailed commit: ${text}`);
    assert.ok(text.includes(`Remudero-Task: ${TASK}`), `names the task: ${text}`);
  }
  assert.match(result.receipt.affectedTestsNotRunReason, /commit trailers refused/);
});

test("W1-T14669: a branch without the trailer or with the task's files passes preflight", (t) => {
  const cases: [string, Record<string, string>, string][] = [
    ["plan-only without the trailer", PLAN_EDIT, "chore(plan): amend the filing"],
    ["implementation shipping the task's files", { "src/leaf.ts": "export const leaf = 2;\n" }, TRAILED],
  ];
  for (const [name, changes, message] of cases) {
    const result = dryRun(fixture(t, changes, message));
    assert.equal(result.status, 0, name);
    assert.equal(result.selections, 1, name);
    assert.equal(result.receipt.verdict, "not-run", name);
    assert.equal(result.trailers.state, "passed", name);
  }
});

test("W1-T14669: an unreadable task catalog is reported, not passed", (t) => {
  const result = dryRun(fixture(t, PLAN_EDIT, TRAILED, "- id: [unclosed\n"));
  assert.equal(result.status, 1);
  assert.equal(result.selections, 0);
  assert.equal(result.receipt.verdict, "refused");
  assert.equal(result.receipt.pushEligible, false);
  assert.equal(result.trailers.state, "unreadable");
  assert.match(result.receipt.error, /the task catalog .* could not be read/);
  assert.ok(result.receipt.error.includes(TASK), result.receipt.error);
});

test("W1-T14669: an unreadable commit range or path range is reported, not passed", (t) => {
  const f = fixture(t, PLAN_EDIT, TRAILED);
  const input = { root: f.dir, headSha: f.headSha, baseSha: f.baseSha };
  const failures = [["log", /commit messages/], ["diff", /changed paths/]] as const;
  for (const [failing, expected] of failures) {
    const judged = author.authorCommitTrailers(input, (args) => {
      if (args[0] === failing) throw new Error(`fixture git ${failing} failure`);
      return f.git(...args);
    });
    assert.equal(judged.state, "unreadable", failing);
    assert.match(judged.message, expected);
  }
});
