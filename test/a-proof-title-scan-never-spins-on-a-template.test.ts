// 2026-10-08 21:25Z: the core daemon's event loop pinned at 95% CPU for 77+ minutes inside a fix round's
// commit. declaresProofTitle (src/run-task.ts) scanned a worker's test file whose template literal held
// `${prefix}\n## Acceptance`; without re-scanning the template after `}`, `##` scanned as a zero-length
// PrivateIdentifier and the loop never advanced. The scan runs in a child with a hard timeout here, because
// a synchronous spin would block this process's own test timeout too.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { join } from "node:path";

const RUN_TASK = pathToFileURL(join(process.cwd(), "src", "run-task.ts")).href;

// The limit only has to end a scan that never finishes. Loading run-task.ts takes seconds of CPU before a scan starts, and
// several times that on a busy host, so all the scans share one child and one generous limit.
const SCAN_LIMIT_MS = 60_000;

function scanAll(cases: readonly (readonly [content: string, titles: readonly string[]])[]): boolean[] {
  const { NODE_TEST_CONTEXT: _omit, ...env } = process.env;
  const code = `const m = await import(${JSON.stringify(RUN_TASK)}); process.stdout.write(JSON.stringify(${JSON.stringify(cases)}.map(([content, titles]) => m.declaresProofTitle(content, titles))));`;
  const run = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], { encoding: "utf8", env, timeout: SCAN_LIMIT_MS });
  assert.equal(run.status, 0,
    `the scan did not finish (signal ${run.signal}, error ${run.error?.message}); its stderr ends: ${run.stderr.slice(-2000)}`);
  return JSON.parse(run.stdout) as boolean[];
}

const HANG = 'for (const prefix of ["<!-- note"]) {\n  const body = `${prefix}\\n## Acceptance\\n${REAL}`;\n  assert.ok(body);\n}\n';

test("a proof-title scan finishes on a template whose text holds ## after an expression, and still finds a real title", () => {
  const [stuck, found, inTemplate] = scanAll([
    [HANG, ["anything"]],
    [`${HANG}test("the real title", () => {});\n`, ["the real title"]],
    ['const t = `${a} test("only text", () => {})`;\n', ["only text"]],
  ]);
  assert.equal(stuck, false);
  assert.equal(found, true, "a title declared after the template is still found");
  assert.equal(inTemplate, false, "a title inside a template's text is not a declaration");
});
