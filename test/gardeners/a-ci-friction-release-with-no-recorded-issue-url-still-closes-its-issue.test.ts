import { confirmPrivateRepositories } from "#test/helpers/private-escalation-route.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ciFrictionEscalation,
  closeCiFrictionReleases,
  escalatedCiFrictionOrigins,
  ghCiFrictionEscalationIssues,
  releaseCiFrictionEscalations,
  type CiFrictionEscalationIssues,
  type CiFrictionIssueComment,
} from "#src/lib/ci-friction-gardener.js";
import { renderIssueBody } from "#src/lib/escalate.js";
import type { LedgerRecord } from "#src/lib/retro.js";
import { withGhShim } from "#test/helpers/gh-shim.js";

const repository = "acme/ops";
process.env.RMD_ESCALATION_REPOSITORY = repository;
confirmPrivateRepositories(repository);
const url = `https://github.com/${repository}/issues/7`;
const now = Date.parse("2026-12-21T12:00:00Z");
const since = "2026-12-12T00:00:00Z";
const cause = `check:${"A gate with a long name! ".repeat(5).trim()}`;
const origin = `ci-friction:${cause}`;
const note = ciFrictionEscalation({
  class: "draft", target: origin, origin, rung: 2, reason: "no owner",
  price: { cause: { kind: "check", name: cause.slice("check:".length) }, minutes: 10, rounds: 3, prs: 2 },
  decision: { kind: "escalate", why: "no owner" },
});
const issue = { number: 7, html_url: url, state: "open", body: renderIssueBody(note) };
type Row = { step: string; fields?: Record<string, unknown> };

function records(issueUrl: string | null = null): LedgerRecord[] {
  return [
    { step: "ci-friction.remedy_escalated", origin, issue_url: issueUrl, ts: "2026-12-01T00:00:00Z" },
    { step: "ci-friction.remedy_escalated", origin: `${origin}#r2`, issue_url: issueUrl, ts: "2026-12-02T00:00:00Z" },
    { step: "ci-friction.remedy_below_ladder", cause, ts: since },
  ];
}

async function pass(port: CiFrictionEscalationIssues, ledger = records(), fresh?: () => Promise<void>) {
  const rows: Row[] = [];
  const log = (step: string, fields?: Record<string, unknown>) => { rows.push({ step, fields }); };
  const { due } = releaseCiFrictionEscalations({ records: ledger, priced: [], nowMs: now, log });
  assert.equal(due.length, 1);
  const released = await closeCiFrictionReleases(due, port, log, fresh);
  return { rows, released, due };
}

const append = (ledger: LedgerRecord[], rows: Row[]): LedgerRecord[] => [
  ...ledger, ...rows.map(({ step, fields }) => ({ step, ...fields, ts: new Date(now).toISOString() })),
];
const listPath = `repos/${repository}/issues?labels=needs-human&state=open&per_page=100`;
const commentsPath = `repos/${repository}/issues/7/comments?per_page=100`;

test("W1-T13400 criterion 1: a missing URL is recovered by the filing task marker before comments, closure and release", async () => {
  // Real filing body, including the producer's clipped slug, on a later REST page; a PR and another task precede it.
  const other = { ...issue, number: 8, html_url: url.replace(/7$/, "8"), body: renderIssueBody({ ...note, taskId: `${note.taskId}-other` }) };
  await withGhShim([
    { when: listPath, stdout: JSON.stringify([other, { ...issue, pull_request: {} }]) + "\n" + JSON.stringify([issue]) },
    { when: commentsPath, stdout: "" },
  ], async (shim) => {
    let refreshed = 0;
    const out = await pass(ghCiFrictionEscalationIssues(), records(), async () => {
      assert.equal(shim.calls().length, refreshed, "refresh precedes lookup and comment reads");
      refreshed++;
    });
    assert.equal(refreshed, 2);
    const calls = shim.calls();
    assert.equal(calls.length, 3);
    assert.equal(calls[0], `api ${listPath} --paginate`);
    assert.ok(calls[1]!.startsWith(`api ${commentsPath} --paginate --jq `));
    const closingComment = `Closed by the ci-friction gardener (W1-T13219): ${out.due[0]!.citation} ` +
      "The escalation's price has decayed, so the gardener releases it; if the cause climbs back into the top 8, " +
      "it is drafted or escalated again like a new cause.";
    assert.equal(calls[2], `issue close ${url} --repo ${repository} --comment ${closingComment}`);
    assert.deepEqual(out.released, [cause]);
    assert.deepEqual(out.rows.map(row => row.step), ["ci-friction.remedy_released"]);
    assert.equal(out.rows[0]?.fields?.issue_url, url);
    assert.deepEqual(out.rows[0]?.fields?.origins, [origin, `${origin}#r2`]);
    assert.deepEqual(escalatedCiFrictionOrigins(append(records(), out.rows)), []);
  });
});

