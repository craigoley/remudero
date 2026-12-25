import assert from "node:assert/strict";
import { test } from "node:test";

import { gardenPrState } from "#src/lib/gardener.js";

/** A recording fetch that answers only the paths it is given and fails every other like a 404. */
function reader(answers: Record<string, unknown>) {
  const asked: string[][] = [];
  const fetch = (args: string[]): unknown => {
    asked.push(args);
    if (!(args[1] in answers)) throw new Error(`gh: Not Found (HTTP 404) ${args[1]}`);
    return answers[args[1]];
  };
  return { fetch, asked };
}

test("a garden reads a pull request filed in another repository through that repository", () => {
  const other = reader({ "repos/someone/elsewhere/pulls/42": { state: "closed", merged: true } });
  assert.equal(gardenPrState("craigoley", "remudero", "https://github.com/someone/elsewhere/pull/42", other.fetch), "merged");
  assert.deepEqual(other.asked, [["api", "repos/someone/elsewhere/pulls/42"]], "the url's owner and repo, never the given ones");
  // Not a lookup in the daemon repository's own number space: that PR of the same number is another PR.
  const missing = reader({});
  assert.equal(gardenPrState("craigoley", "remudero", "https://github.com/someone/elsewhere/pull/42", missing.fetch), "unknown");
  assert.deepEqual(missing.asked.map((a) => a[1]), ["repos/someone/elsewhere/pulls/42"]);
});

test("a pull request in the daemon repository reads merged, closed or open as before", () => {
  const url = (n: number): string => `https://github.com/craigoley/remudero/pull/${n}`;
  const own = reader({
    "repos/craigoley/remudero/pulls/1": { state: "closed", merged: true },
    "repos/craigoley/remudero/pulls/2": { state: "closed", merged: false },
    "repos/craigoley/remudero/pulls/3": { state: "open", merged: false },
  });
  assert.equal(gardenPrState("craigoley", "remudero", url(1), own.fetch), "merged");
  assert.equal(gardenPrState("craigoley", "remudero", url(2), own.fetch), "closed");
  assert.equal(gardenPrState("craigoley", "remudero", url(3), own.fetch), "open");
  assert.deepEqual(own.asked.map((a) => a[1]), [1, 2, 3].map((n) => `repos/craigoley/remudero/pulls/${n}`));
});

test("a pull request URL with no number reads unknown and makes no fetch", () => {
  const none = reader({});
  assert.equal(gardenPrState("craigoley", "remudero", "https://github.com/craigoley/remudero/pulls", none.fetch), "unknown");
  assert.equal(gardenPrState("craigoley", "remudero", "not a url", none.fetch), "unknown");
  assert.deepEqual(none.asked, []);
});
