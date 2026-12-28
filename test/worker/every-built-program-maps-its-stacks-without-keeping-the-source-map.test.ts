// W1-T19594: Node parses a bundle's whole source map at the first formatted stack and keeps it: about 300 MiB of serve's heap. The
// daemon alone had the reader that keeps an index instead. scripts/build-child-entries.mjs now puts it first in every bundle.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

interface Builder { buildChildEntries(options: { root: string; entries: { name: string; source: string }[]; workers: string[] }): Promise<unknown>; OUT_DIR: string; workerBundleName(module: string): string }
const { buildChildEntries, OUT_DIR, workerBundleName } = (await import(pathToFileURL(join(REPO_ROOT, "scripts", "build-child-entries.mjs")).href)) as Builder;

const BOOT = ["bundle-stack-map-boot.ts", "bundle-stack-map.ts", "raw-call-sites.ts"];
const REPORT = `
import { SourceMap } from "node:module";
import { queryObjects } from "node:v8";
class Probe { text = new Error("probe").stack ?? ""; }
const early = new Probe().text;
/** The maps Node has parsed and still holds in this thread, and the stack formed as the module loaded. */
export const report = () => ({ parses: queryObjects(SourceMap, { format: "count" }), frame: early.split("\\n")[1] });
`;

const trees: string[] = [];
after(() => { for (const tree of trees) rmSync(tree, { recursive: true, force: true }); });

interface Seen { parses: number; frame: string }
/** Builds a tree with one program and one thread, as production builds them, and runs both with source maps on. */
async function built(withBoot: boolean, flags = ["--enable-source-maps"]): Promise<{ main: Seen; thread: Seen }> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rmd-stack-boot-")));
  trees.push(root);
  const lib = join(root, "src", "lib");
  mkdirSync(lib, { recursive: true });
  writeFileSync(join(root, "package.json"), '{"type":"module"}');
  if (withBoot) for (const name of BOOT) copyFileSync(join(REPO_ROOT, "src", "lib", name), join(lib, name));
  const report = join(lib, "report.ts");
  writeFileSync(report, REPORT);
  writeFileSync(join(lib, "thread.ts"), 'import { parentPort } from "node:worker_threads";\n' +
    `import { report } from ${JSON.stringify(report)};\nparentPort!.postMessage(report());\n`);
  writeFileSync(join(root, "src", "main.ts"), `
import { Worker } from "node:worker_threads";
import { report } from ${JSON.stringify(report)};
const main = report();
const thread = await new Promise((resolve, reject) => {
  new Worker(${JSON.stringify(join(root, OUT_DIR, workerBundleName("src/lib/thread.ts")))}).once("message", resolve).once("error", reject);
});
console.log(JSON.stringify({ main, thread }));
`);
  await buildChildEntries({ root, entries: [{ name: "main", source: "src/main.ts" }], workers: ["src/lib/thread.ts"] });
  // W1-T2732: blank the coverage session var: enrolled, the child's coverage names fixture files gone by report time.
  const env = { ...process.env };
  env.NODE_V8_COVERAGE = undefined;
  return JSON.parse(childProcess.execFileSync(process.execPath, [...flags, join(root, OUT_DIR, "main.mjs")], { cwd: root, encoding: "utf8", env })) as { main: Seen; thread: Seen };
}

test("W1-T19594: a built program and its thread name their source lines and hold no parsed source map", async () => {
  const without = await built(false);
  assert.deepEqual([without.main.parses, without.thread.parses], [1, 1], "control: without the reader, Node parses each bundle's map and keeps it");
  const seen = await built(true);
  assert.deepEqual([seen.main.parses, seen.thread.parses], [0, 0]);
  for (const { frame } of [seen.main, seen.thread]) assert.match(frame, /report\.ts:4:\d+\)$/, "the first stack, formed as the modules load, is mapped already");
  const plain = (text: string): string => text.replace(/\(.*\/src\//, "(src/");
  assert.equal(plain(seen.main.frame), plain(without.main.frame), "the text is what Node writes");
  assert.equal(plain(seen.thread.frame), plain(without.thread.frame));
});

test("W1-T19594: a built program started without source maps keeps the bundle's own positions", async () => {
  const seen = await built(true, []);
  for (const { frame, parses } of [seen.main, seen.thread]) {
    assert.match(frame, /\.mjs:\d+:\d+\)$/);
    assert.equal(parses, 0);
  }
});
