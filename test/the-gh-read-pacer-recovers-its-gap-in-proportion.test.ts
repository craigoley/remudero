import assert from "node:assert/strict";
import { test } from "node:test";
import { GhLimiterPacer, type GhUpstreamSignal } from "#src/lib/gh-read-broker.js";

const OK: GhUpstreamSignal = { headers: "HTTP/2.0 200 OK\n", stderr: "", status: 200, exitCode: 0 };
const REFUSED: GhUpstreamSignal = { headers: "HTTP/2.0 403 Forbidden\nretry-after: 60\n", stderr: "", status: 403, exitCode: 1 };

test("W1-T15742: a widened gap returns to the initial gap within about log2 successes", () => {
  const pacer = new GhLimiterPacer(1_500);
  // OBSERVED 2026-12-02 on the Mac's shared pacer: eleven doublings left the core gap at 51 minutes.
  pacer.gapMs = 3_072_000;
  const steps = Math.ceil(Math.log2(3_072_000 / 1_500));
  for (let i = 0; i < steps; i++) assert.equal(pacer.record(i, OK), "ok");
  assert.equal(pacer.gapMs, 1_500, `after ${steps} successes the gap is ${pacer.gapMs} ms`);
  // Below the starting guess, the existing additive narrowing still lets the gap settle under it.
  pacer.record(steps, OK);
  assert.equal(pacer.gapMs, 1_350);
});

test("W1-T15742: a secondary refusal still doubles the gap with no cap", () => {
  const pacer = new GhLimiterPacer(1_500);
  pacer.gapMs = 0;
  assert.equal(pacer.record(0, REFUSED), "secondary");
  assert.equal(pacer.gapMs, 1_500, "a refusal from a narrowed gap starts again at the initial gap");
  let expected = 1_500;
  for (let i = 1; i <= 20; i++) {
    pacer.record(i, REFUSED);
    expected *= 2;
    assert.equal(pacer.gapMs, expected);
  }
  assert.ok(pacer.gapMs > 1_500_000_000, "repeated refusals keep widening the gap");
  // A success halves the widened gap, and the next refusal doubles exactly that halved gap again.
  pacer.record(21, OK);
  assert.equal(pacer.gapMs, expected / 2);
  pacer.record(22, REFUSED);
  assert.equal(pacer.gapMs, expected);
});
