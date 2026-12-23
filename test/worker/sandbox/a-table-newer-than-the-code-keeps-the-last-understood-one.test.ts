/** W1-T17914: a running process keeps the last routing table its code understood when a newer one holds an unknown rule. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { loadMounts, MountsError, mountsPath, type Mounts } from "#src/lib/mounts.js";
import { captureConsoleError } from "#test/helpers/captured-console.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const COMMITTED = readFileSync(mountsPath(REPO_ROOT), "utf8");

/** The committed table after one edit that must find its line. */
function edited(from: string | RegExp, to: string, text = COMMITTED): string {
  const next = text.replace(from, to);
  assert.notEqual(next, text, "the positive control: the edit found its line");
  return next;
}
const withTurns = (turns: number, text = COMMITTED) => edited(/^(architect:\n(?: {2}.*\n)*? {2}max_turns: )\d+/m, `$1${turns}`, text);
const withCapabilityRule = (text = COMMITTED) => edited(/^capabilities:\n/m, "capabilities:\n  invented_rule: { balanced: held }\n", text);
const withTopLevelRule = (text = COMMITTED) => `${text}\ninvented_section: { a: 1 }\n`;

/** A temporary install root, with its table's path, a writer and a loader that collects the rows it prints. */
function install(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rmd-w1-t17914-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = mountsPath(root);
  const rows: Array<Record<string, unknown>> = [];
  const write = (text: string, at = path): void => {
    mkdirSync(dirname(at), { recursive: true });
    writeFileSync(at, text);
  };
  const load = (at = path, opts: Parameters<typeof loadMounts>[1] = {}): Mounts => {
    const captured = captureConsoleError();
    try {
      return loadMounts(at, opts, root);
    } finally {
      captured.restore();
      rows.push(...captured.lines.map((line) => JSON.parse(line) as Record<string, unknown>));
    }
  };
  return { root, path, rows, write, load };
}

test("a table with a rule this code does not know keeps the last understood table and says so once", (t) => {
  const { path, rows, write, load } = install(t);
  write(withTurns(311));
  const understood = load();
  assert.equal(understood.architect.maxTurns, 311);

  write(withTurns(322, withCapabilityRule()));
  assert.deepEqual(load(), understood, "the earlier routes stay in force");
  load().architect.maxTurns = 1;
  assert.deepEqual(load(), understood, "a caller that edits its copy does not change the remembered table");
  assert.deepEqual(rows, [{ event: "mounts.newer_than_code", path, keys: ["capabilities.invented_rule"], kept: true }]);

  write(withTurns(333, withTopLevelRule(withCapabilityRule())));
  assert.deepEqual(load(), understood, "a newer unknown table never becomes the remembered one");
  assert.deepEqual(rows[1], { event: "mounts.newer_than_code", path, keys: ["capabilities.invented_rule", "invented_section"], kept: true });
  assert.equal(rows.length, 2, "another set of unknown keys is another row");

  write(withTurns(344));
  assert.equal(load().architect.maxTurns, 344, "an understood table takes effect again");
  assert.equal(rows.length, 2);
});

test("a first table with an unknown rule still loads and is reported", (t) => {
  const { path, rows, write, load } = install(t);
  write(withTurns(322, withTopLevelRule()));
  assert.equal(load().architect.maxTurns, 322);
  write(withTurns(323, withTopLevelRule()));
  assert.equal(load().architect.maxTurns, 323, "a table with an unknown rule is never remembered");
  assert.deepEqual(rows, [{ event: "mounts.newer_than_code", path, keys: ["invented_section"], kept: false }]);
});

test("the committed mounts table holds no rule the loader does not know", (t) => {
  const { rows, write, load } = install(t);
  write(COMMITTED);
  load();
  assert.deepEqual(rows, [], "teach src/lib/mounts.ts the new rule in the change that adds it to the table");
  write(edited(/^ {2}cash:$/m, "  openweight:"));
  assert.ok(load().capabilities?.cash, "the deprecated spelling is a known key too");
  assert.deepEqual(rows, []);
  write(withTopLevelRule());
  load();
  assert.equal(rows.length, 1, "the positive control: an unknown rule is seen");
});

test("a changed table with only known rules takes effect at the next read", (t) => {
  const { rows, write, load } = install(t);
  write(withTurns(311));
  assert.equal(load().architect.maxTurns, 311);
  write(withTurns(322));
  assert.equal(load().architect.maxTurns, 322);
  assert.deepEqual(rows, []);
});

test("an install root reached through a symlink still keeps the understood table", (t) => {
  const { root, path, rows, write, load } = install(t);
  const link = `${root}-link`;
  symlinkSync(root, link);
  t.after(() => rmSync(link, { force: true }));
  write(withTurns(311));
  assert.equal(load(mountsPath(link)).architect.maxTurns, 311);
  write(withTurns(322, withCapabilityRule()));
  assert.equal(load(mountsPath(link)).architect.maxTurns, 311);
  assert.equal(load(path).architect.maxTurns, 311, "both spellings name one table");
  assert.deepEqual(rows, [{ event: "mounts.newer_than_code", path: mountsPath(link), keys: ["capabilities.invented_rule"], kept: true }]);
});

test("a running tree with no table of its own does not stop another table from loading", (t) => {
  const { root, path, write } = install(t);
  write(withTurns(311));
  assert.equal(loadMounts(path, {}, join(root, "no-table")).architect.maxTurns, 311);
});

test("a table outside the install root is read as it is and never remembered", (t) => {
  const { root, path, rows, write, load } = install(t);
  write(withTurns(311));
  load();
  const elsewhere = mkdtempSync(join(tmpdir(), "rmd-w1-t17914-worker-"));
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
  // The second checkout sits inside the install root, as a linked worktree can. It is as short-lived as the first.
  for (const [i, worker] of [mountsPath(elsewhere), mountsPath(join(root, "worktrees", "worker"))].entries()) {
    write(withTurns(320 + i), worker);
    assert.equal(load(worker).architect.maxTurns, 320 + i);
    write(withTurns(330 + i, withCapabilityRule()), worker);
    assert.equal(load(worker).architect.maxTurns, 330 + i, "neither its own earlier table nor the install root's is used");
    assert.deepEqual(rows[i], { event: "mounts.newer_than_code", path: worker, keys: ["capabilities.invented_rule"], kept: false });
  }
  assert.equal(load(path).architect.maxTurns, 311);
});

test("a table this code refuses is refused as before, also beside an unknown rule", (t) => {
  const { rows, write, load } = install(t);
  write(withTurns(311));
  load();
  write(withTurns(0, withCapabilityRule()));
  assert.throws(() => load(), MountsError);
  write("architect: [");
  assert.throws(() => load(), /not valid YAML/);
  write(withCapabilityRule());
  assert.equal(load().architect.maxTurns, 311, "a refused table is not remembered");
  assert.throws(() => load(undefined, { thinkingDefault: "absent" }), MountsError, "each caller's own options still apply");
  assert.equal(rows.length, 1);
});
