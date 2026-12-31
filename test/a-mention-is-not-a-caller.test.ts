import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { runMeasurementCadenceReport } from "../src/lib/measurement-cadence.js";
import { RMD_TMP_PREFIX } from "../src/lib/tmp.js";

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}adoption-symbol-callers-`));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text, "utf8");
  }
  return root;
}

function unadoptedSymbols(root: string): Set<string> {
  const result = runMeasurementCadenceReport({
    stateDir: join(root, "state"),
    cwd: root,
    checkoutDir: root,
    escalate: false,
    gitLog: () => ({ dump: "", ref: "fixture" }),
    shipDateFor: () => "2026-01-01T00:00:00Z",
  });
  assert.ok(result.adoptionReport, "the real cadence producer must attach an adoption report");
  return new Set(
    result.adoptionReport.findings
      .filter((finding) => finding.shape === "symbol-no-caller")
      .map((finding) => finding.mechanism),
  );
}

function withFindings(files: Record<string, string>, assertion: (findings: Set<string>) => void): void {
  const root = fixture(files);
  try {
    assertion(unadoptedSymbols(root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("W1-T3409: an export named only in JSDoc remains a no-caller finding", () => {
  withFindings(
    {
      "src/lib/comment-only.ts": "export function commentOnly(): void {}\n",
      "src/run-task.ts": "/** {@link commentOnly} is documentation, not a caller. */\n",
    },
    (findings) => assert.ok(findings.has("commentOnly"), "a JSDoc-only identifier must remain a no-caller finding"),
  );
});

test("W1-T3409: a call from an unreachable module remains a no-caller finding", () => {
  withFindings(
    {
      "src/lib/dark-target.ts": "export function darkTarget(): void {}\n",
      "src/lib/dark-region.ts": [
        'import { darkTarget } from "./dark-target.js";',
        "function neverReached(): void { darkTarget(); }",
      ].join("\n"),
      "src/run-task.ts": "export {};\n",
    },
    (findings) => assert.ok(findings.has("darkTarget"), "a call in an unreachable module must remain a no-caller finding"),
  );
});

test("W1-T3409: a reachable imported call clears the no-caller finding", () => {
  withFindings(
    {
      "src/lib/live-target.ts": "export function liveTarget(): void {}\n",
      "src/run-task.ts": ['import { liveTarget } from "./lib/live-target.js";', "liveTarget();"].join("\n"),
    },
    (findings) => assert.ok(!findings.has("liveTarget"), "a reachable module importing and calling the symbol must clear the finding"),
  );
});

test("W1-T19629 criterion 1: confirmed call evidence survives adoption preprocessing", () => {
  const target = "./lib/confirmed.js";
  withFindings(
    {
      "src/lib/confirmed.ts": "export function confirmed(): string { return 'ready'; }\nexport function unused(): void {}\n",
      "src/run-task.ts": [
        `import { confirmed } from ${JSON.stringify(target)};`,
        'console.log(`status: ${confirmed()}`);',
      ].join("\n"),
    },
    (findings) => assert.deepEqual([...findings], ["unused"], "confirmed caller survives adoption preprocessing"),
  );
});

test("W1-T19629 criterion 3: an export named only in JSDoc remains a no-caller finding", () => {
  const target = "./lib/documented.js";
  withFindings(
    {
      "src/lib/documented.ts": "export function documented(): void {}\n",
      "src/run-task.ts": [
        `import { documented } from ${JSON.stringify(target)};`,
        "/** Example: `documented()` */",
        "export {};",
      ].join("\n"),
    },
    (findings) => assert.deepEqual([...findings], ["documented"]),
  );
});

test("W1-T18215 criterion 1: a called imported function used as a nullish fallback clears the no-caller finding", () => {
  withFindings(
    {
      "src/lib/fallbacks.ts": [
        "export function calledFallback(): void {}",
        "export function uncalledFallback(): void {}",
      ].join("\n"),
      "src/run-task.ts": [
        'import { calledFallback as fallback, uncalledFallback } from "./lib/fallbacks.js";',
        "const ignore = (_callback: () => void) => () => {};",
        "export function run(deps: { override?: () => void }): void {",
        "  (deps.override ?? fallback)();",
        "  ignore(deps.override ?? uncalledFallback)();",
        "}",
        "export function runShadowed(uncalledFallback: () => void, override?: () => void): void {",
        "  (override ?? uncalledFallback)();",
        "}",
      ].join("\n"),
    },
    (findings) => assert.deepEqual([...findings], ["uncalledFallback"]),
  );
});

test("an incomplete fallback caller still allows direct-call evidence from the same file", () => {
  withFindings(
    {
      "src/lib/fallbacks.ts": "export function called(): void {}\nexport function pending(): void {}\n",
      "src/run-task.ts": [
        'import { called, pending } from "./lib/fallbacks.js";',
        "called();",
        "(override ?? pending)(",
      ].join("\n"),
    },
    (findings) => assert.deepEqual([...findings], ["pending"]),
  );
});

test("W1-T4441: an exported constant read by a reachable importing module is not reported as symbol-no-caller", () => {
  withFindings(
    {
      "src/lib/limits.ts": "export const USAGE_CACHE_MAX_AGE_MS = 60000;\n",
      "src/run-task.ts": [
        'import { USAGE_CACHE_MAX_AGE_MS } from "./lib/limits.js";',
        "console.log(USAGE_CACHE_MAX_AGE_MS);",
      ].join("\n"),
    },
    (findings) => assert.ok(!findings.has("USAGE_CACHE_MAX_AGE_MS"), "a read reference to an imported constant must clear the finding"),
  );
});

test("W1-T4441: a constant imported but never referenced outside its import clause remains a no-caller finding", () => {
  withFindings(
    {
      "src/lib/unread-limits.ts": "export const NEVER_READ_MS = 1000;\n",
      "src/run-task.ts": ['import { NEVER_READ_MS } from "./lib/unread-limits.js";', "export {};"].join("\n"),
    },
    (findings) => assert.ok(findings.has("NEVER_READ_MS"), "an import with no further reference must remain a no-caller finding"),
  );
});

test("W1-T15749 criterion 1: a plain value constant spread by a reachable importing module is not reported as symbol-no-caller", () => {
  withFindings(
    {
      "src/lib/steps.ts": 'export const SPREAD_STEPS = ["a", "b"];\nexport const MEMBER_ONLY_STEPS = ["c"];\n',
      "src/run-task.ts": [
        'import { SPREAD_STEPS, MEMBER_ONLY_STEPS } from "./lib/steps.js";',
        "const all = [...SPREAD_STEPS];",
        "console.log(all, config.MEMBER_ONLY_STEPS);",
      ].join("\n"),
    },
    (findings) => {
      assert.ok(!findings.has("SPREAD_STEPS"), "a spread of an imported constant is a read and must clear the finding");
      assert.ok(findings.has("MEMBER_ONLY_STEPS"), "a same-named member access is not a read of the import and must remain a finding");
    },
  );
});