test("W1-T13400 criterion 2: a measured absence is recorded, while a failed lookup stays escalated and retries", async () => {
  await withGhShim([{ when: listPath, stdout: "[]" }], async (shim) => {
    const out = await pass(ghCiFrictionEscalationIssues());
    assert.deepEqual(shim.calls(), [`api ${listPath} --paginate`]);
    assert.deepEqual(out.released, [cause]);
    assert.deepEqual(out.rows.map(row => row.step), ["ci-friction.remedy_released"]);
    assert.equal(out.rows[0]?.fields?.issue_url, null);
    assert.equal(out.rows[0]?.fields?.reason, "looked up the escalation task key; no open issue found");
  });
  await withGhShim([{ when: listPath, stderr: "HTTP 502", exit: 1 }], async (shim) => {
    const port = ghCiFrictionEscalationIssues();
    const first = await pass(port);
    assert.deepEqual(first.released, []);
    assert.deepEqual(first.rows.map(row => row.step), ["ci-friction.remedy_release_kept"]);
    assert.match(String(first.rows[0]?.fields?.reason), /looking up the escalation issue failed: .*HTTP 502/s);
    const ledger = append(records(), first.rows);
    assert.deepEqual(escalatedCiFrictionOrigins(ledger), [origin, `${origin}#r2`]);
    shim.addRoute({ when: listPath, stdout: JSON.stringify([issue]) });
    const retry = await pass(port, ledger);
    assert.deepEqual(retry.released, [cause]);
    assert.equal(retry.rows[0]?.fields?.issue_url, url);
    assert.equal(shim.calls().filter(call => call === `api ${listPath} --paginate`).length, 2);
    assert.ok(shim.calls().at(-1)!.startsWith(`issue close ${url} `));
  });
});

const person: CiFrictionIssueComment = {
  authorLogin: "operator", authorType: "User", authorAssociation: "OWNER",
  createdAt: "2026-12-20T00:00:00Z", body: "Please keep this open.\nDetails follow.",
};
const fleet: CiFrictionIssueComment = {
  ...person, authorLogin: "fleet[bot]", authorType: "Bot", authorAssociation: "NONE",
  createdAt: "2026-12-19T00:00:00Z", body: "Another escalation observed the same condition (task x)",
};

