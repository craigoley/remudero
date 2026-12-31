import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  escalate, escalateAsync, escalationIssueTitle, matchDuplicateEscalation, renderIssueBody,
  type Escalation, type IssueGateway, type OpenIssue,
} from "#src/lib/escalate.js";

function escalation(over: Partial<Escalation> = {}): Escalation {
  return {
    class: "BLOCKED", taskId: "W1-T13424", cause: "review",
    summary: "review needs a human", detail: "",
    options: [{ label: "repair", detail: "repair the review toolchain" }],
    recommendation: "repair", ...over,
  };
}

function issue(e: Escalation, number: number): OpenIssue {
  return {
    number, url: `https://github.com/o/ops/issues/${number}`,
    title: escalationIssueTitle(e), body: renderIssueBody(e),
  };
}

function fixture(t: TestContext, open: OpenIssue[] = []) {
  const dir = mkdtempSync(join(tmpdir(), "rmd-quoted-pr-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const comments: Array<{ url: string; body: string }> = [];
  const created: OpenIssue[] = [];
  const issues: IssueGateway = {
    listOpen: () => [...open, ...created],
    create(title, body) {
      const number = 100 + created.length;
      const row = { number, url: `https://github.com/o/ops/issues/${number}`, title, body };
      created.push(row);
      return row.url;
    },
    comment(url, body) { comments.push({ url, body }); },
  };
  return { created, comments, deps: { issues, ledgerPath: join(dir, "ledger.ndjson"), runId: "quoted-pr" } };
}

test("W1-T13424 criterion 1: the summary's PR wins over a quoted error URL on both sides of dedup", t => {
  const own = escalation({ summary: "PR #12345 review failed" });
  const wrong = issue(escalation({ summary: "PR #67890 review failed" }), 2);
  const right = issue({ ...own, detail: "Error output:\n```text\nhttps://github.com/o/r/pull/67890\n```" }, 1);
  const incoming = { ...own, detail: "> see https://github.com/o/r/pull/67890" };
  assert.equal(matchDuplicateEscalation(incoming, [wrong]), undefined);
  assert.equal(matchDuplicateEscalation(incoming, [wrong, right]), right);
  assert.equal(matchDuplicateEscalation(own, [right]), right, "candidate title wins over its body URL");
  const f = fixture(t, [wrong, right]);
  assert.equal(escalate(incoming, f.deps), right.url);
  assert.equal(f.created.length, 0);
  assert.match(f.comments[0]!.body, /same condition \(task W1-T13424, PR #12345\)/);

  const urlSummary = escalation({ summary: "review https://github.com/o/r/pull/12345", detail: "> PR #67890" });
  assert.equal(matchDuplicateEscalation(urlSummary, [wrong, right]), right);
  const unquoted = { ...own, detail: "Related PR: https://github.com/o/r/pull/67890" };
  assert.equal(matchDuplicateEscalation(unquoted, [wrong, right]), right, "summary precedes even unquoted detail");
});

test("W1-T13424 criterion 1: a clipped candidate title reads its full summary before its error detail", () => {
  const full = escalation({ summary: `${"review needs repair ".repeat(20)}PR #12345`, detail: "> https://github.com/o/r/pull/67890" });
  const candidate = issue(full, 1);
  assert.equal(matchDuplicateEscalation(escalation({ summary: "PR #12345 needs repair" }), [candidate]), candidate);
  assert.equal(matchDuplicateEscalation(escalation({ summary: "PR #67890 needs repair" }), [candidate]), undefined);
});

test("W1-T13424 criterion 1: a broken task takes the summary or unquoted detail before quoted evidence", t => {
  for (const text of [
    { summary: "PR #12345 needs repair", detail: "> https://github.com/o/r/pull/67890" },
    { summary: "review needs repair", detail: "> https://github.com/o/r/pull/67890\nReview PR #12345" },
  ]) {
    const f = fixture(t);
    escalate(escalation({ ...text, taskId: "undefined" }), f.deps);
    assert.match(f.created[0]!.body!, /^\*\*Task:\*\* PR-12345$/m);
  }
});

const quoted = [
  (pr: string) => `Error output:\n\`\`\`text\n${pr}\n\`\`\``,
  (pr: string) => `Error output:\n~~~text\n${pr}\n~~~`,
  (pr: string) => `Error output:\n> ${pr}`,
  (pr: string) => `Error output:\n  > > ${pr}`,
  (pr: string) => `Error output:\n\`\`\`\`text\n\`\`\`\n${pr}\n\`\`\`\``,
  (pr: string) => `Error output:\r\n\`\`\`text\r\n${pr}\r\n\`\`\``,
  (pr: string) => `Error output:\n\`\`\`text\n${pr}`,
];

test("W1-T13424 criterion 2: different PRs in quoted reports dedup by task, class and cause", t => {
  for (const quote of quoted) {
    const first = escalation({ detail: quote("see PR #12345") });
    const next = escalation({ detail: quote("see https://github.com/o/r/pull/67890") });
    const existing = issue(first, 1);
    assert.equal(matchDuplicateEscalation(next, [existing]), existing, next.detail);
    assert.equal(matchDuplicateEscalation(escalation({ summary: "review PR #12345" }), [existing]), undefined,
      "a candidate's quoted evidence supplies no PR referent");
    const f = fixture(t, [existing]);
    assert.equal(escalate(next, f.deps), existing.url);
    assert.equal(f.created.length, 0);
    assert.match(f.comments[0]!.body, /same condition \(task W1-T13424, class BLOCKED, cause review\)/);
    assert.equal(matchDuplicateEscalation({ ...next, class: "MANUAL" }, [existing]), undefined);
    assert.equal(matchDuplicateEscalation({ ...next, cause: "conflict" }, [existing]), undefined);
  }
});

test("W1-T13424 criterion 3: summary-only and unquoted-detail references retain their duplicate and task fallback", t => {
  for (const ref of ["PR #12345", "PR 12345", "https://github.com/o/r/pull/12345"]) {
    for (const text of [{ summary: `review ${ref}`, detail: "" }, { summary: "review failed", detail: `Review of ${ref} failed` }]) {
      const e = escalation(text);
      const existing = issue(e, 1);
      assert.equal(matchDuplicateEscalation(e, [existing]), existing);
      const f = fixture(t, [existing]);
      assert.equal(escalate(e, f.deps), existing.url);
      const fallback = fixture(t);
      escalate({ ...e, taskId: "undefined" }, fallback.deps);
      assert.match(fallback.created[0]!.body!, /^\*\*Task:\*\* PR-12345$/m);
    }
  }
});

test("W1-T13424 criterion 3: unquoted detail remains readable after fenced and blockquoted errors", () => {
  const existing = issue(escalation({ summary: "PR #12345" }), 1);
  for (const detail of [
    "> PR #67890\nReview PR #12345",
    "```text\nPR #67890\n```\nReview PR #12345",
    "~~~text\nPR #67890\n~~~\nReview PR #12345",
    "> ```text\n> PR #67890\nReview PR #12345",
    "```text\n~~~\nPR #67890\n```\nReview PR #12345",
  ]) {
    assert.equal(matchDuplicateEscalation(escalation({ detail }), [existing]), existing, detail);
  }
});

test("W1-T13424 criterion 3: a broken task still opens from a quoted-only PR without adding a PR dedup dimension", async t => {
  for (const taskId of ["undefined", "null", ""]) {
    for (const send of [escalate, escalateAsync]) {
      const f = fixture(t);
      const e = escalation({ taskId, detail: "> see PR #12345" });
      const url = await send(e, f.deps);
      assert.equal(url, f.created[0]!.url);
      assert.match(f.created[0]!.title!, /^\[BLOCKED\] PR-12345:/);
      assert.match(f.created[0]!.body!, /^\*\*Task:\*\* PR-12345$/m);
      assert.equal(await send({ ...e, taskId: "PR-12345", detail: "> see PR #67890" }, f.deps), url);
      assert.equal(f.created.length, 1);
      assert.match(f.comments[0]!.body, /same condition \(task PR-12345, class BLOCKED, cause review\)/);
      assert.throws(() => escalate({ ...e, detail: "no pull request anywhere" }, f.deps), /no resolvable referent/);
    }
  }
});
