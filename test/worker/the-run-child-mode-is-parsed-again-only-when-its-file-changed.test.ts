/**
 * W1-T19137: the daemon asks for `sweep.runChild.mode` all day, and each answer parsed the whole policy file. The file
 * is still read on every call; only a changed text is parsed. Calls into the
 * YAML parser are counted.
 */
import assert from "node:assert/strict";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Composer } from "yaml";

import { installPolicyPath, loadRunChildMode, PolicyError } from "#src/lib/policy.js";
import { readRunChildPolicy } from "#src/lib/run-child-mode.js";
import { makeTempDir } from "#src/lib/tmp.js";

const block = (mode: string): string => `sweep:\n  runChild:\n    mode: {value: ${mode}, origin: proposal}\n`;

function policyFile(t: TestContext, text: string): string {
  const dir = makeTempDir("run-child-mode");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "policy.yaml");
  writeFileSync(path, text);
  return path;
}

test("W1-T19137: an unchanged policy file is read again but not parsed again", (t) => {
  const path = policyFile(t, `${readFileSync(installPolicyPath(), "utf8")}\n# a text no other test read\n`);
  const parsed = t.mock.method(Composer.prototype, "compose");
  const first = loadRunChildMode(path);
  assert.equal(parsed.mock.callCount(), 1, "the first call parses the file");
  for (let call = 0; call < 3; call++) assert.equal(loadRunChildMode(path), first);
  assert.equal(parsed.mock.callCount(), 1, "the next calls do not");
  assert.equal(first, loadRunChildMode());
});

test("W1-T19137: a changed policy file is answered from its new text at once", (t) => {
  const path = policyFile(t, block("shadow"));
  const parsed = t.mock.method(Composer.prototype, "compose");
  const modes = ["shadow", "on", "off", "on", "auto"];
  for (const mode of modes) {
    writeFileSync(path, block(mode));
    assert.equal(loadRunChildMode(path), mode);
    assert.equal(loadRunChildMode(path), mode);
  }
  assert.equal(parsed.mock.callCount(), modes.length, "each new text is parsed once");
  writeFileSync(path, "sweep: {}\n");
  assert.equal(loadRunChildMode(path), loadRunChildMode(policyFile(t, "other: 1\n")), "an absent block has its default again");
});

test("W1-T19137: a policy file that is missing, broken or half written gives its error on every call, never the mode before", (t) => {
  const path = policyFile(t, block("on"));
  const whole = block("on");
  const parsed = t.mock.method(Composer.prototype, "compose");
  const bad: Array<[string, () => void, RegExp]> = [
    ["missing", () => renameSync(path, `${path}.away`), /not valid YAML .*ENOENT/],
    ["broken", () => writeFileSync(path, "sweep: [\n"), /not valid YAML/],
    ["half written", () => writeFileSync(path, whole.slice(0, whole.indexOf(", origin"))), /not valid YAML/],
    ["a mode nobody knows", () => writeFileSync(path, block("sometimes")), /accepts only .*sometimes/],
  ];
  for (const [name, spoil, message] of bad) {
    writeFileSync(path, whole);
    assert.equal(loadRunChildMode(path), "on");
    spoil();
    for (const call of ["first", "second"]) {
      assert.throws(() => loadRunChildMode(path), (error: unknown) => error instanceof PolicyError && message.test(error.message), `${name}, ${call} call`);
      assert.equal(readRunChildPolicy(() => loadRunChildMode(path)).mode, undefined, `${name}: the daemon reads no mode`);
    }
    writeFileSync(path, whole);
    const before = parsed.mock.callCount();
    assert.equal(loadRunChildMode(path), "on", `${name}: a repaired file answers again`);
    assert.equal(parsed.mock.callCount(), before, `${name}: from the text whose mode is known`);
  }
});
