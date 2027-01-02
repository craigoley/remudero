import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parse } from "yaml";
// @ts-expect-error The offline Node entry point has no TypeScript declaration.
import { main, observeExternalPayloads, validateObservationReport } from "#scripts/external-payload-observation.mjs";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const script = join(REPO_ROOT, "scripts/external-payload-observation.mjs");
const control = {
  site: "src/control.ts:1:1",
  field: "record.ok",
  form: "??",
  classification: "external",
  evidence: "Labelled positive control for a simulated endpoint response.",
  positive_control: true,
};

function seed(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "rmd-payload-observation-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "src"));
  mkdirSync(join(root, "test/fixtures"), { recursive: true });
  const source = (name: string, contents: string) => writeFileSync(join(root, "src", name), contents);
  source("control.ts", "record.ok ?? false;\n");
  const labels = join(root, "labels.json");
  writeFileSync(labels, JSON.stringify({ labels: [control] }));
  return { root, labels, source };
}

test("W1-T12821: census reports coverage and classifications with a positive control", (t) => {
  const { root, source } = seed(t);
  source("reads.ts", [
    "row?.flags ?? [];",
    "local.value ||= '';",
    "Boolean(row.ready);",
    "!!row['ready'];",
    "row.present && render();",
    "/* 🦆 */ publish((row.title as string) || '');",
    "row[key] ?? '';",
    "// row.fake ?? false",
  ].join("\n"));
  writeFileSync(join(root, "test/example.ts"), "testRow.value ?? {};\n");
  writeFileSync(join(root, "test/fixtures/recorded.json"), '[{"ready":false}]\n');
  const observed = observeExternalPayloads(root, [
    control,
    { site: "src/reads.ts:1:1", field: "row.flags", form: "??", classification: "external",
      evidence: "Simulated list endpoint allows omission and its caller uses an empty collection." },
    { site: "src/reads.ts:2:1", field: "local.value", form: "||=", classification: "internal",
      evidence: "Simulated in-process accumulator." },
  ]);
  assert.equal(observed.census.status, "complete");
  assert.deepEqual(observed.opened, ["src/control.ts", "src/reads.ts", "test/example.ts", "test/fixtures/recorded.json"]);
  assert.equal(observed.census.counts.test.opaque, 1);
  assert.equal(observed.census.counts.test.parsed, 1);
  assert.equal(observed.census.bytes_read, observed.inventory.reduce((total: number, row: [string, number, string]) => total + row[1], 0));
  assert.equal(observed.census.positive_control?.site, control.site);
  assert.deepEqual(observed.census.counts.src.by_class, { external: 1, internal: 1, unresolved: 4 });
  assert.deepEqual(observed.candidates.map(({ site, form, field, fallback }: {
    site: string; form: string; field: string; fallback?: string;
  }) => [site, form, field, fallback]), [
    ["src/reads.ts:1:1", "??", "row.flags", "empty_array"],
    ["src/reads.ts:2:1", "||=", "local.value", "empty_string"],
    ["src/reads.ts:3:1", "Boolean", "row.ready", undefined],
    ["src/reads.ts:4:1", "!!", 'row["ready"]', undefined],
    ["src/reads.ts:5:1", "&&", "row.present", "other"],
    ["src/reads.ts:6:18", "||", "row.title", "empty_string"],
    ["test/example.ts:1:1", "??", "testRow.value", "empty_object"],
  ]);
  assert.equal(observed.census.positive_control?.fallback, "false");
});

test("W1-T12821: census records failed file reads and missing directories", (t) => {
  const { root } = seed(t);
  rmSync(join(root, "test"), { recursive: true });
  const readFile = t.mock.fn((_path: string, _remaining: number) => {
    throw new Error("seeded file read failure");
  });
  const observed = observeExternalPayloads(root, [control], { files: 2, bytes: 100 }, { readFile });

  assert.equal(readFile.mock.callCount(), 1);
  assert.deepEqual(readFile.mock.calls[0].arguments.slice(0, 2), [join(root, "src/control.ts"), 100]);
  assert.equal(observed.census.status, "incomplete");
  assert.equal(observed.census.positive_control, null);
  assert.equal(observed.census.counts.src.files, 0);
  assert.deepEqual(observed.opened, []);
  assert.deepEqual(observed.inventory, []);
  const [fileIssue, directoryIssue] = observed.census.issues;
  assert.deepEqual(fileIssue, { path: "src/control.ts", kind: "unreadable", detail: "Error: seeded file read failure" });
  assert.equal(directoryIssue.path, "test");
  assert.equal(directoryIssue.kind, "unreadable");
  assert.match(directoryIssue.detail, /ENOENT/u);
});