test("W1-T13400 criterion 3: recovered and recorded URLs share the existing comment, acknowledgement and close path", async () => {
  async function thread(recorded: boolean, initial: CiFrictionIssueComment[], fail?: "read" | "close" | "comment") {
    const comments = [...initial];
    const calls: string[][] = [];
    const port = ghCiFrictionEscalationIssues(async (args) => {
      calls.push(args);
      if (args[1] === listPath) return JSON.stringify([issue]);
      if (args[0] === "api") {
        if (fail === "read") throw new Error("HTTP 502");
        return comments.map(c => JSON.stringify(c)).join("\n");
      }
      if (args[1] === fail) throw new Error("HTTP 403");
      if (args[1] === "comment") comments.push({ ...person, body: args.at(-1)! });
      return "";
    });
    const ledger = records(recorded ? url : null);
    const first = await pass(port, ledger);
    const second = first.released.length === 0 ? await pass(port, append(ledger, first.rows)) : undefined;
    const lookups = calls.filter(args => args[1] === listPath);
    assert.equal(lookups.length, recorded ? 0 : second ? 2 : 1, "recorded URLs never look up an issue");
    return {
      first: { rows: first.rows, released: first.released },
      second: second && { rows: second.rows, released: second.released },
      calls: calls.filter(args => args[1] !== listPath),
    };
  }
  for (const [comments, fail] of [
    [[], undefined], [[person, { ...fleet, createdAt: "2026-12-21T00:00:00Z" }], undefined],
    [[fleet, person], undefined], [[], "read"], [[], "close"], [[person], "comment"],
  ] as const) {
    const recorded = await thread(true, [...comments], fail);
    const recovered = await thread(false, [...comments], fail);
    assert.deepEqual(recovered, recorded, "the missing URL enters exactly the recorded URL path");
    if (fail) {
      assert.deepEqual(recorded.first.released, []);
      assert.equal(recorded.first.rows[0]?.step, "ci-friction.remedy_release_kept");
      assert.match(String(recorded.first.rows[0]?.fields?.reason), /HTTP (502|403)/);
    } else if (comments[0] === fleet) {
      assert.deepEqual(recorded.first.released, []);
      assert.equal(recorded.first.rows[0]?.step, "ci-friction.remedy_release_acknowledged");
      assert.equal(recorded.first.rows[0]?.fields?.issue_url, url);
      assert.deepEqual(recorded.second?.released, [cause]);
      assert.match(recorded.calls.find(args => args[1] === "comment")!.at(-1)!, /^Acknowledged by the ci-friction gardener\.\n\n> Please keep this open\./);
    } else {
      assert.deepEqual(recorded.first.released, [cause]);
      assert.equal(recorded.first.rows[0]?.fields?.issue_url, url);
      assert.equal(recorded.first.rows[0]?.fields?.reason, undefined);
    }
  }
});

test("legacy injected gateways without lookup retain their URL-less release without claiming a lookup ran", async () => {
  const legacy: CiFrictionEscalationIssues = {
    listComments: () => assert.fail("no recorded URL to read"),
    close: () => assert.fail("no recorded URL to close"),
  };
  const out = await pass(legacy, records(), async () => assert.fail("no issue read needs a token"));
  assert.deepEqual(out.released, [cause]);
  assert.deepEqual(out.rows, [{ step: "ci-friction.remedy_released", fields: {
    cause, origins: [origin, `${origin}#r2`], rank: null, minutes: 0, below_since: since,
    issue_url: null, citation: out.due[0]!.citation,
    reason: "no escalation row recorded an issue URL; nothing to close",
  } }]);
  assert.deepEqual(escalatedCiFrictionOrigins(append(records(), out.rows)), []);
});

test("an unavailable route or malformed issue read keeps the escalation held", async () => {
  const port = ghCiFrictionEscalationIssues(async () => "{}");
  const malformed = await pass(port);
  assert.deepEqual(malformed.released, []);
  assert.match(String(malformed.rows[0]?.fields?.reason), /expected a JSON array/);
  const invalidUrl = await pass(ghCiFrictionEscalationIssues(async () => JSON.stringify([{ ...issue, html_url: "bad" }])));
  assert.deepEqual(invalidUrl.released, []);
  assert.match(String(invalidUrl.rows[0]?.fields?.reason), /not a GitHub issue URL/);
  process.env.RMD_ESCALATION_REPOSITORY = "invalid route";
  try {
    const unrouted = await pass(ghCiFrictionEscalationIssues(async () => assert.fail("no readable route")));
    assert.deepEqual(unrouted.released, []);
    assert.match(String(unrouted.rows[0]?.fields?.reason), /repository is unavailable/);
  } finally {
    process.env.RMD_ESCALATION_REPOSITORY = repository;
  }
});
