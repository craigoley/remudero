import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// The census script is an .mjs outside tsconfig's include, so it is loaded dynamically.
const SCRIPT = join(REPO_ROOT, "scripts", "expiring-fixture-census.mjs");
const { main, refusePopulationDrop } = (await import(pathToFileURL(SCRIPT).href)) as {
  main: (o: Record<string, unknown>) => Promise<number>;
  refusePopulationDrop: (
    current: Record<string, number>,
    recorded?: Record<string, number>,
  ) => Array<{ file: string; current: number; recorded: number; missing: number }>;
};

const NOW = Date.parse("2026-09-09T12:00:00Z");
const DAY = 86_400_000;
const THRESHOLD = 14;
const at = (msFromNow: number) => new Date(NOW + msFromNow).toISOString();

const JSON_FIXTURE = "test/fixtures/rest-pulls-list/pulls.json";
const TS_FILE = "test/a.test.ts";

interface Run {
  code: number;
  output: string;
}

/** Drive the real `main` over a synthetic tree written to a temp dir; `git ls-files` is answered the
 *  way git answers it for the pathspecs main passes, so a pathspec main never asks for lists nothing. */
async function runCensus(
  files: Record<string, string>,
  recordedPopulationByFile: Record<string, number> = {},
): Promise<Run> {
  const root = mkdtempSync(join(tmpdir(), "w1-t15755-"));
  try {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    const output: string[] = [];
    const code = await main({
      execFile: (cmd: string, args: string[]) => {
        if (cmd === "node") return JSON.stringify({ staleDays: THRESHOLD });
        if (args[0] === "ls-files") {
          const specs = args.slice(1);
          const asksJson = specs.some((s) => s.startsWith("test/fixtures/") && s.endsWith(".json"));
          return Object.keys(files)
            .filter((f) => (f.endsWith(".test.ts") ? specs.some((s) => s === "test/*.test.ts") : asksJson))
            .join("\n");
        }
        if (args[0] === "rev-parse") throw new Error("no base ref in a synthetic tree");
        throw new Error(`unexpected: ${cmd} ${args.join(" ")}`);
      },
      readFile: (p: string) => files[p],
      now: () => NOW,
      log: (m: string) => output.push(m),
      assertAged: () => undefined,
      assertComplete: () => undefined,
      recordedPopulationByFile,
    });
    return { code, output: output.join("\n") };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const jsonStamp = (msFromNow: number) =>
  `{\n  "number": 1,\n  "merged": false,\n  "savedAt": true,\n  "nextDueAt": null,\n  "updated_at": "${at(msFromNow)}"\n}\n`;
const tsStamp = (msFromNow: number) => `const pr = { lastActivityAt: "${at(msFromNow)}" };\n`;

test("W1-T15755 criterion 1: the census measures a clock-aged stamp inside a JSON fixture", async () => {
  const { code, output } = await runCensus({ [JSON_FIXTURE]: jsonStamp(-40 * DAY) });
  assert.equal(code, 0);
  assert.match(output, /OK -- 1 fixture stamp\(s\) measured/);
});

test("W1-T15755 criterion 2: a JSON fixture stamp inside the margin is reported as a crossing", async () => {
  const { code, output } = await runCensus({ [JSON_FIXTURE]: jsonStamp(-10 * DAY) });
  assert.equal(code, 1, "a stamp 4 days from its threshold blocks");
  assert.match(output, /BLOCKED -- 1 fixture\(s\) CROSS/);
  assert.ok(output.includes(`${JSON_FIXTURE}:6`), "the report names the JSON file and the stamp's line");
});

test("W1-T15755 criterion 3: a JSON fixture stamp already past its threshold is counted and never reported", async () => {
  const { code, output } = await runCensus({ [JSON_FIXTURE]: jsonStamp(-20 * DAY) });
  assert.equal(code, 0);
  assert.doesNotMatch(output, /BLOCKED|CROSS/);
  assert.match(output, /1 stamp\(s\) are already past their threshold/);
  assert.match(output, /OK -- 1 fixture stamp\(s\) measured/);
});

test("W1-T15755 criterion 4: the census measures the same .ts population after the JSON scan", async () => {
  const ts = { [TS_FILE]: tsStamp(-10 * DAY) };
  const without = await runCensus(ts, { [TS_FILE]: 1 });
  const withJson = await runCensus({ ...ts, [JSON_FIXTURE]: jsonStamp(-40 * DAY) }, { [TS_FILE]: 1 });
  assert.equal(without.code, 1);
  assert.equal(withJson.code, 1);
  // The .ts row is reported identically; the JSON file adds only its own already-expired stamp.
  const tsRow = (o: string) => o.split("\n").filter((l) => l.includes(`${TS_FILE}:1`));
  assert.equal(tsRow(without.output).length, 1);
  assert.deepEqual(tsRow(withJson.output), tsRow(without.output));
  assert.match(without.output, /BLOCKED -- 1 fixture\(s\) CROSS/);
  assert.match(withJson.output, /BLOCKED -- 1 fixture\(s\) CROSS/);
  assert.match(withJson.output, /1 stamp\(s\) are already past/);
  assert.doesNotMatch(without.output, /already past/);
});

test("W1-T15755 criterion 5: the recorded population ratchet still refuses a dropped fixture file", async () => {
  assert.deepEqual(refusePopulationDrop({}, { [JSON_FIXTURE]: 2 }), [
    { file: JSON_FIXTURE, current: 0, recorded: 2, missing: 2 },
  ]);
  const { code, output } = await runCensus({ [JSON_FIXTURE]: "{}\n" }, { [JSON_FIXTURE]: 1 });
  assert.equal(code, 1, "a recorded fixture file that lost its stamp blocks the census");
  assert.match(output, new RegExp(`${JSON_FIXTURE.replace(/[./]/g, "\\$&")}: measured 0 stamp\\(s\\), recorded 1`));
});
