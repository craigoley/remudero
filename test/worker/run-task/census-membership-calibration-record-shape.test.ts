// @not-a-rule-suite: checks the shape of one documentation record and walks no census population.
// @source-text-subject: docs/research/census-membership-calibration.md — the measurement tables are the subject.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { test } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const record = readFileSync(join(REPO_ROOT, "docs/research/census-membership-calibration.md"), "utf8");
const rows = record.split("\n").filter((line) => line.startsWith("| "))
  .map((line) => line.split("|").slice(1, -1).map((cell) => cell.trim()));
const loaderRows = rows.filter(([runner]) => runner === "worker-sandbox-loader");
const bundleRows = rows.filter(([runner]) => runner === "bundled-launch");

test("W1-T18494 criterion 1: every loader or bundled-launch row carries an integer exit status", () => {
  assert.ok(loaderRows.length > 0, "the record must include a worker-sandbox-loader run");
  assert.ok(bundleRows.length > 0, "the record must include a bundled-launch run");
  for (const [runner, base, , status] of [...loaderRows, ...bundleRows]) {
    assert.match(status, /^\d+$/, `${runner} against ${base} must record an integer exit status`);
  }
});

test("W1-T18494 criterion 2: the sandboxed loader row names user, tmp root and bind result", () => {
  assert.ok(loaderRows.length > 0, "the record must include a worker-sandbox-loader run");
  for (const [, , , , user, uid, tmpRoot, socket] of loaderRows) {
    assert.match(user, /^(?!unknown$)[a-z_][a-z0-9_-]*$/i);
    assert.match(uid, /^\d+$/);
    assert.ok(isAbsolute(tmpRoot?.replaceAll("`", "") ?? ""), "the temporary root must be an absolute path");
    assert.match(socket, /^(yes|no)$/);
  }
});

test("W1-T18494 criterion 3: the loader and bundled suite lists are compared for the same diff", () => {
  for (const base of ["origin/main", "HEAD^"]) {
    const loader = loaderRows.find((row) => row[1] === base);
    const bundle = bundleRows.find((row) => row[1] === base);
    assert.ok(loader && bundle, `both runners must record the ${base} diff`);
    assert.equal(loader[2], `\`bin/rmd census-membership --base ${base} --files\``);
    assert.equal(bundle[2], `\`node --enable-source-maps dist/child-entries/run-task.mjs census-membership --base ${base} --files\``);
    assert.equal(loader[3], "0");
    assert.equal(bundle[3], "0");

    const comparison = rows.filter(([diff]) => diff === base);
    assert.equal(comparison.length, 1, `one suite-list comparison for ${base}`);
    const [[, compared, differences, loaderHash, bundleHash]] = comparison;
    assert.match(compared, /^\d+$/);
    assert.equal(loader[8], compared, `${base} loader suite count`);
    assert.equal(bundle[8], compared, `${base} bundled suite count`);
    assert.equal(differences, "0");
    assert.match(loaderHash, /^[a-f0-9]{64}$/);
    assert.equal(loaderHash, bundleHash, `${base} ordered suite-list digest`);
    if (base === "HEAD^") assert.ok(Number(compared) > 0, "the positive control must enumerate suites");
  }
});
