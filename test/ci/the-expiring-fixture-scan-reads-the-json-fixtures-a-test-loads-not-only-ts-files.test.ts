import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// @source-text-subject — the census's subject is source-code text, and `scripts/**` sits outside
// tsconfig's `include`, so the module is reached through a dynamic specifier (a static import is TS7016).
type Row = { file: string; line: number; field: string; stamp: string; daysLeft: number };
type Census = {
  population: number;
  populationByFile: Record<string, number>;
  reported: Row[];
  exempt: Row[];
  alreadyExpired: Row[];
};
const { censusExpiringFixtures, listTrackedFixtureJson, main, refusePopulationDrop } = (await import(pathToFileURL(join(REPO_ROOT, "scripts", "expiring-fixture-census.mjs")).href)) as {
  censusExpiringFixtures: (o: { files: string[]; readFile: (p: string) => string; now: number; thresholdDays: number }) => Census;
  listTrackedFixtureJson: (execFile?: (cmd: string, args: string[], opts: object) => string) => string[];
  main: (o: Record<string, unknown>) => Promise<number>;
  refusePopulationDrop: (current: Record<string, number>, recorded: Record<string, number>) => Array<{ file: string; missing: number }>;
};

const DAY = 86_400_000;
const NOW = Date.parse("2026-12-11T12:00:00Z");
const THRESHOLD = 14;
const at = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();

/** A synthetic fixture tree in its own temp dir; the checkout is never read. */
function tree(files: Record<string, string>): { read: (p: string) => string; done: () => void; root: string } {
  const root = mkdtempSync(join(tmpdir(), "rmd-w1-t15755-"));
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
  }
  return { root, read: (p) => readFileSync(join(root, p), "utf8"), done: () => rmSync(root, { recursive: true, force: true }) };
}

const jsonRows = (stamps: string[]) => JSON.stringify(stamps.map((updated_at) => ({ number: 1, updated_at })), null, 2);
const JSON_FILE = "test/fixtures/pulls.json";

/** The CLI path over one synthetic JSON fixture, listed through `main`'s own fixture seam. */
async function runMain(stamps: string[]): Promise<{ code: number; report: string }> {
  const t = tree({ [JSON_FILE]: jsonRows(stamps) });
  const out: string[] = [];
  try {
    const code = await main({
      execFile: (cmd: string) => (cmd === "git" ? "test/a.test.ts\n" : JSON.stringify({ staleDays: THRESHOLD })),
      readFile: (p: string) => (p === JSON_FILE ? t.read(p) : "const x = 1;\n"),
      listFixtureJson: () => [JSON_FILE],
      now: () => NOW,
      log: (m: string) => out.push(m),
      assertAged: () => undefined,
      assertComplete: () => undefined,
      recordedPopulationByFile: {},
    });
    return { code, report: out.join("\n") };
  } finally {
    t.done();
  }
}

test("W1-T15755 criterion 1: the census measures a clock-aged stamp inside a JSON fixture", async () => {
  const { code, report } = await runMain([at(-3 * DAY)]);
  assert.equal(code, 0);
  assert.match(report, /OK -- 1 fixture stamp/, "the JSON stamp is part of the measured population");
  const t = tree({ [JSON_FILE]: jsonRows([at(-3 * DAY)]) });
  try {
    const result = censusExpiringFixtures({ files: [JSON_FILE], readFile: t.read, now: NOW, thresholdDays: THRESHOLD });
    assert.deepEqual(result.populationByFile, { [JSON_FILE]: 1 });
  } finally {
    t.done();
  }
});

test("W1-T15755 criterion 2: a JSON fixture stamp inside the margin is reported as a crossing", async () => {
  // stale threshold 14 d; stamped 10 d ago => goes red in 4 d, inside the 7 d margin.
  const { code, report } = await runMain([at(-10 * DAY)]);
  assert.equal(code, 1, "a crossing blocks");
  assert.match(report, /BLOCKED -- 1 fixture\(s\) CROSS/);
  assert.match(report, /test\/fixtures\/pulls\.json:\d+ {2}updated_at=/);
  const t = tree({ [JSON_FILE]: jsonRows([at(-10 * DAY)]) });
  try {
    const result = censusExpiringFixtures({ files: [JSON_FILE], readFile: t.read, now: NOW, thresholdDays: THRESHOLD });
    assert.equal(result.reported[0]?.field, "updated_at");
    assert.ok(Math.abs((result.reported[0]?.daysLeft ?? 0) - 4) < 1e-6, "four days left");
  } finally {
    t.done();
  }
});

