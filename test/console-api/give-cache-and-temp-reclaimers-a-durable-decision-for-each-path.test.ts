import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { age, fixture as cleanupFixture } from "#test/helpers/host-cleanup-fixture.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const cacheScript = join(REPO_ROOT, "deploy/mac/cache-reclaim.py");
const tmpScript = join(REPO_ROOT, "deploy/mac/tmp-reclaim.sh");

function fixture(t: TestContext) {
  const fx = cleanupFixture();
  t.after(() => rmSync(fx.root, { recursive: true, force: true }));
  const bin = join(fx.root, "bin"), journal = join(fx.root, "decisions.tsv");
  const env = {
    ...process.env, HOME: fx.home, TMPDIR: fx.scratch, PATH: `${bin}:${process.env.PATH}`,
    REMUDERO_JANITOR_DECISION_LOG: journal, RMD_RECLAIM_ROOT: fx.scratch,
    RMD_RECLAIM_SESSION_ROOT: join(fx.home, "sessions"), RMD_RECLAIM_REPORT: join(fx.root, "kept"),
    RMD_RECLAIM_TSX_FIND: join(bin, "find-age"),
  };
  const command = (name: string, body: string) =>
    writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  command("ps", "printf '1 /bin/sh\\n'");
  command("lsof", 'case " $* " in *" cwd "*) exit 0 ;; esac; exit 1');
  // Use the fixture's mtime in place of kernel ctime for ordinary temp entries too.
  command("find", `args=(); for arg; do
  if [ "$arg" = -cmin ]; then args+=(-mmin); else args+=("$arg"); fi
done
exec /usr/bin/find "\${args[@]}"`);
  return { ...fx, env, journal, command };
}

function nodeFiles(root: string) {
  const cache = join(root, "node-compile-cache"), version = join(cache, "v24.21.0-arm64-12345678");
  mkdirSync(version, { recursive: true });
  const files = ["01234567", "abcdef12"].map(name => join(version, name));
  for (const file of files) writeFileSync(file, Buffer.from("b2dbdf8a01020304", "hex"));
  return { cache, files };
}

function tsxFiles(root: string) {
  const cache = join(root, `tsx-${process.getuid!()}`);
  mkdirSync(cache);
  return ["a", "b"].map(letter => {
    const file = join(cache, `17920-${letter.repeat(40)}`);
    writeFileSync(file, "compiled");
    age(file, 8);
    return file;
  });
}

function scratchTree(root: string) {
  const path = join(root, "rmd-reclaim-old");
  mkdirSync(path);
  writeFileSync(join(path, "payload"), "disposable scratch");
  age(path, 8);
  return path;
}

function runCache(fx: ReturnType<typeof fixture>, cache: string, probe: string) {
  // Shift the clock only for this process because the filesystem owns ctime.
  return spawnSync("python3", ["-c", `
import os, runpy, sys, time
from pathlib import Path
ns = runpy.run_path(sys.argv[1])
journal = Path(os.environ["REMUDERO_JANITOR_DECISION_LOG"])
now = time.time()
time.time = lambda: now + 8 * 3600
# Model an idle fixture independently of the host's process inventory.
ns["main"].__globals__["inactive"] = lambda *args: None
# The worker sandbox mounts empty read-only .git directories over scratch
# roots. Model an ordinary temp namespace for these private fixture files.
sandbox_markers = {p for parent in Path(sys.argv[2]).parents if (p := parent / ".git").is_mount()
                   and os.statvfs(p).f_flag & os.ST_RDONLY and not any(p.iterdir())}
exists = Path.exists
Path.exists = lambda path: path not in sandbox_markers and exists(path)
${probe}
sys.exit(ns["main"](["--node-compile-cache", sys.argv[2], "--apply"]))
`, cacheScript, cache], { encoding: "utf8", env: fx.env, timeout: 45_000 });
}