test("W1-T12821: census records bytes opened without treating bounded or malformed files as parsed", (t) => {
  const { root, source } = seed(t);
  const bounded = observeExternalPayloads(root, [control], { files: 2, bytes: 1 });
  assert.equal(bounded.census.status, "incomplete");
  assert.equal(bounded.census.bound_exceeded, true);
  assert.deepEqual(bounded.census.issues[0], {
    path: "src/control.ts", kind: "bound", detail: "byte limit exceeded",
  });
  assert.deepEqual(bounded.opened, ["src/control.ts"]);
  assert.equal(bounded.census.bytes_read, 0);
  assert.deepEqual(bounded.inventory, []);

  source("broken.ts", "const x = ;");
  const malformed = observeExternalPayloads(root, [control]);
  assert.equal(malformed.census.status, "incomplete");
  assert.equal(malformed.census.counts.src.files, 2);
  assert.equal(malformed.census.counts.src.parsed, 1);
  assert.equal(malformed.census.positive_control.site, control.site);
  assert.equal(malformed.census.issues.length, 1);
  const [issue] = malformed.census.issues;
  assert.equal(issue.path, "src/broken.ts");
  assert.equal(issue.kind, "malformed");
  assert.match(issue.detail, /Expression expected/u);
});

test("W1-T12821: CLI main returns exit codes and prints the observation or input error", (t) => {
  const { root, labels, source } = seed(t);
  const args = ["--root", root, "--labels", labels];
  function run(argv: string[]) {
    const output: string[] = [];
    const exit = main(argv, { log: (line: string) => output.push(line) });
    assert.equal(output.length, 1);
    return { exit, ...JSON.parse(output[0]) };
  }

  const complete = run(args);
  assert.equal(complete.exit, 0);
  assert.equal(complete.census.status, "complete");
  assert.equal(complete.census.positive_control.site, control.site);

  writeFileSync(labels, JSON.stringify({ labels: [control], census: complete.census }));
  source("extra.ts", "export {};\n");
  const mismatched = run([...args, "--max-files", "2", "--max-bytes", "100"]);
  assert.equal(mismatched.exit, 2);
  assert.equal(mismatched.census.status, "incomplete");
  assert.deepEqual(mismatched.census.limits, { files: 2, bytes: 100 });
  assert.deepEqual(mismatched.census.issues, [
    { path: root, kind: "inventory", detail: "snapshot differs from the reported inventory" },
  ]);

  writeFileSync(labels, Buffer.alloc(1024 * 1024 + 1));
  for (const [argv, detail] of [
    [["--root", root], "Error: Usage: external-payload-observation.mjs --root DIR --labels YAML [--max-files N] [--max-bytes N]"],
    [args, "Error: label input exceeds byte limit"],
  ] as const) {
    const invalid = run([...argv]);
    assert.equal(invalid.exit, 2);
    assert.deepEqual(invalid.census, { status: "incomplete", issues: [{ kind: "input", detail }] });
  }
});

test("W1-T12821: offline CLI separates incomplete input and exceeded bounds from complete zero", (t) => {
  const { root, labels, source } = seed(t);
  function run(...options: string[]) {
    const child = spawnSync(process.execPath, [script, "--root", root, "--labels", labels, ...options], {
      cwd: root,
      env: { PATH: "", HOME: join(root, "no-home"), NODE_V8_COVERAGE: "" },
      encoding: "utf8",
    });
    assert.ifError(child.error);
    assert.equal(child.stderr, "");
    return { exit: child.status, ...JSON.parse(child.stdout) };
  }
  const zero = run();
  assert.equal(zero.exit, 0);
  assert.equal(zero.census.status, "complete");
  assert.equal(zero.census.counts.src.candidates, 0);
  assert.equal(zero.census.positive_control.site, control.site);

  source("extra.ts", "export {};\n");
  for (const [flag, detail] of [["--max-files", "file limit exceeded"], ["--max-bytes", "byte limit exceeded"]]) {
    const bounded = run(flag, "1");
    assert.equal(bounded.exit, 2);
    assert.equal(bounded.census.status, "incomplete");
    assert.equal(bounded.census.bound_exceeded, true);
    assert.ok(bounded.census.issues.some((issue: { detail: string }) => issue.detail === detail));
    if (flag === "--max-bytes") assert.ok(bounded.census.bytes_read <= 1);
    else assert.equal(bounded.opened.length, 1);
  }

  writeFileSync(labels, JSON.stringify({ labels: [control], census: { inventory_sha256: zero.census.inventory_sha256 } }));
  const mismatched = run();
  assert.equal(mismatched.exit, 2);
  assert.equal(mismatched.census.status, "incomplete");
  assert.deepEqual(mismatched.census.issues.map(({ kind }: { kind: string }) => kind), ["inventory"]);
  writeFileSync(labels, JSON.stringify({ labels: [control] }));

  source("broken.ts", "const x = ;");
  symlinkSync(labels, join(root, "test/outside.ts"));
  const broken = run();
  assert.equal(broken.exit, 2);
  assert.equal(broken.census.status, "incomplete");
  assert.equal(broken.census.bound_exceeded, false);
  assert.deepEqual(broken.census.issues.map(({ path, kind }: { path: string; kind: string }) => [path, kind]), [
    ["src/broken.ts", "malformed"], ["test/outside.ts", "unreadable"],
  ]);
  assert.ok(!broken.opened.includes("test/outside.ts"));
  rmSync(join(root, "test"), { recursive: true });
  source("control.ts", "export {};");
  const partial = run();
  assert.equal(partial.exit, 2);
  assert.equal(partial.census.positive_control, null);
  assert.ok(partial.census.issues.some((issue: { path: string; kind: string }) => issue.path === "test" && issue.kind === "unreadable"));
  writeFileSync(labels, "{invalid");
  assert.equal(run().census.issues[0].kind, "input");
});