test("W1-T15755 criterion 3: a JSON fixture stamp already past its threshold is counted and never reported", async () => {
  const { code, report } = await runMain([at(-20 * DAY), at(-30 * DAY)]);
  assert.equal(code, 0, "state, not a transition: nothing blocks");
  assert.match(report, /OK -- 2 fixture stamp/);
  assert.match(report, /2 stamp\(s\) are already past their threshold/);
  assert.doesNotMatch(report, /pulls\.json/, "never a line item");
});

test("W1-T15755 criterion 4: the census measures the same .ts population after the JSON scan", async () => {
  const ts = `const fixture = {\n  lastActivityAt: "${at(-10 * DAY)}",\n  // expiring-fixture: exempt -- tests staleness\n  updatedAt: "${at(-12 * DAY)}",\n  nextDueAt: "${at(-40 * DAY)}",\n};\n`;
  const t = tree({ "test/a.test.ts": ts, [JSON_FILE]: jsonRows([at(-1 * DAY)]) });
  try {
    const before = censusExpiringFixtures({ files: ["test/a.test.ts"], readFile: t.read, now: NOW, thresholdDays: THRESHOLD });
    const after = censusExpiringFixtures({ files: ["test/a.test.ts", JSON_FILE], readFile: t.read, now: NOW, thresholdDays: THRESHOLD });
    assert.ok(before.population >= 3, "control: the .ts file carries reported, exempt and expired rows");
    assert.equal(before.reported.length, 1);
    assert.equal(before.exempt.length, 1);
    assert.equal(before.alreadyExpired.length, 1);
    const onlyTs = (rows: Row[]) => rows.filter((r) => r.file === "test/a.test.ts");
    assert.deepEqual(onlyTs(after.reported), before.reported);
    assert.deepEqual(onlyTs(after.exempt), before.exempt);
    assert.deepEqual(onlyTs(after.alreadyExpired), before.alreadyExpired);
    assert.equal(after.populationByFile["test/a.test.ts"], before.populationByFile["test/a.test.ts"]);

    // And through main: an injected execFile world lists no JSON, so its call list and report are unchanged.
    const calls: string[] = [];
    const out: string[] = [];
    await main({
      execFile: (cmd: string, args: string[]) => {
        calls.push(`${cmd} ${args[0]}`);
        return cmd === "git" ? (args[0] === "ls-files" ? "test/a.test.ts\n" : "deadbeef\n") : JSON.stringify({ staleDays: THRESHOLD });
      },
      readFile: t.read,
      now: () => NOW,
      log: (m: string) => out.push(m),
      assertAged: () => undefined,
      assertComplete: () => undefined,
      recordedPopulationByFile: {},
    });
    assert.equal(calls.filter((c) => c === "git ls-files").length, 1, "one listing call, as before");
    assert.doesNotMatch(out.join("\n"), /pulls\.json/, "the JSON file is never listed in an injected-execFile world");
  } finally {
    t.done();
  }
});

test("W1-T15755 criterion 5: the recorded population ratchet still refuses a dropped fixture file", () => {
  const t = tree({ [JSON_FILE]: jsonRows([at(-20 * DAY)]), "test/fixtures/gone.json": jsonRows([]) });
  try {
    const recorded = { [JSON_FILE]: 1, "test/fixtures/gone.json": 1 };
    const result = censusExpiringFixtures({ files: [JSON_FILE, "test/fixtures/gone.json"], readFile: t.read, now: NOW, thresholdDays: THRESHOLD });
    assert.deepEqual(refusePopulationDrop(result.populationByFile, recorded), [
      { file: "test/fixtures/gone.json", current: 0, recorded: 1, missing: 1 },
    ].map((d) => ({ ...d })), "the stampless file dropped below its recorded count");
    assert.deepEqual(refusePopulationDrop({}, recorded).map((d) => d.file), ["test/fixtures/gone.json", JSON_FILE].sort(), "a file absent from the scan is refused");
  } finally {
    t.done();
  }
});

test("W1-T15755 criterion 1: the default listing really shells out to git and names tracked fixture JSON only", () => {
  const repo = gitRepo({ kind: "w1-t15755" });
  try {
    const files = {
      "test/fixtures/a.json": "{}",
      "test/fixtures/nested/b.json": "{}",
      "test/fixtures/untracked.json": "{}",
      "test/fixtures/c.txt": "x",
      "test/other/d.json": "{}",
    };
    for (const [path, body] of Object.entries(files)) {
      mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
      writeFileSync(join(repo.dir, path), body);
    }
    repo.git("add", "test/fixtures/a.json", "test/fixtures/nested/b.json", "test/fixtures/c.txt", "test/other/d.json");
    const listed = listTrackedFixtureJson((cmd, args, opts) => execFileSync(cmd, args, { ...opts, cwd: repo.dir } as never) as unknown as string);
    assert.deepEqual(listed.sort(), ["test/fixtures/a.json", "test/fixtures/nested/b.json"]);
  } finally {
    repo.cleanup();
  }
});
