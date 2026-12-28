import assert from "node:assert/strict";
import { mkdirSync, readFileSync, realpathSync, renameSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { mountTableStub, mountedGcFixture, runBeat, type Beat } from "#test/helpers/fleet-heartbeat-harness.js";
import { gitRepo } from "#test/helpers/git-repo.js";

function field(beat: Beat, key: string): string {
  assert.equal(beat.status, 0, beat.stderr);
  const line = beat.published.split("\n").find((row) => row.startsWith(key + "="));
  assert.ok(line, `missing ${key} in published beat`);
  return line.slice(key.length + 1);
}

function treeRows(beat: Beat, path: string): string[] {
  assert.equal(beat.status, 0, beat.stderr);
  const canonical = realpathSync(path);
  return beat.published.split("\n").filter((line) =>
    line.startsWith("gc_tree_") && line.slice(line.indexOf("=") + 1).startsWith(canonical + " mounters="));
}

function treeRow(beat: Beat, path: string): string {
  const rows = treeRows(beat, path);
  assert.equal(rows.length, 1, `expected exactly one GC row for ${path}, got ${rows.length}`);
  return rows[0];
}

test("W1-T10751: the beat judges gc on the trees the containers mount, not its own checkout", (t) => {
  const { tree, repos, opts, mounts } = mountedGcFixture(t);
  const reason = "error: failed to write packed objects";
  writeFileSync(join(tree.dir, ".git/gc.log"), reason + "\nsecond line\n");
  const managed = gitRepo({ scope: t });
  const managedPath = join(repos, "managed");
  renameSync(managed.dir, managedPath);
  const serve = gitRepo({ scope: t });

  const beat = runBeat({
    ...opts,
    dockerStub: mountTableStub({
      ...mounts,
      "remudero-serve": [
        [serve.dir, "/home/node/Remudero/remudero"],
        [repos, "/home/node/Remudero/repos"],
      ],
      "unregistered-daemon": [[tree.dir, "/home/node/Remudero/remudero"]],
    }),
  });
  assert.match(treeRow(beat, tree.dir), /mounters=remudero-daemon verdict=first-seen source=docker gc_log=present /);
  assert.ok(treeRow(beat, tree.dir).endsWith(`gc_log_reason=${reason}`));
  assert.match(treeRow(beat, managedPath), /mounters=remudero-daemon,remudero-serve verdict=ok source=docker /);
  assert.match(treeRow(beat, serve.dir), /mounters=remudero-serve verdict=ok source=docker /);
  assert.ok(!beat.published.split("\n").some((line) => line.startsWith("gc_tree_") && line.includes(field(beat, "install_dir"))));
  assert.equal(field(beat, "gc_verdict"), `first-seen — ${realpathSync(tree.dir)}`);
  assert.equal(field(beat, "gc_disabled_reason"), reason);
  const mountsReads = beat.dockerCalls.filter((args) => args[0] === "inspect" && args.at(-1)?.includes(".Mounts"));
  assert.ok(mountsReads.some((args) => args[1] === "remudero-serve"));
  for (const args of mountsReads) assert.doesNotMatch(args.at(-1)!, /\.(Env|Cmd|Args)\b/);
});

test("W1-T10751: a leftover or a gc log is unhealthy only once a later beat finds it unchanged", (t) => {
  const { tree, opts } = mountedGcFixture(t);
  const rels = ["objects/maintenance.lock", "gc.pid", "gc.log.lock", "objects/pack/tmp_pack_X",
    "objects/pack/tmp_idx_X", "refs/remotes/origin/run-x.lock", "logs/refs/remotes/origin/run-x.lock"];
  const paths = rels.map((rel) => join(tree.dir, ".git", rel));
  for (const path of paths) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "held\n");
    utimesSync(path, 1_700_000_000, 1_700_000_000);
  }

  const first = treeRow(runBeat(opts), tree.dir);
  assert.match(first, /verdict=first-seen .*persistent=none /);
  for (const rel of rels) assert.ok(first.includes(`${rel}@1700000000000000000`), first);

  const second = treeRow(runBeat(opts), tree.dir);
  assert.match(second, /verdict=UNHEALTHY /);
  assert.equal(second.split("=", 1)[0], first.split("=", 1)[0]);
  for (const rel of rels) assert.ok(second.split("persistent=")[1].split(" ")[0].split(",").includes(rel), second);

  for (const path of paths) utimesSync(path, 1_700_000_001, 1_700_000_001);
  const live = treeRow(runBeat(opts), tree.dir);
  assert.match(live, /verdict=first-seen .*persistent=none /);
  for (const path of paths) assert.equal(readFileSync(path, "utf8"), "held\n");
});

