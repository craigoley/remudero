import { test } from "node:test";
import assert from "node:assert/strict";
import { ghRequiredStatusCheckContexts, readRequiredStatusCheckContextsAsync } from "#src/lib/status.js";
import { withGhShim } from "#test/helpers/gh-shim.js";

// OBSERVED 2026-12-15 (oley-arcade #142): main is protected only by ruleset 17999751 (requires `verify`). The classic
// protection read answered 404 "Branch not protected", the sweep judged every check, and the advisory Actions job
// `review` held the plan PR as its own red for 8.7 days.

const NOT_PROTECTED = "gh: Branch not protected (HTTP 404)";
const RULES = JSON.stringify([
  { type: "deletion", ruleset_id: 17999751 },
  { type: "pull_request", ruleset_id: 17999751, parameters: { required_approving_review_count: 0 } },
  { type: "required_status_checks", ruleset_id: 17999751, parameters: { required_status_checks: [{ context: "verify" }] } },
]);

/** A readText seam answering the classic read with `classic` (an Error to throw) and the rules read with `rules`. */
function reader(classic: Error | string, rules: Error | string, calls: string[] = []) {
  return async (args: string[]): Promise<string> => {
    const path = args[1] ?? "";
    calls.push(path);
    const answer = path.includes("/protection/required_status_checks") ? classic : path.includes("/rules/branches/") ? rules : new Error(`unexpected ${path}`);
    if (answer instanceof Error) throw answer;
    return answer;
  };
}

/** The shared PATH `gh` (test/helpers/gh-shim.ts): the classic read fails as GitHub's does, the rules read prints `rules`. */
function realGhRoutes(rules: string) {
  return [
    { when: "protection/required_status_checks", stderr: NOT_PROTECTED, exit: 1 },
    { when: "rules/branches/", stdout: rules },
  ];
}

test("W1-T17005 criterion 1: a branch protected only by a ruleset answers that ruleset's required checks, through both the injected and the real gh read", async () => {
  const calls: string[] = [];
  const read = await readRequiredStatusCheckContextsAsync("craigoley", "oley-arcade", "main", reader(new Error(NOT_PROTECTED), RULES, calls));
  assert.deepEqual(read, { kind: "contexts", contexts: ["verify"] });
  assert.deepEqual(calls, ["repos/craigoley/oley-arcade/branches/main/protection/required_status_checks",
    "repos/craigoley/oley-arcade/rules/branches/main?per_page=100"]);
  const real = await withGhShim(realGhRoutes(RULES), () => readRequiredStatusCheckContextsAsync("craigoley", "oley-arcade", "main"));
  assert.deepEqual(real, { kind: "contexts", contexts: ["verify"] });
});

test("W1-T17005 criterion 2: invariant:no-read-no-narrowing — a non-404 failure, a failed or unparseable rules read, and rules naming no required check keep the classic read's unreadable", async () => {
  const forbidden = await readRequiredStatusCheckContextsAsync("o", "r", "main",
    reader(new Error("gh: Resource not accessible by integration (HTTP 403)"), RULES));
  assert.equal(forbidden.kind, "unreadable", "a 403 is not an unprotected branch");
  for (const rules of [new Error("gh: HTTP 502"), "not json", "{}", JSON.stringify([{ type: "deletion" }]),
    JSON.stringify([{ type: "required_status_checks", parameters: {} }])]) {
    const read = await readRequiredStatusCheckContextsAsync("o", "r", "main", reader(new Error(NOT_PROTECTED), rules));
    assert.equal(read.kind, "unreadable", String(rules));
  }
  const real = await withGhShim(realGhRoutes("[]"), () => readRequiredStatusCheckContextsAsync("o", "r", "main"));
  assert.equal(real.kind, "unreadable", "the real read with no required rule stays unreadable");
  const classic = await readRequiredStatusCheckContextsAsync("o", "r", "main",
    reader('{"contexts":["ci-gate"],"checks":[{"context":"ci-gate"}]}', new Error("never read")));
  assert.deepEqual(classic, { kind: "contexts", contexts: ["ci-gate"] }, "classic protection still answers alone");
});

test("the names-only read answers a ruleset's required checks, and nothing when a read fails", async () => {
  const names = (rules: Error | string) => ghRequiredStatusCheckContexts("o", "r", "main", reader(new Error(NOT_PROTECTED), rules));
  assert.deepEqual(await names(RULES), ["verify"]);
  assert.equal(await names(new Error("gh: HTTP 403")), undefined);
});
