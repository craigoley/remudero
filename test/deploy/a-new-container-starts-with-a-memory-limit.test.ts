/**
 * A NEW PRODUCT'S CONTAINER STARTED WITH NO MEMORY LIMIT AND NO SWAP LIMIT.
 *
 * OBSERVED 2026-12-25 in the host's heartbeats: askthebot, Word Isles and Wild Trails each started at memory.max "max". The
 * other containers' peaks were above the shared budget, a new container has learned nothing, and the policy then set no
 * limit. A recycle keeps the limit a container runs with, so it kept "none". The real policy file runs here.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const NEW = "remudero-new-product-daemon";
/** Learned peaks that together exceed the 32 GiB host, as on 2026-12-25. */
const PEAKS: Record<string, number> = { "remudero-daemon": 22528, "remudero-serve": 9000, "remudero-console-daemon": 3867, "remudero-site-daemon": 3240 };

function host(t: TestContext, opts: { hostMib?: number; peaks?: Record<string, number> } = {}) {
  const { dir } = ownedFixtureDir(t, "first-memory-limit");
  for (const sub of ["state", "bin"]) mkdirSync(join(dir, sub), { recursive: true });
  writeFileSync(join(dir, "meminfo"), `MemTotal:       ${(opts.hostMib ?? 32086) * 1024} kB\n`);
  writeFileSync(join(dir, "bin", "docker"), `#!/bin/sh\n[ -r "${dir}/id-$4" ] && exec cat "${dir}/id-$4"\nexit 1\n`, { mode: 0o755 });
  const learnHigh = (container: string, mib: number) => writeFileSync(join(dir, "state", `memory-high-tuned-${container}.json`),
    `{"container":"${container}","high_mib":${mib},"policy_mib":1,"reason":"grow"}\n`);
  for (const [container, mib] of Object.entries(opts.peaks ?? PEAKS)) learnHigh(container, mib);
  const runs = (container: string, maxMib: number) => {
    const id = "a".repeat(64), scope = join(dir, "cgroup", "system.slice", `docker-${id}.scope`);
    mkdirSync(scope, { recursive: true });
    writeFileSync(join(dir, `id-${container}`), id);
    writeFileSync(join(scope, "memory.max"), `${maxMib * 1048576}\n`);
  };
  /** [memory.max, memory.max plus swap] in MiB, as the launcher would pass them, and the policy's note. */
  const limits = (container = NEW) => {
    const run = spawnSync("bash", ["-c", '. "$1"; resource_policy_build_args "$2"; printf "%s\\n" "${RESOURCE_POLICY_BUILD_ARGS[@]}" "note=$RESOURCE_POLICY_NOTE"',
      "policy", join(REPO_ROOT, "deploy", "resource-policy.sh"), container], { encoding: "utf8", env: {
      PATH: `${join(dir, "bin")}:${process.env.PATH ?? "/usr/bin:/bin"}`, STATE_DIR: dir, RMD_INSTANCE_REGISTRY: "",
      RMD_MEMINFO_PATH: join(dir, "meminfo"), RMD_CGROUP_ROOT: join(dir, "cgroup") } });
    assert.equal(run.status, 0, run.stderr);
    const mib = (flag: string) => Number(new RegExp(`^--${flag}=(\\d+)m$`, "m").exec(run.stdout)?.[1]);
    return { pair: [mib("memory"), mib("memory-swap")], note: /^note=(.*)$/m.exec(run.stdout)?.[1] ?? "" };
  };
  return { limits, learnHigh, runs };
}

test("W1-T18956: a new container on a full host starts with a memory limit and a swap limit", (t) => {
  const first = host(t).limits();
  assert.deepEqual(first.pair, [12288, 12288 + 4096]);
  assert.match(first.note, /memory\.max 12288 MiB = the first ceiling of a container that has learned nothing yet; the formula gives -8597 MiB: shared budget: host 32086/);
  // Never more than the host less its reserve, and the formula governs once it leaves more than the first ceiling.
  assert.deepEqual(host(t, { hostMib: 10000 }).limits().pair, [7952, 7952 + 4096]);
  assert.deepEqual(host(t, { peaks: { "remudero-daemon": 1000, "remudero-serve": 1000, "remudero-console-daemon": 1000, "remudero-site-daemon": 1000 } }).limits().pair, [26038, 26038 + 4096]);
});

test("W1-T18956: a later recycle keeps the first limit after the container has learned a smaller peak", (t) => {
  const h = host(t);
  h.runs(NEW, 12288);
  assert.deepEqual(h.limits().pair, [12288, 16384], "nothing learned yet");
  h.learnHigh(NEW, 3356);
  assert.deepEqual(h.limits().pair, [12288, 16384], "3,356 MiB learned");
});