test("W1-T20735 criterion 1: checked-in report validates against schema", () => {
  const report = parse(readFileSync(join(REPO_ROOT, "plan/external-payload-observation.yaml"), "utf8"));
  assert.doesNotThrow(() => validateObservationReport(report));
});

test("W1-T12821: report schema preserves per-site evidence and rejects unsupported completeness", (t) => {
  const { root } = seed(t);
  const { census } = observeExternalPayloads(root, [control]);
  const omission = {
    id: "list-mergeability",
    family: "github_rest",
    transport: "Seeded list response",
    reader: "List projection",
    caller: "Detail hydration",
    field: "mergeable",
    location: "src/control.ts:1",
    contract: "conditionally_absent",
    contract_evidence: "The seeded list deliberately omits a detail-only field.",
    outcomes: {
      absent: "Detail hydration owns this field.",
      null: "List ignores null.",
      false: "A detail response retains explicit false.",
      empty: "List ignores empty values.",
      wrong_type: "List ignores invalid values.",
    },
    tests: [{ path: "test/list.test.ts", provenance: "author_written" }],
    missing_signal: { signal: "Unknown until hydrated", consumer: "Conflict triage" },
    evidence_gaps: ["No recorded detail response."],
    disposition: "valid_omission",
  } as const;
  const unavailable = [{ status: "unavailable", gap: "No recording in the seeded tree." }];
  const next = { action: "Collect an approved recording.", files: [], dependencies: ["Reviewed scope"] };
  const report = {
    schema_version: 1,
    source_sha: "a".repeat(40),
    reproduction: "Seeded report for schema validation.",
    labels: [control],
    census,
    cohort: {
      selection: "Seeded legitimate omission.",
      limits: { total: 24, per_family: 6 },
      denominator: {
        reviewed_sites: 1, production_candidates: 0, test_candidates: 0,
        screen_sample: { reviewed: 0, external: 0, internal: 0, unresolved: 0 },
        interpretation: "The omission is a guard outside the syntax census.",
      },
      exclusions: ["Detail responses"],
      uncovered_families: ["graphql", "gh_cli_json", "model_provider"],
      sites: [omission],
    },
    fixtures: {
      github_rest: unavailable, graphql: unavailable, gh_cli_json: unavailable, model_provider: unavailable,
    },
    follow_up_recommendations: {
      recorded_payload_pilots: next, refresh_ownership: next, field_semantics: next,
      caller_signals: next, census_precision: next,
    },
  };
  const validated = validateObservationReport(report);
  assert.deepEqual(validated.cohort.sites, [omission]);
  assert.deepEqual(validated.fixtures, report.fixtures);
  assert.deepEqual(validated.follow_up_recommendations, report.follow_up_recommendations);
  assert.throws(() => validateObservationReport({ ...report, census: { ...census, positive_control: null } }));
  assert.throws(() => validateObservationReport({ ...report, census: { ...census, issues: [{ kind: "bound" }] } }));
  assert.throws(() => validateObservationReport({ ...report, census: { ...census, bytes_read: 0 } }), /unsupported/u);
  assert.throws(() => validateObservationReport({
    ...report, cohort: { ...report.cohort, denominator: { ...report.cohort.denominator, reviewed_sites: 2 } },
  }), /denominators/u);
  const withSites = (sites: unknown[]) => validateObservationReport({ ...report, cohort: { ...report.cohort, sites } });
  assert.throws(() => withSites(Array.from({ length: 7 }, (_, index) => ({ ...omission, id: String(index) }))), /family limits/u);
  assert.throws(() => withSites([{ ...omission, disposition: "hazard" }]), /omission hazard/u);
  assert.throws(() => withSites([{ ...omission, evidence_gaps: [], tests: [] }]), /require an evidence gap/u);
});
