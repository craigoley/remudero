/**
 * W1-T17112: tsx keeps each compiled file in a cache record. A process killed while it writes one leaves the record
 * empty. tsx 4.23.15 writes it again on the next start. tsx 4.23.16 creates records only where no file exists, so the
 * empty one stays for up to 28 hours and every start compiles that source again (privatenumber/tsx#882): on 2026-12-16 that doubled CI's test times and
 * three coverage shards ran into their time limit. Any tsx this repository installs has to repair the record.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const MARKER = "rmd-tsx-cache-record-probe";

/** Every file in a tsx cache under `temp`, by path. The folder's name differs between tsx releases. */
function cacheFiles(temp: string): string[] {
  return readdirSync(temp).filter((name) => /^tsx-/.test(name))
    .flatMap((dir) => readdirSync(join(temp, dir)).map((name) => join(temp, dir, name)))
    .filter((path) => /\/\d+-[0-9a-f]{40,}$/.test(path));
}

test("W1-T17112 criterion 1: a cache record an interrupted start left empty is written again by the next start", (t) => {
  const temp = mkdtempSync(join(tmpdir(), "rmd-tsx-record-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const source = join(temp, "probe.ts");
  writeFileSync(source, `const probe: string = "${MARKER}";\nconsole.log(probe);\n`);
  const start = (): void => {
    const r = spawnSync(process.execPath, ["--import", "tsx", source], {
      cwd: REPO_ROOT, encoding: "utf8", timeout: 60_000, env: { ...process.env, TMPDIR: temp, TSX_DISABLE_CACHE: "" } });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), MARKER);
  };
  start();
  const records = cacheFiles(temp).filter((path) => readFileSync(path, "utf8").includes(MARKER));
  assert.equal(records.length, 1, "the first start cached the probe, so there is a record to break");
  writeFileSync(records[0], "");
  start();
  assert.ok(existsSync(records[0]));
  assert.ok(readFileSync(records[0], "utf8").includes(MARKER), "the next start wrote the empty record again");
});
