/**
 * W1-T17954 — a fix round writes its census snapshot a batch of files at a time.
 *
 * On 2026-12-22 each fix round peaked at 2.2 GiB while it wrote a 173 MB snapshot: every file came back in one git read,
 * and the whole snapshot was one text in memory. These tests use the production git runners.
 *
 * @not-a-rule-suite: it tests one writer's git reads on fixture repositories and walks no tracked population.
 */
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { gitRepo } from "#test/helpers/git-repo.js";
import { writeFixCensusSnapshot, writeFixCensusSnapshotAsync } from "#test/helpers/run-task-test.js";
import { hostWorktreeGit, hostWorktreeGitAsync } from "#src/lib/worktree-git.js";

const MIB = 1024 * 1024;
/** One batch, as the writer sizes it: git header lines count toward it. */
const BATCH = 8 * MIB;
type GitOptions = Parameters<typeof hostWorktreeGitAsync>[2];

/** Twenty files of 1 MiB, one of 9 MiB (over a batch on its own), small unicode text and an empty file, on main and HEAD. */
function census(t: TestContext) {
  const repo = gitRepo({ scope: t, kind: "census-batches" });
  const files: Record<string, string> = { "src/a-large.ts": "large file line\n".repeat((9 * MIB) / 16), "src/empty.ts": "",
    "scripts/unicode.json": '{"text":"café 🐾 \\u2028 \\"quoted\\""}\n', "scripts/x-baseline.json": '{"x":1}\n' };
  for (let i = 0; i < 20; i++) files[`test/part-${String(i).padStart(2, "0")}.ts`] = `// part ${i} é\n`.padEnd(MIB, "x");
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(repo.dir, dirname(path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  }
  repo.git("add", "--", "src", "scripts", "test");
  repo.git("commit", "--quiet", "-m", "fixture: census tree");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  return { dir: repo.dir, files };
}

test("W1-T17954 criterion 1: no read of the census snapshot holds more than one batch of files", async (t) => {
  const { dir, files } = census(t);
  const reads: Array<{ files: string[]; bytes: number }> = [];
  const git = async (root: string, args: string[], options?: GitOptions) => {
    const out = await hostWorktreeGitAsync(root, args, options);
    if (args[1] === "--batch") reads.push({ files: String(options?.input).trim().split("\n"), bytes: Buffer.byteLength(out, "latin1") });
    return out;
  };
  const path = await writeFixCensusSnapshotAsync(dir, () => {}, git);
  assert.ok(path, "the snapshot is written");
  const total = Object.values(files).reduce((sum, text) => sum + Buffer.byteLength(text), 0);
  assert.ok(total > 3 * BATCH, "control: the tree is several batches");
  assert.ok(reads.reduce((sum, read) => sum + read.bytes, 0) > total, "control: every file was read through git");
  for (const read of reads) {
    assert.ok(read.bytes <= BATCH || read.files.length === 1, `${read.files.length} files, ${read.bytes} bytes in one read`);
  }
  assert.ok(reads.some((read) => read.files.length > 1), "small files share a read");
});

test("W1-T17954 criterion 2: the snapshot's bytes are one JSON text of every file, in order", async (t) => {
  const { dir, files } = census(t);
  const texts = [writeFixCensusSnapshot(dir, () => {}), await writeFixCensusSnapshotAsync(dir, () => {})]
    .map((path) => readFileSync(path!, "utf8"));
  assert.equal(texts[0], texts[1], "both writers give the same bytes");
  const snapshot = JSON.parse(texts[0]!) as Record<string, unknown>;
  assert.ok(JSON.stringify(snapshot) === texts[0], "the file is JSON.stringify's own text");
  assert.deepEqual(Object.keys(snapshot), ["version", "root", "headSha", "mainSha", "mergeBase", "headPaths", "basePaths",
    "listedPaths", "baseBlobs", "mainBlobs", "instrumentSurface", "instrumentExclusions"]);
  const blobs = snapshot.baseBlobs as Record<string, string>;
  assert.deepEqual(Object.keys(blobs), Object.keys(files).sort());
  for (const [path, text] of Object.entries(files)) assert.ok(blobs[path] === text, `${path} has its exact text`);
  assert.deepEqual(snapshot.mainBlobs, { "scripts/x-baseline.json": files["scripts/x-baseline.json"] });
});

test("W1-T17954 criterion 3: a read that fails part-way leaves no snapshot behind and is reported", async (t) => {
  const { dir } = census(t);
  const halfWay = (batches: { n: number }, args: string[]) => args[1] === "--batch" && ++batches.n === 3;
  const outcomes: unknown[] = [];
  const log = (_step: string, extra?: Record<string, unknown>) => { outcomes.push([extra?.outcome, extra?.reason]); };
  const lost = { n: 0 };
  assert.equal(await writeFixCensusSnapshotAsync(dir, log, async (root, args, options) => {
    if (halfWay(lost, args)) throw new Error("git stopped");
    return hostWorktreeGitAsync(root, args, options);
  }), undefined);
  const cut = { n: 0 };
  const sync = ((root: string, args: string[], options?: GitOptions) => {
    const out = hostWorktreeGit(root, args, options as never);
    return halfWay(cut, args) ? out.slice(0, -2) : out;
  }) as typeof hostWorktreeGit;
  assert.equal(writeFixCensusSnapshot(dir, log, sync), undefined);
  assert.deepEqual(outcomes.map((row) => (row as unknown[])[0]), ["unavailable", "unavailable"]);
  assert.match(String((outcomes[0] as unknown[])[1]), /git stopped/);
  assert.match(String((outcomes[1] as unknown[])[1]), /census base blob truncated/);
  assert.deepEqual(readdirSync(join(dir, "state")), [], "no half snapshot is left");
});
