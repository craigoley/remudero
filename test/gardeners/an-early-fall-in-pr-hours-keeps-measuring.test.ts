import assert from "node:assert/strict";
import { test } from "node:test";
import { judgeShareWindows } from "#src/lib/ci-friction-remedy.js";
import { ciFrictionRoundsMetric, prHoursMetric } from "#src/lib/remedy-effect.js";

const hoursLabel = prHoursMetric("flow-remedy", "flow-blocker", []).label;
const countLabel = ciFrictionRoundsMetric([]).label;
const before = { k: 0.875, n: 5 };
const after = { k: 0.01, n: 5 };

test("PR-hours criterion 1: an early fall in hours keeps measuring", () => {
  const effect = judgeShareWindows(before, after, 0.3, "flow", hoursLabel);
  assert.equal(effect.verdict, "pending", effect.reason);
  assert.match(effect.reason, /^measuring: share of PR-hours 17\.5% .* before, 0\.2% .* after, over 0\.3 day/);
});

test("PR-hours criterion 2: a settled window still gives a verdict", () => {
  const effect = judgeShareWindows(before, after, 7, "flow", hoursLabel);
  assert.equal(effect.verdict, "debit", effect.reason);
  assert.match(effect.reason, /^did not fall: share of PR-hours/);
});

test("PR-hours criterion 3: counts, credits and level hours are judged as before", () => {
  assert.equal(judgeShareWindows({ k: 1, n: 5 }, { k: 0, n: 5 }, 7, "check:scan", countLabel).verdict, "pending");
  assert.equal(judgeShareWindows({ k: 4, n: 5 }, { k: 0, n: 5 }, 0.3, "check:scan", countLabel).verdict, "credit");
  assert.equal(judgeShareWindows({ k: 1, n: 5 }, { k: 1, n: 5 }, 0.3, "check:scan", countLabel).verdict, "pending");
  assert.equal(judgeShareWindows({ k: 1, n: 5 }, { k: 1, n: 5 }, 7, "check:scan", countLabel).verdict, "debit");

  assert.equal(judgeShareWindows({ k: 4, n: 5 }, { k: 0, n: 5 }, 0.3, "flow", hoursLabel).verdict, "credit");
  for (const hours of [before, { k: 1.25, n: 5 }]) {
    const effect = judgeShareWindows(before, hours, 0.3, "flow", hoursLabel);
    assert.equal(effect.verdict, "debit", effect.reason);
    assert.match(effect.reason, /^did not fall: share of PR-hours/);
  }
});
