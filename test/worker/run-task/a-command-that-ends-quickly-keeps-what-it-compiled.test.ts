// W1-T19334: tsx writes its cache in the background, so a command that ended in `process.exit` left empty files and the
// next start compiled everything again. The real bin/rmd, copied over a small tree, is started here from its source.
import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const MODULES = 60;
const PRELOAD = "tsx-cache-write-preload.cjs";
/** A variable, so that this file's own text carries no relative import. */
const PART = "./part-";
/** Every module adds one, so the answer proves that each of them was loaded. */
const ANSWER = String(MODULES);

/** A run-task that answers and ends at once, as `rmd deploy-run` and other short verbs do. */
const QUICK = `${Array.from({ length: MODULES }, (_, i) => `import { one as m${i} } from "${PART}${i}.js";`).join("\n")}
const parts: number[] = [${Array.from({ length: MODULES }, (_, i) => `m${i}`).join(", ")}];
process.stdout.write(String(parts.reduce((sum, one) => sum + one, 0)));
process.exit(0);
`;

interface Tree { cache: string; root: string; start(entry?: string, preload?: string): SpawnSyncReturns<string> }

function tree(t: TestContext): Tree {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t19334-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (path: string, text: string): void => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  put("package.json", '{"type":"module"}\n');
  for (let i = 0; i < MODULES; i++) put(`src/part-${i}.ts`, `// ${"a comment that the compiler drops ".repeat(200)}\nexport const one: number = 1; // ${i}\n`);
  for (const dir of ["bin", "scripts", "node_modules", "tmp"]) mkdirSync(join(root, dir));
  copyFileSync(join(REPO_ROOT, "bin", "rmd"), join(root, "bin", "rmd"));
  copyFileSync(join(REPO_ROOT, "scripts", PRELOAD), join(root, "scripts", PRELOAD));
  symlinkSync(join(REPO_ROOT, "node_modules", "tsx"), join(root, "node_modules", "tsx"));
  return {
    root,
    cache: join(root, "tmp", `tsx-${process.getuid?.()}`),
    start: (entry = QUICK, preload) => {
      put("src/run-task.ts", entry);
      if (preload !== undefined) put("fault.cjs", preload);
      return spawnSync("bash", [join(root, "bin", "rmd"), "status"], {
        cwd: root, encoding: "utf8",
        env: {
          PATH: process.env.PATH ?? "", HOME: root, TMPDIR: join(root, "tmp"), NODE_V8_COVERAGE: "",
          ...(preload === undefined ? {} : { NODE_OPTIONS: `--require=${join(root, "fault.cjs")}` }),
        },
      });
    },
  };
}

const entries = (dir: string): Array<{ name: string; text: string; written: number }> =>
  readdirSync(dir).sort().map((name) => ({ name, text: readFileSync(join(dir, name), "utf8"), written: statSync(join(dir, name)).mtimeMs }));

function assertWhole(dir: string): void {
  for (const { name, text } of entries(dir)) {
    assert.match(name, /^\d+-[^-.]+$/, "only finished entries carry an entry's name");
    assert.equal(typeof (JSON.parse(text) as { code?: unknown }).code, "string", name);
  }
}

/** Wraps one function of `fs` for a command started from this fixture's own tree, never for the launcher's helpers. */
const fault = (name: string, body: string): string => `const fs = require("node:fs"), real = fs.${name};
fs.${name} = function (...args) { if (/[\\\\/]tsx-\\d+[\\\\/]/.test(String(args[0]))) { ${body} } return real.apply(this, args); };
`;

test("W1-T19334: a command that ends at once leaves every compiled file whole, and the next start compiles none of them", (t) => {
  const f = tree(t);
  const first = f.start();
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout, ANSWER);
  const kept = entries(f.cache);
  assert.equal(kept.length, MODULES + 1, "one entry for each part and one for the entry point");
  assertWhole(f.cache);

  const second = f.start();
  assert.equal(second.stdout, ANSWER, second.stderr);
  assert.deepEqual(entries(f.cache), kept, "the second start wrote nothing, so it compiled nothing");
});

test("W1-T19334: a command stopped while it saves a compiled file leaves none that a later start would take", (t) => {
  const f = tree(t);
  const killed = f.start(QUICK, fault("renameSync", 'process.kill(process.pid, "SIGKILL");'));
  assert.notEqual(killed.status, 0, "the command was stopped between writing and naming its first entry");
  assert.equal(killed.stdout, "");
  const left = readdirSync(f.cache);
  assert.equal(left.length, 1, "control: the first entry had been written under its other name");
  assert.match(left[0]!, /^\d+-[^-]+$/, "tsx's own clean-up takes what is left after seven days");
  assert.ok(left[0]!.includes("."), "and no start asks for that name");

  const next = f.start();
  assert.equal(next.stdout, ANSWER, next.stderr);
  rmSync(join(f.cache, left[0]!));
  assertWhole(f.cache);
});

test("W1-T19334: a compiled file that cannot be saved never stops the command", (t) => {
  const f = tree(t);
  const full = f.start(QUICK, fault("writeFileSync", 'real.call(this, args[0], "half"); throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });'));
  assert.equal(full.status, 0, full.stderr);
  assert.equal(full.stdout, ANSWER);
  assert.deepEqual(readdirSync(f.cache), [], "the half-written files are gone");
});

test("W1-T19334: other writes, and the programs a command starts, stay as they were", (t) => {
  const f = tree(t);
  const other = f.start(`import { promises } from "node:fs";
await promises.writeFile("plain.txt", "one");
await promises.writeFile("options.txt", "two", { mode: 0o600 });
await promises.writeFile("bytes.bin", new Uint8Array([1, 2, 3]));
process.stdout.write(JSON.stringify(process.execArgv));
`);
  assert.equal(other.status, 0, other.stderr);
  assert.equal(readFileSync(join(f.root, "plain.txt"), "utf8"), "one");
  assert.equal(readFileSync(join(f.root, "options.txt"), "utf8"), "two");
  assert.equal(statSync(join(f.root, "options.txt")).mode & 0o777, 0o600);
  assert.deepEqual([...readFileSync(join(f.root, "bytes.bin"))], [1, 2, 3]);
  const inherited = JSON.parse(other.stdout) as string[];
  assert.equal(inherited.length, 2, "tsx's loader and nothing else");
  assert.equal(inherited[0], "--import");
  assert.match(inherited[1]!, /\/tsx\/dist\/loader\.mjs$/);
});
