/**
 * W1-T17982: the call-site rule accepted only a pattern with an open paren. A React component is reached by rendering it,
 * so a product's planner had no honest proof to write for a new .tsx module (wreckterra#127, 2026-12-22).
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Task } from "#src/lib/plan.js";
import { relintGuidanceLines } from "#src/lib/relint.js";
import { callSiteViolations } from "#src/lib/task-linter.js";

const NEW_MODULE = "src/game/WorldDrive.tsx";
const task = (proof: string): Task => ({
  id: "WRECK-T26", title: "a drive into the next square", repo: "wreckterra", depends_on: [], type: "implement", verify: "auto",
  files: [NEW_MODULE, "src/App.tsx"], acceptance: [{ claim: "the app reaches the new module", proof }],
} as never);
const moduleExists = (path: string): boolean => path !== NEW_MODULE;
const found = (proof: string, addedExports?: Array<{ path: string; symbol: string }>): number =>
  callSiteViolations(task(proof), { moduleExists: addedExports ? () => true : moduleExists, addedExports }).length;

test("W1-T17982: a component rendered in an existing file is a call site", () => {
  assert.equal(found("grep: <WorldDrive in src/App.tsx"), 0, "a rendered component is reached");
  assert.equal(found("grep: WorldDrive( in src/App.tsx"), 0, "a call still counts");
  const added = [{ path: "src/App.tsx", symbol: "Hud" }];
  assert.equal(found("grep: <Hud in src/Screen.tsx", added), 0, "a new exported component is reached the same way");
  assert.equal(found("grep: <HudFrame in src/Screen.tsx", added), 1, "another component's name does not cover it");
});

test("W1-T17982 invariant: a bare name or a type argument is still no call site", () => {
  for (const proof of ["grep: WorldDrive in src/App.tsx", "grep: useRef<WorldDrive in src/App.tsx", "grep: <main in src/App.tsx",
    "grep: <WorldDrive in src/app.ts", `grep: <WorldDrive in ${NEW_MODULE}`, "grep: <WorldDrive in tests/App.test.tsx"]) {
    assert.equal(found(proof), 1, proof);
  }
});

test("W1-T17982: the finding and the redraft advice both name the rendered form", () => {
  const [violation] = callSiteViolations(task("grep: WorldDrive in src/App.tsx"), { moduleExists });
  assert.match(violation!.message, /grep: <Component in <the \.tsx file that renders it>/);
  assert.match(relintGuidanceLines([violation!]).join("\n"), /reached by rendering it/);
});
