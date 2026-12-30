import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { loadGateProbes } from "#src/lib/gate-gardener.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Entry = { name: string; source: string };
const { buildChildEntries, CHILD_ENTRIES, INSTALLED_PACKAGES = [], OUT_DIR, WORKER_ENTRIES } =
  createRequire(import.meta.url)("#scripts/build-child-entries.mjs") as {
    buildChildEntries(options: { root: string; entries: Entry[]; workers: string[]; outDir: string; layoutDir: string }): Promise<unknown>;
    CHILD_ENTRIES: readonly Entry[];
    INSTALLED_PACKAGES?: readonly string[];
    OUT_DIR: string;
    WORKER_ENTRIES: readonly string[];
  };

const probeTitle = "the gate gardener's probes load where this file runs";

// The bundle test below packs this file and runs this test inside the bundle.
test(probeTitle, async () => {
  const probes = await loadGateProbes(REPO_ROOT);
  assert.equal(typeof probes.ef?.censusExpiringFixtures, "function");
  assert.equal(typeof probes.gm.evaluateGateMonotonic, "function");
});

test("a bundle loads the gate gardener's probes", async (t) => {
  const store = mkdtempSync(join(tmpdir(), "rmd-bundled-probes-"));
  t.after(() => rmSync(store, { recursive: true, force: true }));
  const outDir = join(store, OUT_DIR);
  const source = "test/gardeners/the-bundled-gate-gardener-loads-its-probes.test.ts";
  await buildChildEntries({ root: REPO_ROOT, entries: [{ name: "probes", source }], workers: [], outDir, layoutDir: OUT_DIR });
  for (const pkg of ["@anthropic-ai/claude-agent-sdk", "@swc/core", "playwright", "tsx"]) {
    const link = join(store, "node_modules", pkg);
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(join(REPO_ROOT, "node_modules", pkg), link, "dir");
  }
  for (const path of ["src", "plan", "scripts", "test", "package.json"]) symlinkSync(join(REPO_ROOT, path), join(store, path));
  // An empty TMPDIR: a source tsx already compiled comes from its cache there, and then esbuild never starts.
  const tmp = join(store, "tmp");
  mkdirSync(tmp);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: store, TMPDIR: tmp, NODE_OPTIONS: "", NODE_PATH: "", NODE_V8_COVERAGE: "" };
  delete env.NODE_TEST_CONTEXT;
  const child = spawnSync(process.execPath,
    ["--test", "--test-reporter=spec", `--test-name-pattern=${probeTitle}`, join(outDir, "probes.mjs")],
    { cwd: store, env, encoding: "utf8", timeout: 30_000 });
  const output = child.stdout + child.stderr;
  assert.ifError(child.error);
  assert.equal(child.status, 0, output);
  assert.ok(output.includes(`✔ ${probeTitle}`), output);
});

test("no package packed into a bundle looks for its own place on disk", async () => {
  const esbuild = createRequire(join(REPO_ROOT, "package.json"))("esbuild") as typeof import("esbuild");
  const { metafile } = await esbuild.build({
    absWorkingDir: REPO_ROOT,
    stdin: {
      contents: [...CHILD_ENTRIES.map((entry) => entry.source), ...WORKER_ENTRIES]
        .map((path) => `import ${JSON.stringify(join(REPO_ROOT, path))};`).join("\n"),
      resolveDir: REPO_ROOT,
    },
    bundle: true, platform: "node", format: "esm", metafile: true, write: false, outdir: "/unwritten",
    external: [...INSTALLED_PACKAGES], logLevel: "silent",
  });
  const packed = Object.keys(metafile.inputs).filter((path) => path.includes("node_modules/"));
  assert.ok(packed.some((path) => path.includes("node_modules/yaml/")), "the build packs yaml, so the search below reads real packages");
  assert.deepEqual(packed.filter((path) =>
    /\b__(?:filename|dirname)\b|\bimport\.meta\.(?:dirname|filename|resolve)\b/.test(readFileSync(join(REPO_ROOT, path), "utf8"))), []);
});
