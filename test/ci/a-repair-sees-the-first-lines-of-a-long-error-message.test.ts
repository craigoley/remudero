import assert from "node:assert/strict";
import { test } from "node:test";

import {
  CI_STEP_ERROR_CONTEXT_LINES,
  ciFailureRegionReducer,
  extractCiFailureRegion,
  fetchCiFailuresAsync,
} from "#src/lib/tick-read-worker.js";

const stamp = "2027-01-01T10:00:00.0000000Z ";
const headline = "##[error]the census found 32 findings";
const ownRow = "this diff added test/ci/this-pull-requests-own-test.test.ts";
const rollup = [{
  name: "census", conclusion: "FAILURE",
  detailsUrl: "https://github.com/o/r/actions/runs/1/job/20583",
}];

async function evidence(lines: string[]): Promise<string[]> {
  const log = lines.join("\n");
  const reducer = ciFailureRegionReducer(60);
  for (const line of lines) reducer.push(line);
  const [failure] = await fetchCiFailuresAsync("o", "r", rollup, 60, {
    fetchAnnotations: () => [headline.slice(9)],
    fetchJobLog: () => log,
  });
  assert.equal(failure?.tailSource, "log");
  assert.equal(failure.logUnavailable, undefined);
  return [reducer.finish(), extractCiFailureRegion(log, 60), failure.logTail];
}

test("W1-T20583 criterion 1: the evidence keeps the first lines of an error message that spans several lines", async () => {
  const rows = [ownRow, ...Array.from({ length: 30 }, (_, i) => `inherited finding ${i + 1}`)];
  const expected = [headline, ...rows.slice(0, CI_STEP_ERROR_CONTEXT_LINES)].join("\n");
  assert.equal(CI_STEP_ERROR_CONTEXT_LINES, 8);
  for (const region of await evidence([stamp + headline, ...rows])) {
    assert.equal(region, expected);
  }
});

test("W1-T20583 criterion 2: a stamped line, an empty line or another command line ends the message", async () => {
  for (const boundary of [stamp + "unrelated stamped output", "", "##[warning]another command"]) {
    for (const region of await evidence([stamp + headline, ownRow, boundary, "unrelated later output"])) {
      assert.equal(region, [headline, ownRow].join("\n"), JSON.stringify(boundary));
    }
  }
  for (const region of await evidence([headline, ownRow, "unstamped marker does not open a message"])) {
    assert.equal(region, headline);
  }
  for (const retry of ["FLAKE-RETRY: test/other.test.ts", "FLAKE-RETRY-RECOVERED: test/other.test.ts"]) {
    for (const region of await evidence([stamp + headline, ownRow, retry, "unrelated later output"])) {
      assert.equal(region, [headline, ownRow, retry].join("\n"));
    }
  }
});