test("W1-T10751: the loose trend counts only beside a persistent marker, with no size threshold", (t) => {
  const { tree, root, opts } = mountedGcFixture(t);
  const blob = join(root, "blob");
  function grow(text: string) {
    writeFileSync(blob, text);
    tree.git("hash-object", "-w", blob);
  }

  const first = treeRow(runBeat(opts), tree.dir);
  assert.match(first, /verdict=ok .*loose_count_delta=unknown loose_bytes_delta=unknown/);
  grow("first loose object");
  const growth = treeRow(runBeat(opts), tree.dir);
  assert.match(growth, /verdict=ok .*persistent=none .*loose_count_delta=1 loose_bytes_delta=[1-9][0-9]*/);

  const gcLog = join(tree.dir, ".git/gc.log");
  writeFileSync(gcLog, "git could not repack\n");
  const seen = treeRow(runBeat(opts), tree.dir);
  assert.match(seen, /verdict=first-seen .*gc_log=present .*persistent=none /);
  writeFileSync(gcLog, "git still could not repack\n");
  grow("second loose object");
  const stalled = runBeat(opts);
  assert.match(treeRow(stalled, tree.dir), /verdict=UNHEALTHY .*persistent=gc\.log loose_count=\d+ loose_bytes=\d+ loose_count_delta=1 loose_bytes_delta=[1-9][0-9]*/);
  assert.equal(field(stalled, "gc_verdict"), `UNHEALTHY — ${realpathSync(tree.dir)}`);
  assert.equal(field(stalled, "gc_disabled_reason"), "git still could not repack");
  assert.equal(readFileSync(gcLog, "utf8"), "git still could not repack\n");
});

test("W1-T10751: an unreadable mount or tree reads unknown, never ok", (t) => {
  const { tree, root, opts } = mountedGcFixture(t);
  const scratch = join(root, "scratch");
  const planned = join(scratch, "rmd", basename(root));
  mkdirSync(join(planned, "repos"), { recursive: true });
  symlinkSync(tree.dir, join(planned, "remudero"));
  symlinkSync(tree.dir, join(root, "remudero"));
  mkdirSync(join(root, "repos"));
  const mountTable = join(root, "mounts");
  writeFileSync(mountTable, `device ${scratch} ext4 rw 0 0\n`);
  const env = {
    ...opts.env,
    RMD_SCRATCH_ROOT: scratch,
    RMD_SCRATCH: "on",
    RMD_SCRATCH_CHECKOUTS: "on",
    RMD_SCRATCH_MOUNTS_FILE: mountTable,
  };
  const fallback = {
    ...opts,
    dockerStub: "if [ \"$1\" = ps ]; then printf 'core-id remudero-daemon\\n'; else exit 1; fi",
    env,
  };
  assert.match(treeRow(runBeat(fallback), tree.dir), /verdict=unknown source=scratch-plan .*reason=live mount unavailable/);

  // A regular file in place of objects makes directory reads fail even as root.
  renameSync(join(tree.dir, ".git/objects"), join(tree.dir, ".git/saved-objects"));
  writeFileSync(join(tree.dir, ".git/objects"), "");
  const broken = runBeat(fallback);
  assert.match(treeRow(broken, tree.dir), /verdict=unknown source=scratch-plan reason=ENOTDIR/);
  assert.match(field(broken, "gc_verdict"), /^unknown — /);
  const literal = runBeat({ ...fallback, env: { ...env, RMD_SCRATCH: "off" } });
  assert.match(treeRow(literal, tree.dir), /verdict=unknown source=state-dir reason=ENOTDIR/);
  const live = runBeat(opts);
  assert.match(treeRow(live, tree.dir), /verdict=unknown source=docker reason=ENOTDIR/);
});
