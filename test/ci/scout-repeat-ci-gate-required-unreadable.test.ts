import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { readCiGateRequiredNames, resolveCiGateRequiredSource } from "#src/lib/ci-gate-required.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const target = { owner: "example", repo: "managed" };
const workflow = ".github/workflows/ci-gate.yml";

test("W1-T19512: repeat.ci-gate-required-unreadable no longer recurs", (t) => {
  const checkout = gitRepo({ scope: t });
  const source = resolveCiGateRequiredSource(target, {
    checkoutRoot: checkout.dir, selfRoot: checkout.dir, configRoot: checkout.dir,
  });
  const path = join(checkout.dir, workflow);
  const ledger = writeLedger([], { scope: t });
  const read = () => readCiGateRequiredNames(source, (step, fields) => ledger.append([{ step, ...fields }]));

  for (let tick = 0; tick < 3; tick++) assert.deepEqual(read(), []);
  assert.equal(readFileSync(ledger.path, "utf8"), "");

  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `jobs: { ci-gate: { env: { REQUIRED: '["build"]' } } }`);
  assert.deepEqual(read(), ["build"]);
  assert.equal(readFileSync(ledger.path, "utf8"), "");
});

test("W1-T19512: the symptom is still recorded when its failure occurs", (t) => {
  const checkout = gitRepo({ scope: t });
  const source = resolveCiGateRequiredSource(target, {
    checkoutRoot: checkout.dir, selfRoot: checkout.dir, configRoot: checkout.dir,
  });
  const path = join(checkout.dir, workflow);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `jobs: { ci-gate: { env: { REQUIRED: '["build"]' } } }`);
  checkout.git("add", workflow);
  checkout.git("commit", "-m", "track the CI workflow");
  rmSync(dirname(path), { recursive: true });

  const ledger = writeLedger([], { scope: t });
  const log = (step: string, fields: Record<string, unknown>) => ledger.append([{ step, ...fields }]);
  const read = () => readCiGateRequiredNames(source, log);
  assert.deepEqual(read(), []);
  assert.deepEqual(read(), []);
  const unborn = gitRepo({ scope: t, seedCommit: false });
  assert.deepEqual(readCiGateRequiredNames({ ...source, checkoutRoot: unborn.dir }, log), []);
  const rows = readFileSync(ledger.path, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(rows.length, 3);
  for (const row of rows.slice(0, 2)) {
    assert.equal(row.step, "ci_gate.required_unreadable");
    assert.equal(row.repository, "example/managed");
    assert.equal(row.path, path);
    assert.match(row.reason, /ENOENT/);
  }
  assert.equal(rows[2].step, "ci_gate.required_unreadable");
  assert.equal(rows[2].path, join(unborn.dir, workflow));
  assert.match(rows[2].reason, /ENOENT.*could not check workflows at HEAD/s);
});
