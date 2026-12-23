// test/plan/joining-the-two-plans-no-longer-reads-them-back-through-the-yaml-parser.test.ts
//
// MEASURED 2026-12-22 (Node 24.24.0, the real plans: 5,621 core and 3,250 ops tasks): composeSecondaryPlan writes each plan
// out with JSON.stringify and reads the text back to check it. Read as YAML that took 6.1 s and a 1,912 MB peak, on the
// daemon's main thread and at every run child's start; read as JSON it takes 0.8 s and 721 MB.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { parse as parseYaml } from "yaml";

import { loadPlan, loadPlanFromYaml, parseTasksFromJson, parseTasksFromYaml, PlanError, type Plan } from "#src/lib/plan.js";
import { composeSecondaryPlan, snapshotParseCount } from "#src/lib/task-lookup.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

function plan(prefix: string, count: number): Plan {
  const rows = Array.from({ length: count }, (_, i) =>
    `- id: ${prefix}${i + 1}\n  title: "${prefix} task ${i + 1}: a title, with \\"quotes\\" and a \\u2028 separator"\n  repo: remudero\n  type: implement\n  status: queued\n` +
    `  files: [src/a.ts, src/b.ts]\n  rationale: |\n    ${"why this matters. ".repeat(20)}\n    a second line\n`);
  return loadPlanFromYaml(rows.join(""), `${prefix} plan`);
}

/** CPU this thread spends in `run`, so other test files on the machine do not count. */
function cpuMs(run: () => void): number {
  const before = process.threadCpuUsage();
  run();
  const spent = process.threadCpuUsage(before);
  return (spent.user + spent.system) / 1000;
}

test("W1-T17786 criterion 1: joining two unseen plans costs less than half of one YAML read of the same text", () => {
  const primary = plan("W1-Y", 1500);
  const secondary = plan("OPS-Y", 1500);
  const yaml = cpuMs(() => {
    for (const side of [primary, secondary]) assert.equal(parseTasksFromYaml(JSON.stringify(side.tasks), "the old read").length, 1500);
  });
  const parses = snapshotParseCount();
  let outcome: string | undefined;
  const joined = cpuMs(() => { outcome = composeSecondaryPlan(primary, secondary).outcome; });
  assert.equal(outcome, "ok");
  assert.equal(snapshotParseCount() - parses, 2, "both plans were still read back and checked");
  assert.ok(joined < yaml / 2, `the join took ${joined.toFixed(0)} ms of CPU and the YAML read alone ${yaml.toFixed(0)} ms`);
});

test("W1-T17786 criterion 2: both readers return the same tasks for this repository's whole plan", () => {
  const text = JSON.stringify(loadPlan(join(REPO_ROOT, "plan", "tasks.yaml")).tasks);
  assert.deepStrictEqual(parseTasksFromJson(text, "core plan"), parseTasksFromYaml(text, "core plan"));
});

test("W1-T17786 criterion 3: the JSON read refuses every task the YAML read refuses, for the same reason", () => {
  const good = plan("W1-Z", 2).tasks;
  const cases: Record<string, unknown> = {
    "a risk outside the list": [{ ...good[0], risk: "huge" }],
    "a status outside the list": [{ ...good[0], status: "someday" }],
    "a type outside the list": [{ ...good[0], type: "chore" }],
    "no title": [{ ...good[0], title: undefined }],
    "a date that is not one": [{ ...good[0], not_before: "tomorrow-ish" }],
    "a precondition that is not a read": [{ ...good[0], precondition: { read: ["rm", "-rf"], expect: "x" } }],
    "one id twice": [good[0], good[0]],
    "an entry that is not a mapping": ["W1-Z1"],
    "no list": { tasks: good },
  };
  for (const [name, tasks] of Object.entries(cases)) {
    const text = JSON.stringify(tasks);
    const reasonOf = (read: () => unknown): string => {
      try { read(); } catch (error) { assert.ok(error instanceof PlanError, name); return error.message; }
      return "accepted";
    };
    const refusal = reasonOf(() => parseTasksFromYaml(text, "check"));
    assert.notEqual(refusal, "accepted", name);
    assert.equal(reasonOf(() => parseTasksFromJson(text, "check")), refusal, name);
  }
  assert.throws(() => parseTasksFromJson("- id: W1-Z1", "check"), /plan is not valid JSON \(check\)/);
});

test("W1-T17786 criterion 4: both readers agree on every value a YAML reader could take differently", () => {
  const odd = {
    dates: ["2026-12-22", "2026-12-22T00:00:00Z", "12:30:45"],
    numbers: ["1", "0x1F", "0o17", "1e3", ".inf", "1_000", "+1", "-0"],
    booleans: ["true", "yes", "no", "off", "null", "~", ""],
    markers: ["- a", "? b", ": c", "# d", "&e", "*f", "!g", "%h", "@i", "`j", "{k", "[l", "<<", "---", "...", "|", "> "],
    lines: "a\nb\n\n  c\n\r\nd\te\u0085f\u2028g\u2029\ufeff\u00a0",
    controls: "\u0000\u0001\u001f\u007f\u009f",
    text: "\ud800 alone, \u{1f600} paired, \\n \\\\ \" '",
    long: ["x ".repeat(100_000), "y".repeat(200_000)],
    values: { minus: -0, large: 1.5e300, beyond: 12345678901234567890, fraction: 0.1, yes: true, none: null },
    keys: { "a\nb": 1, "": 2, "1": 3, true: 4, null: 5, "<<": { merged: 6 }, ["k".repeat(1100)]: 7 },
    ...JSON.parse('{"__proto__": {"own": 1}, "constructor": "x"}') as Record<string, unknown>,
  };
  Object.defineProperty(odd, "__proto__", { value: { own: 1 }, enumerable: true, configurable: true, writable: true });
  const text = JSON.stringify([odd]);
  assert.match(text, /"__proto__":\{"own":1\}/, "the key itself is in the text");
  assert.deepStrictEqual(JSON.parse(text), parseYaml(text, { logLevel: "silent" }));

  const base = plan("W1-Q", 1).tasks[0]!;
  const tasks = [...odd.dates, ...odd.numbers, ...odd.booleans.filter(Boolean), ...odd.markers, odd.lines, odd.controls, odd.text, ...odd.long]
    .map((value, i) => ({ ...base, id: `W1-Q${i + 1}`, title: value, goal: value, rationale: value, files: [value], origin: value }));
  const asked = JSON.stringify(tasks);
  assert.deepStrictEqual(parseTasksFromJson(asked, "odd"), parseTasksFromYaml(asked, "odd"));
  // A key given twice is the one text the readers differ on, and JSON.stringify never writes it.
  assert.throws(() => parseYaml('{"a":1,"a":2}'), /unique/);
});
