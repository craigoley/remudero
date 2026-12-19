/**
 * The rebuildable trees under state/ (the reviewer's proof dependency seeds and the deploy slots) are
 * bound from scratch, and the copies they leave on the state disk are emptied only once no running
 * container still reads them. On 2026-12-06 the nightly backup refused, about 1.1 GB short, on a
 * state disk those caches kept filling although snapshotState already left them out of the copy.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { STATE_BACKUP_EXCLUDED_RELPATHS } from "#src/lib/ledger.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { deadHostSwitchEnv } from "#test/setup/no-live-remote.js"; // W1-T14646: host switch seams at dead paths

const LIB = join(REPO_ROOT, "deploy", "scratch-mounts.sh");
const TREES = ["proof-dependency-seeds", "daemon-slots"];

interface Host {
  root: string;
  scratch: string;
  state: string;
  bin: string;
  env: Record<string, string>;
}

/** A throwaway host: a state dir, a mounted scratch root, the switch file, and a stub docker. */
function host(t: { after: (fn: () => void) => void }): Host {
  const root = mkdtempSync(join(tmpdir(), "rmd-state-trees-"));
  t.after(() => {
    spawnSync("chmod", ["-R", "u+w", root]);
    rmSync(root, { recursive: true, force: true });
  });
  const scratch = join(root, "mnt", "scratch");
  const state = join(root, "rmd-state2");
  const bin = join(root, "bin");
  for (const dir of [scratch, join(state, "state"), bin, join(root, "docker")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(root, "mounts"), `/dev/nvme1n1 ${scratch} ext4 rw,noatime 0 0\n`);
  writeFileSync(join(root, "scratch-mounts.on"), "");
  // `docker ps -q` lists docker/<id>.mounts; `docker inspect ... <id>` prints that file. ps.fail fails ps.
  writeFileSync(join(bin, "docker"), `#!/usr/bin/env bash
d="${join(root, "docker")}"
case "$1" in
  ps) [ ! -e "$d/ps.fail" ] || exit 1; for f in "$d"/*.mounts; do [ -e "$f" ] && basename "$f" .mounts; done; exit 0 ;;
  inspect) id="\${@: -1}"; [ -r "$d/$id.mounts" ] || exit 1; cat "$d/$id.mounts"; exit 0 ;;
esac
exit 1
`);
  chmodSync(join(bin, "docker"), 0o755);
  return {
    root, scratch, state, bin,
    env: { ...deadHostSwitchEnv(),
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      RMD_SCRATCH_ROOT: scratch,
      RMD_SCRATCH_MOUNTS_FILE: join(root, "mounts"),
      RMD_SCRATCH_SWITCH: join(root, "scratch-mounts.on"),
    },
  };
}

function bash(h: Host, script: string): { status: number | null; out: string } {
  const r = spawnSync("bash", ["-c", `. "${LIB}"\n${script}`, "t", h.state], { encoding: "utf8", env: { ...process.env, ...h.env } });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

/** A running container binding <source> at the state root, plus each of <trees> from <treeRoot>. */
function container(h: Host, id: string, source: string, trees: string[], treeRoot = join(h.scratch, "rmd", "rmd-state2", "state-trees")): void {
  const rows = [[source, "/home/node/Remudero"], ...trees.map((rel) => [join(treeRoot, rel), `/home/node/Remudero/state/${rel}`])];
  writeFileSync(join(h.root, "docker", `${id}.mounts`), rows.map(([s, d]) => `${s}\t${d}\n`).join(""));
}

/** A copy of each tree on the state disk, with a read-only generation like dependency-seeds.ts writes. */
function staleCopies(h: Host): void {
  for (const rel of TREES) {
    const gen = join(h.state, "state", rel, "gen-1");
    mkdirSync(join(gen, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(gen, "node_modules", "pkg", "index.js"), "x".repeat(4096));
    writeFileSync(join(h.state, "state", rel, ".lock"), "1");
    spawnSync("chmod", ["-R", "a-w", gen]);
  }
}

test("the scratch plan binds each rebuildable state tree from scratch, and only trees the backup already leaves out", (t) => {
  const h = host(t);
  const base = join(h.scratch, "rmd", "rmd-state2");
  const r = bash(h, 'scratch_plan "$1" remudero-daemon; printf "%s\\n" "${SCRATCH_ARGS[@]}"; echo "TREES ${SCRATCH_STATE_TREES}"');
  assert.equal(r.status, 0, r.out);
  const planned = (r.out.match(/^TREES (.*)$/m)?.[1] ?? "").split(" ").filter(Boolean);
  assert.deepEqual(planned, TREES);
  for (const rel of planned) {
    assert.ok(r.out.includes(`${base}/state-trees/${rel}:/home/node/Remudero/state/${rel}\n`), `${rel} is bound from scratch:\n${r.out}`);
    assert.ok(STATE_BACKUP_EXCLUDED_RELPATHS.has(rel), `${rel} moves to a disk a deallocate wipes, so the backup must already leave it out`);
  }
  const prepared = bash(h, 'scratch_plan "$1" remudero-daemon && scratch_prepare && cat "$1/.scratch-mounts"');
  assert.equal(prepared.status, 0, prepared.out);
  for (const rel of planned) {
    assert.ok(existsSync(join(base, "state-trees", rel)), `${rel}'s scratch dir is made`);
    assert.ok(existsSync(join(h.state, "state", rel)), `${rel}'s mount point is made as the fleet user, never by docker as root`);
    assert.ok(prepared.out.includes(join(base, "state-trees", rel)), "the boot-time restore re-creates it after a deallocate");
  }
});

test("a state tree's state-disk copy is emptied once every container binding the root binds the tree from scratch", (t) => {
  const h = host(t);
  staleCopies(h);
  container(h, "daemon1", h.state, TREES);
  container(h, "serve1", h.state, TREES);
  container(h, "other1", join(h.root, "another-state"), []);
  const r = bash(h, 'scratch_retire_state_trees "$1"');
  assert.equal(r.status, 0, r.out);
  for (const rel of TREES) {
    const tree = join(h.state, "state", rel);
    assert.ok(existsSync(tree), `${rel} stays as the mount point`);
    assert.deepEqual(readdirSync(tree), [], `${rel}'s copy, read-only generation included, is gone:\n${r.out}`);
    assert.match(r.out, new RegExp(`emptied ${tree} \\(\\d+ KiB; 2 container\\(s\\) bind it from scratch\\)`));
  }
});

test("a state tree's copy is kept while any container binding the root still reads it, or when no container or docker answers", (t) => {
  const h = host(t);
  staleCopies(h);
  const keptAll = (why: RegExp, out: string) => {
    for (const rel of TREES) {
      assert.ok(readdirSync(join(h.state, "state", rel)).includes("gen-1"), `${rel} kept:\n${out}`);
      assert.match(out, why);
    }
  };
  let r = bash(h, 'scratch_retire_state_trees "$1"');
  keptAll(/no running container binds /, r.out);

  container(h, "daemon1", h.state, TREES);
  container(h, "adhoc1", h.state, []);
  r = bash(h, 'scratch_retire_state_trees "$1"');
  keptAll(/container adhoc1 still reads state\/\S+ from the state disk/, r.out);

  rmSync(join(h.root, "docker", "adhoc1.mounts"));
  container(h, "stale1", h.state, TREES, join(h.state, "not-scratch"));
  r = bash(h, 'scratch_retire_state_trees "$1"');
  keptAll(/container stale1 still reads/, r.out);

  rmSync(join(h.root, "docker", "stale1.mounts"));
  writeFileSync(join(h.root, "docker", "ps.fail"), "");
  r = bash(h, 'scratch_retire_state_trees "$1"');
  keptAll(/docker ps did not answer; nothing retired/, r.out);
  assert.equal(r.status, 0, "never fails its caller");

  rmSync(join(h.root, "docker", "ps.fail"));
  r = bash(h, 'scratch_retire_state_trees "$1"');
  assert.deepEqual(readdirSync(join(h.state, "state", TREES[0])), [], `positive control: the same copies go once nothing reads them:\n${r.out}`);
});

test("the nightly rung retires the state-disk copies before any snapshot measures free space", () => {
  const text = readFileSync(join(REPO_ROOT, "deploy", "host-update.sh"), "utf8");
  const retire = text.indexOf("scratch_retire_state_trees \"${snap_root}\"");
  const measure = text.indexOf("snap_need=\"$(state_snapshot_estimate_bytes");
  assert.ok(retire > 0, "host-update.sh calls scratch_retire_state_trees for each live root");
  assert.ok(measure > retire, "the retirement frees space before the free-space check reads it");
});
