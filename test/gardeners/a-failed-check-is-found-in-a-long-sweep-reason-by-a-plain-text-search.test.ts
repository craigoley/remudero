import assert from "node:assert/strict";
import { test } from "node:test";

import { checkNamedInReason, ciFrictionRoundsFromLedger } from "#src/lib/ci-friction-gardener.js";

// OBSERVED 2026-12-22, #23117 ci-shard (4/8): pricing a round threw "RangeError: Maximum call stack size exceeded" from
// RegExp.exec on a sweep reason of eight million characters. What sets it off was not found, so these cases hold the
// text search to the pattern it replaces, and hold the long reason away from every pattern.

const HEAD = "a1b2c3d".padEnd(40, "0");
/** The pattern the search replaces, kept here only as the oracle. */
const PATTERN = /(?<![^—])([^—]+?) failed on [0-9a-f]{7}/;
const byPattern = (reason: string) => PATTERN.exec(reason)?.[1]?.trim();

test("W1-T17797 a long sweep reason is priced on its failed check without a pattern reading it", () => {
  const reason = `${"src/lib/sweep.ts:14902, ".repeat(340_000)}— lane-gate failed on ${HEAD} — ci-log fix, strike 1/2`;
  const real = RegExp.prototype.exec;
  const refuseLongText = function (this: RegExp, text: string) {
    if (String(text).length > 1_000_000) throw new RangeError("Maximum call stack size exceeded");
    return real.call(this, text);
  };
  RegExp.prototype.exec = refuseLongText as typeof real;
  try {
    const rounds = ciFrictionRoundsFromLedger([
      { ts: "2026-12-17T01:00:00.000Z", step: "sweep.disposed", run_id: "DAEMON-1", head_sha: HEAD, pr_number: 7, reason },
      { ts: "2026-12-17T01:10:00.000Z", step: "fix.dispatch", run_id: "DAEMON-1", head_sha: HEAD, mode: "ci-log", round: 1, elapsed_ms: 60_000 },
    ]);
    assert.deepEqual(rounds.map((round) => round.cause.name), ["ci-log:lane-gate"]);
  } finally {
    RegExp.prototype.exec = real;
  }
});

test("W1-T17797 the text search names the same check as the pattern, special characters and boundaries included", () => {
  const shapes: Array<[string, string | undefined]> = [
    [`coverage-ratchet failed on ${HEAD} — ci-log fix, strike 1/2`, "coverage-ratchet"],
    [`held — ci-shard (7/8) failed on ${HEAD}`, "ci-shard (7/8)"],
    [`held — Analyze (c++, $&.*[x]\\d+?) | a^b failed on ${HEAD}`, "Analyze (c++, $&.*[x]\\d+?) | a^b"],
    [`held — überprüfung-🚦 failed on ${HEAD}`, "überprüfung-🚦"],
    [`held —lane\ngate failed on ${HEAD}`, "lane\ngate"],
    [`first failed on ${HEAD} — second failed on ${HEAD}`, "first"],
    // The words are matched whole and in lower case, and a sha needs seven hexadecimal characters.
    [`lane-gate failed only ${HEAD}`, undefined],
    [`lane-gate xfailed on ${HEAD}`, undefined],
    [`lane-gate failed  on ${HEAD}`, undefined],
    [`lane-gate Failed on ${HEAD}`, undefined],
    ["lane-gate failed on a1b2c3", undefined],
    ["lane-gate failed on A1B2C3D", undefined],
    ["lane-gate failed on tuesday, then failed on a1b2c3d", "lane-gate failed on tuesday, then"],
    // Nothing stands before the first "failed on" of its clause.
    [` failed on ${HEAD}`, undefined],
    [`held — failed on ${HEAD}`, undefined],
    [`held —  failed on ${HEAD}`, ""],
    ["", undefined],
  ];
  for (const [reason, check] of shapes) {
    assert.equal(checkNamedInReason(reason), check, JSON.stringify(reason));
    assert.equal(byPattern(reason), check, `the pattern reads ${JSON.stringify(reason)} the same way`);
  }
});

test("W1-T17797 the text search agrees with the pattern on every short run of a reason's parts", () => {
  const parts = ["—", " ", "x", "é", "(", " failed on ", " failed on a1b2c3d", "a1b2c3d", "\n"];
  let named = 0;
  const check = (reason: string, left: number) => {
    const found = byPattern(reason);
    if (found) named += 1;
    assert.equal(checkNamedInReason(reason), found, JSON.stringify(reason));
    if (left > 0) for (const part of parts) check(reason + part, left - 1);
  };
  check("", 5);
  assert.ok(named > 1_000, `${named} of the reasons name a check, so agreement is not agreement on nothing`);
});
