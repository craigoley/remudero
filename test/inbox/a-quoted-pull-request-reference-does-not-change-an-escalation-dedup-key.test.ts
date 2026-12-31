import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  escalate, escalateAsync, escalationIssueTitle, escalationTaskId, matchDuplicateEscalation,
  renderIssueBody, renderLegacyIssueBody, type Escalation, type IssueGateway, type OpenIssue,
} from "#src/lib/escalate.js";

const prA = "https://github.com/fixture/repo/pull/12345";
const prB = "https://github.com/fixture/repo/pull/54321";

function escalation(overrides: Partial<Escalation> = {}): Escalation {
  return {
    class: "BLOCKED", taskId: "W1-T13424", summary: "The retry failed", detail: "", cause: "ci",
    options: [{ label: "retry", detail: "Retry the checks" }], recommendation: "retry", ...overrides,
  };
}

function issue(e: Escalation, number: number, legacy = false): OpenIssue {
  return { number, url: `https://github.com/fixture/repo/issues/${number}`,
    title: escalationIssueTitle(e), body: legacy ? renderLegacyIssueBody(e) : renderIssueBody(e) };
}

function transport(t: TestContext, open: OpenIssue[] = []) {
  const directory = mkdtempSync(join(tmpdir(), "rmd-quoted-pr-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const comments: string[] = [];
  const issues: IssueGateway = {
    listOpen: () => [...open],
    create(title, body) {
      const number = open.length + 1;
      const created = { number, url: `https://github.com/fixture/repo/issues/${number}`, title, body };
      open.push(created);
      return created.url;
    },
    comment: (_url, body) => { comments.push(body); },
  };
  return { issues, open, comments, ledgerPath: join(directory, "ledger.ndjson"),
    threadStorePath: join(directory, "threads.ndjson"), runId: "quoted-pr-test" };
}

for (const summary of ["PR #12345 needs a decision", "PR 12345 needs a decision", `${prA} needs a decision`]) {
  test(`W1-T13424 criterion 1: the summary owns the referent: ${summary}`, (t) => {
    const e = escalation({ summary, detail: `The check reported:\n\n\`\`\`text\nSee ${prB}\n\`\`\`` });
    for (const legacy of [false, true]) {
      const wanted = issue(e, 10, legacy);
      const other = issue(escalation({ summary: "PR #54321 needs a decision", detail: `> ${prA}` }), 20, legacy);
      assert.equal(matchDuplicateEscalation(e, [other, wanted]), wanted);
      assert.equal(matchDuplicateEscalation(e, [other]), undefined);
      assert.equal(matchDuplicateEscalation(escalation({ summary: `PR #12345 needs a decision`, detail: "" }), [wanted]), wanted,
        "candidate titles precede URLs quoted in their bodies");
    }
    const deps = transport(t, [issue(e, 10)]);
    assert.equal(escalate(e, deps), deps.open[0]!.url);
    assert.match(deps.comments[0]!, /same condition \(task W1-T13424, PR #12345\)/);
    assert.equal(deps.open.length, 1);
    const fallback = { ...e, taskId: "undefined" };
    const fallbackDeps = transport(t, [issue({ ...fallback, taskId: "PR-12345" }, 30)]);
    assert.equal(escalate(fallback, fallbackDeps), fallbackDeps.open[0]!.url);
    assert.equal(fallbackDeps.open.length, 1, "task fallback and dedup read the same summary PR");
  });
}

test("W1-T13424 criterion 1: a clipped candidate uses its full summary before quoted body URLs", () => {
  const e = escalation({ summary: `${"A long diagnostic summary ".repeat(15)}PR #12345`, detail: `> ${prB}` });
  for (const legacy of [false, true]) {
    const wanted = issue(e, 10, legacy);
    assert.ok(wanted.title!.endsWith("…"));
    assert.equal(matchDuplicateEscalation(escalation({ summary: "PR #12345" }), [wanted]), wanted);
    assert.equal(matchDuplicateEscalation(escalation({ summary: "PR #54321" }), [wanted]), undefined);
  }
});

test("W1-T13424 criterion 1: the summary also precedes an unquoted URL in the detail", () => {
  const e = escalation({ summary: "PR #12345 needs a decision", detail: `The related failure mentions ${prB}.` });
  const wanted = issue(e, 10);
  assert.equal(matchDuplicateEscalation(e, [wanted]), wanted);
  assert.equal(matchDuplicateEscalation(escalation({ summary: "PR #12345" }), [wanted]), wanted);
  assert.equal(matchDuplicateEscalation(escalation({ summary: "PR #54321" }), [wanted]), undefined);
});

const quotations: Array<[string, (text: string) => string]> = [
  ["fenced block", text => `\`\`\`text\n${text}\n\`\`\``],
  ["tilde fence", text => `~~~~log\n${text}\n~~~~`],
  ["long fence with shorter embedded fence", text => `\`\`\`\`text\n\`\`\`\n${text}\n\`\`\`\``],
  ["unclosed fence", text => `\`\`\`text\n${text}`],
  ["quoted line", text => `  > ${text}\n> PR #54321`],
  ["inline code", text => `The error was \`${text}\`.`],
  ["double backtick code", text => `The error was \`\`${text} with a \` character\`\`.`],
  ["external feedback envelope", text => `<untrusted_external_data source="feedback-entry" boundary="quote-test">\n${text}\n</untrusted_external_data boundary="quote-test">`],
];

for (const [name, quote] of quotations) {
  test(`W1-T13424 criterion 2: changing a PR inside ${name} reuses the task/class/cause issue`, (t) => {
    const deps = transport(t);
    const first = escalation({ detail: `The check reported:\n${quote(prA)}` });
    const second = escalation({ summary: "The next retry failed", detail: `The check reported:\n${quote(prB)}` });
    const url = escalate(first, deps);
    assert.equal(escalate(second, deps), url);
    assert.equal(deps.open.length, 1);
    assert.match(deps.comments[0]!, /same condition \(task W1-T13424, class BLOCKED, cause ci\)/);
    const messages = readFileSync(deps.threadStorePath, "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(messages.map(message => message.threadId), [
      "thread:W1-T13424::BLOCKED::ci::-", "thread:W1-T13424::BLOCKED::ci::-",
    ]);
    assert.throws(() => escalate({ ...first, taskId: "undefined" }, deps), /no resolvable referent/);
  });
}

test("W1-T13424 criterion 2: concurrent firings with different quoted PRs share the in-flight key", async (t) => {
  const store = transport(t);
  let judged = 0;
  const deps = { ...store, triage: { judge: async () => {
    judged += 1;
    await Promise.resolve();
    return { decision: "deliver" as const, reason: "The operator must decide" };
  } } };
  const urls = await Promise.all([
    escalateAsync(escalation({ detail: `> ${prA}` }), deps),
    escalateAsync(escalation({ detail: `> ${prB}` }), deps),
  ]);
  assert.equal(urls[0], urls[1]);
  assert.equal(store.open.length, 1);
  assert.equal(judged, 1, "the second firing waits on the existing key before judging");
});

for (const reference of [prA, "PR #12345", "PR 12345"]) {
  for (const location of ["summary", "detail"] as const) {
    test(`W1-T13424 criterion 3: an unquoted ${reference} in the ${location} preserves dedup and task fallback`, (t) => {
      const e = escalation({ [location]: `${reference} needs a decision` });
      const other = issue(escalation({ summary: "PR #54321 needs a decision" }), 20);
      for (const legacy of [false, true]) {
        const wanted = issue(e, 10, legacy);
        assert.equal(matchDuplicateEscalation(e, [other, wanted]), wanted);
        assert.equal(matchDuplicateEscalation(e, [other]), undefined);
      }
      const deps = transport(t);
      const fallback = { ...e, taskId: "undefined" };
      const url = escalate(fallback, deps);
      assert.equal(escalationTaskId(deps.open[0]!.body), "PR-12345");
      assert.equal(escalate(fallback, deps), url);
      assert.equal(deps.open.length, 1);
      assert.match(deps.comments[0]!, /same condition \(task PR-12345, PR #12345\)/);
    });
  }
}

test("W1-T13424 criterion 3: unquoted detail after a quote retains its PR referent on both sides", () => {
  for (const [, quote] of quotations.filter(([name]) => name !== "unclosed fence")) {
    const e = escalation({ detail: `${quote(prB)}\nThe escalation concerns PR #12345.` });
    const wanted = issue(e, 10);
    assert.equal(matchDuplicateEscalation(e, [wanted]), wanted);
    assert.equal(matchDuplicateEscalation(escalation({ summary: "PR #12345" }), [wanted]), wanted);
    assert.equal(matchDuplicateEscalation(escalation({ summary: "PR #54321" }), [wanted]), undefined);
  }
});
