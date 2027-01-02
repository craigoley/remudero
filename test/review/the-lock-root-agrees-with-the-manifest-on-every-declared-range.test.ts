import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Ranges = Record<string, string>;
interface Manifest { dependencies?: Ranges; devDependencies?: Ranges }
interface Lock { packages: Record<string, Manifest & { version?: string }> }

const manifest = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as Manifest;
const lock = JSON.parse(readFileSync(join(REPO_ROOT, "package-lock.json"), "utf8")) as Lock;
const root = lock.packages[""];
const SECTIONS = ["dependencies", "devDependencies"] as const;
const BABEL = ["@babel/parser", "@babel/types"];

test("W1-T20763 criterion 1: every declared root range matches the lock root range in the same section", () => {
  const drift: string[] = [];
  for (const section of SECTIONS) {
    for (const [name, range] of Object.entries(manifest[section] ?? {})) {
      const locked = root[section]?.[name];
      if (locked !== range) drift.push(`${section} ${name}: manifest ${range}, lock root ${String(locked)}`);
    }
  }
  assert.deepEqual(drift, []);
});

test("W1-T20763 criterion 2: the lock root records the manifest @babel ranges", () => {
  assert.equal(root.devDependencies?.["@babel/parser"], "^7.29.8");
  assert.equal(root.devDependencies?.["@babel/types"], "^7.29.8");
});

test("W1-T20763 criterion 3: the resolved @babel/parser and @babel/types versions are unchanged", () => {
  assert.equal(lock.packages["node_modules/@babel/parser"].version, "7.29.21");
  assert.equal(lock.packages["node_modules/@babel/types"].version, "7.29.20");
});

test("W1-T20763 criterion 4: every root range outside the @babel pair is unchanged", () => {
  // The manifest is the declared intent; outside the pair the lock root must still hold exactly its range.
  for (const section of SECTIONS) {
    const names = Object.keys(manifest[section] ?? {}).filter((n) => !BABEL.includes(n));
    assert.ok(names.length > 0, `${section} has ranges outside the @babel pair`);
    for (const name of names) assert.equal(root[section]?.[name], manifest[section]?.[name], `${section} ${name}`);
  }
  assert.equal(root.devDependencies?.["@axe-core/playwright"], "^4.14.1");
});

test("W1-T20763 criterion 5: package.json still declares the @babel pair at ^7.29.8", () => {
  assert.equal(manifest.devDependencies?.["@babel/parser"], "^7.29.8");
  assert.equal(manifest.devDependencies?.["@babel/types"], "^7.29.8");
});
