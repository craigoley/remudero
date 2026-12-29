import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { feedbackRecordDigest, landFeedbackStatusContent, landFeedbackStatusContentAsync, queueFeedbackRecord } from "#src/lib/feedback-landing.js";

function fixture(t: test.TestContext, blocked = true) {
  const home = mkdtempSync(join(tmpdir(), "rmd-feedback-stage-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, "checkout");
  const stateRoot = join(home, "daemon");
  const rel = "plan/feedback/fb-stage.yaml";
  const content = "id: fb-stage\nstatus: captured\nraw: stage me\n\n";
  const source = join(root, rel);
  const pendingRoot = join(stateRoot, "state/feedback-landing-pending");
  const pending = join(pendingRoot, rel);
  mkdirSync(dirname(source), { recursive: true });
  writeFileSync(source, content);
  if (blocked) {
    mkdirSync(pending, { recursive: true });
    writeFileSync(join(pending, "keep"), "occupied");
  }
  return { root, stateRoot, rel, content, source, pendingRoot, pending };
}

function assertNoStaging(pendingRoot: string) {
  assert.deepEqual(readdirSync(pendingRoot, { recursive: true }).filter((name) => String(name).endsWith(".tmp")), []);
}

test("W1-T19548 criterion 1: a failed rename leaves no .tmp staging file under the pending root", (t) => {
  const f = fixture(t);
  const result = queueFeedbackRecord(f.root, f.rel, f.stateRoot);
  assert.match(result.error!, /EISDIR/);
  assert.equal(result.queued, undefined);
  assertNoStaging(f.pendingRoot);
});

test("W1-T19548 criterion 2: a basis-carrying failed stage leaves no .tmp staging file under the pending root", async (t) => {
  for (const land of [landFeedbackStatusContent, landFeedbackStatusContentAsync]) {
    const f = fixture(t);
    const basis = feedbackRecordDigest("previous record");
    const result = await land(f.root, f.rel, f.content, { stateRoot: f.stateRoot, basis });
    assert.match(result.error!, /EISDIR/);
    assert.equal(result.queued, undefined);
    assert.deepEqual(JSON.parse(readFileSync(`${f.pending}.basis.json`, "utf8")), { saved: feedbackRecordDigest(f.content), basis });
    assertNoStaging(f.pendingRoot);
  }
});

test("W1-T19548 criterion 3: a cleanly staged record lands byte-for-byte and is reported queued", (t) => {
  const f = fixture(t, false);
  assert.deepEqual(queueFeedbackRecord(f.root, f.rel, f.stateRoot), { landed: false, files: [], queued: [f.rel] });
  assert.deepEqual(readFileSync(f.pending), Buffer.from(f.content));
  assertNoStaging(f.pendingRoot);
});

test("W1-T19548 criterion 4: a failed stage keeps the checkout's copy under root", (t) => {
  const f = fixture(t);
  assert.match(queueFeedbackRecord(f.root, f.rel, f.stateRoot).error!, /EISDIR/);
  assert.equal(readFileSync(f.source, "utf8"), f.content);
});

test("W1-T19548 criterion 5: a failed stage returns the queueing error line unchanged", (t) => {
  const f = fixture(t);
  const staging = `${f.pending}.${process.pid}.tmp`;
  writeFileSync(staging, f.content);
  let renameError = "";
  assert.throws(() => renameSync(staging, f.pending), (error: unknown) => {
    assert.ok(error instanceof Error);
    renameError = error.message;
    return true;
  });
  const result = queueFeedbackRecord(f.root, f.rel, f.stateRoot);
  assert.equal(result.error, `queueing ${f.rel} under ${f.stateRoot} failed: ${renameError}`);
  assert.equal(result.landed, false);
  assert.deepEqual(result.files, []);
  assert.equal(result.queued, undefined);
});