function runTemp(fx: ReturnType<typeof fixture>) {
  return spawnSync("/bin/bash", [tmpScript, "--apply"], {
    encoding: "utf8", env: fx.env, timeout: 45_000,
  });
}

test("W1-T19843 criterion 1: each eligible cache path gets its own durable decision before removal", t => {
  const fx = fixture(t);
  const { cache, files } = nodeFiles(fx.scratch);
  const result = runCache(fx, cache, `
seen = set()
sync = os.fsync
rename = os.rename
def flush(fd):
    sync(fd)
    if journal.exists() and os.fstat(fd).st_ino == journal.stat().st_ino:
        seen.update(line.split("\\t")[4] for line in journal.read_text().splitlines() if line)
def stage(src, dst, *args, **kwargs):
    if str(dst).startswith(".rmd-node-cache-stage-"):
        matches = [message for message in seen if message.endswith("/" + src)]
        assert matches == [f"cache-reclaim: decided {Path(sys.argv[2]) / 'v24.21.0-arm64-12345678' / src}"], matches
    return rename(src, dst, *args, **kwargs)
os.fsync, os.rename = flush, stage
`);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /"removedFiles":2/);
  for (const file of files) assert.equal(existsSync(file), false, file);
  const rows = readFileSync(fx.journal, "utf8").trim().split("\n").map(line => line.split("\t"));
  assert.deepEqual(rows.map(row => row.slice(2, 5)).sort(),
    files.map(file => ["decided", "removal_decided", `cache-reclaim: decided ${file}`]).sort());
});

test("W1-T19843 criterion 2: each eligible temp path gets its own durable decision before removal", t => {
  const fx = fixture(t);
  const files = [...tsxFiles(fx.scratch), scratchTree(fx.scratch)];
  const observations = join(fx.root, "before-rm");
  fx.command("rm", `
for entry; do
  case "$entry" in ./*) entry="$PWD/\${entry#./}" ;; esac
  case "$entry" in
    */tsx-*/*|*/rmd-reclaim-old)
      grep -F -- "tmp-reclaim: decided $entry" "$REMUDERO_JANITOR_DECISION_LOG" >> "${observations}" ;;
  esac
done
exec /bin/rm "$@"
`);
  const result = runTemp(fx);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  for (const file of files) assert.equal(existsSync(file), false, result.stdout + result.stderr);
  const rows = readFileSync(observations, "utf8").trim().split("\n").map(line => line.split("\t"));
  assert.deepEqual(rows.map(row => row.slice(2, 5)).sort(),
    files.map(file => ["decided", "removal_decided", `tmp-reclaim: decided ${file}`]).sort());
});

test("W1-T19843 criterion 3: a failed decision receipt still prevents destructive removal", t => {
  const fx = fixture(t);
  const { cache, files } = nodeFiles(fx.scratch);
  const failedFlush = runCache(fx, cache, `
sync = os.fsync
def fail_journal_flush(fd):
    if journal.exists() and os.fstat(fd).st_ino == journal.stat().st_ino:
        raise OSError("fixture journal flush failed")
    sync(fd)
os.fsync = fail_journal_flush
`);
  assert.equal(failedFlush.status, 2, failedFlush.stderr + failedFlush.stdout);
  assert.match(failedFlush.stdout, /decision receipt unavailable.*fixture journal flush failed/);
  for (const file of files) assert.ok(existsSync(file), file);
  assert.match(readFileSync(fx.journal, "utf8"), /removal_decided/, "even an appended row needs a successful flush");

  rmSync(fx.journal);
  mkdirSync(fx.journal);
  const tempFiles = [...tsxFiles(fx.scratch), scratchTree(fx.scratch)];
  const blockedTemp = runTemp(fx);
  assert.equal(blockedTemp.status, 2, blockedTemp.stderr + blockedTemp.stdout);
  for (const file of tempFiles) {
    assert.ok(existsSync(file), file);
    assert.ok(blockedTemp.stdout.includes(`decision receipt unavailable): ${file}`), blockedTemp.stdout);
  }
});
