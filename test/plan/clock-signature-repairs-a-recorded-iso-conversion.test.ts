import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const SCRIPT = join(REPO_ROOT, "scripts/clock-signature-ratchet.mjs");
const FILE = "src/lib/task-view.ts";

test("W1-T16948: check:test:test/clock-signature-census.test.ts is prevented, not retried", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "rmd-clock-repair-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "src/lib"), { recursive: true });
  mkdirSync(join(root, "scripts"));
  const baseline = join(root, "scripts/clock-signature-baseline.json");
  writeFileSync(baseline, "{}\n");
  const clock = pathToFileURL(join(REPO_ROOT, "src/lib/clock.ts")).href;
  writeFileSync(join(root, "src/lib/clock.js"), `export { fixedClock } from ${JSON.stringify(clock)};\n`);
  const source = join(root, FILE);
  // PR #20199 grew this row from zero with the numeric timestamp fallback.
  writeFileSync(source, `import { fixedClock } from "./clock.js";
export function projectTime(row: { ts?: string; ts_ms?: unknown }) {
  const ts = typeof row.ts === "string" ? row.ts.slice(0, 40) : new Date(Number(row.ts_ms)).toISOString();
  return ts;
}
`);
  const run = (...args: string[]) => spawnSync(process.execPath, [SCRIPT, "--root", root, ...args], {
    cwd: REPO_ROOT, encoding: "utf8",
  });
  const red = run("--check");
  assert.equal(red.status, 1, red.stderr);
  assert.match(red.stderr, /src\/lib\/task-view\.ts: null -> \{"legacy":0,"dateNow":0,"newDate":1\}/);

  const repaired = run("--fix", FILE);
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.match(repaired.stdout, /repaired src\/lib\/task-view\.ts/);
  const checked = run("--check");
  assert.equal(checked.status, 0, checked.stderr);
  assert.equal(readFileSync(baseline, "utf8"), "{}\n");
  const { projectTime } = await import(pathToFileURL(source).href);
  assert.equal(projectTime({ ts_ms: "1234" }), "1970-01-01T00:00:01.234Z");
  assert.equal(projectTime({ ts: "recorded" }), "recorded");
  assert.throws(() => projectTime({ ts_ms: "invalid" }), RangeError);

  const unsupported = `import { fixedClock } from "./clock.js";
export const timestamp = (ms: number) => new Date(Number(ms)).toISOString();
export const wallTime = () => new Date().toISOString();
`;
  writeFileSync(source, unsupported);
  const stillRed = run("--fix", FILE);
  assert.equal(stillRed.status, 1, stillRed.stderr);
  assert.equal(readFileSync(source, "utf8"), unsupported);
});
