import { confirmPrivateRepositories } from "#test/helpers/private-escalation-route.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CI_FRICTION_FLEET_COMMENT_RE,
  closeCiFrictionReleases,
  ghCiFrictionEscalationIssues,
  type CiFrictionDueRelease,
} from "#src/lib/ci-friction-gardener.js";
import { withGhShim } from "#test/helpers/gh-shim.js";

const repository = "acme/remudero";
const issueUrl = `https://github.com/${repository}/issues/7`;
process.env.RMD_ESCALATION_REPOSITORY = repository;
confirmPrivateRepositories(repository);
const due: CiFrictionDueRelease = {
  cause: "check:stale",
  origins: ["ci-friction:check:stale"],
  issueUrl,
  rank: 9,
  minutes: 4,
  since: "2026-12-12T00:00:00Z",
  citation: "The cause has ranked outside the top 8 for seven days.",
};
const ownerComment = {
  authorLogin: "operator",
  authorType: "User",
  authorAssociation: "OWNER",
  createdAt: "2026-12-21T00:00:00Z",
  body: "I am still looking at the gate.\r\nDetails for the next shift.",
};

function thread() {
  const comments = [{ ...ownerComment, body: "An earlier concern." }, ownerComment];
  const posted: string[] = [];
  const closed: string[] = [];
  const rows: Array<{ step: string; fields?: Record<string, unknown> }> = [];
  const issues = ghCiFrictionEscalationIssues(async (args) => {
    if (args[0] === "api") return comments.map((comment) => JSON.stringify(comment)).join("\n");
    const [command, action, url, repoFlag, repo, bodyFlag, body] = args;
    assert.deepEqual([command, url, repoFlag, repo], ["issue", issueUrl, "--repo", repository]);
    assert.ok(body);
    if (action === "comment") {
      assert.equal(bodyFlag, "--body");
      posted.push(body);
      // A fleet write can carry the same identity and second-resolution timestamp as an operator.
      comments.push({ ...ownerComment, body });
    } else {
      assert.equal(action, "close");
      assert.equal(bodyFlag, "--comment");
      closed.push(body);
    }
    return "";
  });
  return {
    comments, posted, closed, rows,
    pass: () => closeCiFrictionReleases([due], issues, (step, fields) => { rows.push({ step, fields }); }),
  };
}

test("W1-T17656 criterion 1: a person's newest comment gets one acknowledgement and the page stays open this pass", async () => {
  const f = thread();
  assert.deepEqual(await f.pass(), []);
  assert.deepEqual(f.closed, []);
  assert.equal(f.posted.length, 1);
  assert.match(f.posted[0]!, CI_FRICTION_FLEET_COMMENT_RE);
  assert.match(f.posted[0]!, /^> I am still looking at the gate\.$/m);
  assert.doesNotMatch(f.posted[0]!, /earlier concern|Details for the next shift/);
  assert.match(f.posted[0]!, /decayed below the top 8/);
  assert.match(f.posted[0]!, /releases at the next pass unless you reply/);
  assert.deepEqual(f.rows.map((row) => row.step), ["ci-friction.remedy_release_acknowledged"]);
  assert.equal(f.rows[0]?.fields?.issue_url, issueUrl);
});

test("W1-T17656 criterion 2: the pass after an acknowledgement releases the page", async () => {
  const f = thread();
  assert.deepEqual(await f.pass(), []);
  assert.deepEqual(await f.pass(), [due.cause]);
  assert.equal(f.posted.length, 1);
  assert.equal(f.closed.length, 1);
  assert.deepEqual(f.rows.map((row) => row.step), [
    "ci-friction.remedy_release_acknowledged", "ci-friction.remedy_released",
  ]);
});

test("W1-T17656 invariant: a reply after the acknowledgement keeps the page open", async () => {
  const f = thread();
  assert.deepEqual(await f.pass(), []);
  f.comments.push({ ...ownerComment, body: "Please keep this open for another pass." });
  assert.deepEqual(await f.pass(), []);
  assert.deepEqual(f.closed, []);
  assert.equal(f.posted.length, 2);
  assert.match(f.posted[1]!, /^> Please keep this open for another pass\.$/m);
  assert.deepEqual(await f.pass(), [due.cause]);
  assert.equal(f.posted.length, 2);
});

test("an acknowledgement rejected by the issue transport keeps the release due", async () => {
  await withGhShim([
    { when: "issues/7/comments?per_page=100", stdout: JSON.stringify(ownerComment) },
    { when: `issue comment ${issueUrl}`, stderr: "HTTP 403", exit: 1 },
  ], async (shim) => {
    const rows: Array<{ step: string; fields?: Record<string, unknown> }> = [];
    const released = await closeCiFrictionReleases([due], ghCiFrictionEscalationIssues(),
      (step, fields) => { rows.push({ step, fields }); });
    assert.deepEqual(released, []);
    assert.deepEqual(rows.map((row) => row.step), ["ci-friction.remedy_release_kept"]);
    assert.match(String(rows[0]?.fields?.reason), /acknowledging.*HTTP 403/s);
    assert.equal(shim.calls().filter((call) => call.startsWith(`issue comment ${issueUrl} --repo ${repository} --body `)).length, 1);
    assert.equal(shim.calls().some((call) => call.startsWith("issue close ")), false);
  });
});
