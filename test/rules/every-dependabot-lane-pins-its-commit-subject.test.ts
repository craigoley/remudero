// W1-T16487 — every Dependabot lane pins a lowercase `chore(deps)` subject. A lane that lets Dependabot infer
// its prefix opened core #21938 as "build(deps): Bump node ...", which commitlint refuses as sentence case.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { parse } from "yaml";

import { REPO_ROOT } from "#test/helpers/repo-root.js";

interface Lane {
  "package-ecosystem": string;
  directory?: string;
  directories?: string[];
  "commit-message"?: { prefix?: string; "prefix-development"?: string; include?: string };
}

function lanesWithoutChoreSubject(lanes: Lane[]): string[] {
  return lanes
    .filter((lane) => {
      const m = lane["commit-message"];
      return m?.prefix !== "chore" || m["prefix-development"] !== "chore" || m.include !== "scope";
    })
    .map((lane) => `${lane["package-ecosystem"]} ${lane.directory ?? (lane.directories ?? []).join(",")}`);
}

test("W1-T16487 criterion 1: every Dependabot lane pins commit-message prefix chore with scope", () => {
  const cfg = parse(readFileSync(join(REPO_ROOT, ".github", "dependabot.yml"), "utf8")) as { updates: Lane[] };
  assert.ok(cfg.updates.length >= 3, `the scan must see the lanes, saw ${cfg.updates.length}`);
  assert.deepEqual(lanesWithoutChoreSubject(cfg.updates), [],
    "give the lane `commit-message: {prefix: chore, prefix-development: chore, include: scope}`");
});

test("W1-T16487: a lane with no commit-message block is named", () => {
  assert.deepEqual(lanesWithoutChoreSubject([
    { "package-ecosystem": "docker", directory: "/deploy" },
    { "package-ecosystem": "npm", directories: ["/"], "commit-message": { prefix: "chore", "prefix-development": "chore", include: "scope" } },
  ]), ["docker /deploy"]);
});
