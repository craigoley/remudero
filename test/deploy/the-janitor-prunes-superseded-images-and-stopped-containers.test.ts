import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixture, run, type Fixture } from "#test/helpers/host-cleanup-fixture.js";

const sha = (n: number) => `sha256:${n.toString(16).padStart(64, "0")}`;
const repository = "synthwatcholey0620.azurecr.io/remudero";
interface Container { id: string; name: string; state: string; image: string }
interface Image { repository: string; id: string; created: string }
interface DockerState {
  containers: Container[];
  images: Image[];
  fail?: string;
  refuse?: string;
}

function dockerFixture(t: TestContext) {
  const fx = fixture();
  t.after(() => rmSync(fx.root, { recursive: true, force: true }));
  const statePath = join(fx.root, "docker-state.json");
  const callsPath = join(fx.root, "docker-calls.jsonl");
  const lock = join(fx.home, ".local/state/remudero/recycle-container.lock");
  const unitDir = join(fx.rootfs, "etc/systemd/system");
  mkdirSync(unitDir, { recursive: true });
  const launcher = join(fx.home, "rmd-relaunch.sh");
  writeFileSync(launcher, "#!/bin/bash\ndocker start remudero-unit-current\n");
  writeFileSync(join(unitDir, "rmd-fleet.service"), `[Service]\nExecStart=${launcher} --boot\n`);
  writeFileSync(join(unitDir, "other.service"), "[Service]\nExecStart=/usr/bin/docker start remudero-unit-direct\n");
  const image = (n: number, repo = repository): Image => ({
    repository: repo, id: sha(n), created: `2026-10-${String(n).padStart(2, "0")} 00:00:00 +0000 UTC`,
  });
  const container = (n: number, name: string, state = "exited"): Container => ({
    id: n.toString(16).padStart(64, "0"), name, state, image: sha(n),
  });
  const initial: DockerState = {
    containers: [
      container(9, "remudero-daemon", "running"),
      container(7, "remudero-daemon-last-booted", "created"),
      container(6, "remudero-site-daemon-image-hold", "created"),
      container(5, "remudero-unit-current"),
      container(4, "database"),
      container(3, "remudero-old"),
      container(2, "remudero-unit-direct"),
      container(1, "remudero-paused", "paused"),
    ],
    // Deliberately unsorted, with duplicate tags for one id and an unrelated repository.
    images: [image(3), image(9), image(2), image(8), image(7), image(6), image(5), image(4), image(1), image(8),
      image(13, "remudero-tools"), image(11, "remudero-tools"), image(12, "remudero-tools"), image(10, "postgres")],
  };
  writeFileSync(statePath, JSON.stringify(initial));
  writeFileSync(callsPath, "");
  const docker = join(fx.root, "docker");
  writeFileSync(docker, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const statePath = ${JSON.stringify(statePath)};
const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
fs.appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify(args) + '\\n');
const emit = rows => process.stdout.write(rows.join('\\n') + (rows.length ? '\\n' : ''));
const fail = name => { if (state.fail === name) process.exit(1); };
if (args[0] === 'ps') {
  fail(args.includes('-aq') ? 'container-list' : 'mount-list');
  emit(state.containers.filter(c => args.includes('-aq') || c.state === 'running').map(c => c.id));
} else if (args[0] === 'inspect') {
  const c = state.containers.find(c => c.id === args.at(-1));
  if (!c) process.exit(1);
  if (args[2] === '{{range .Mounts}}{{println .Source}}{{end}}') process.exit(0);
  if (args[2] !== '{{.Name}}|{{.State.Status}}|{{.Image}}') process.exit(64);
  fail('container-inspect');
  emit(['/' + c.name + '|' + c.state + '|' + c.image]);
} else if (args[0] === 'image' && args[1] === 'ls') {
  fail('image-list');
  if (args.at(-1) !== '{{.Repository}}|{{.ID}}|{{.CreatedAt}}') process.exit(64);
  emit(state.images.map(i => i.repository + '|' + i.id + '|' + i.created));
} else if (args[0] === 'rm' || args[0] === 'rmi') {
  if (args.length !== 2 || args[1].startsWith('-')) process.exit(64);
  if (!fs.existsSync(${JSON.stringify(join(lock, "holder"))})) process.exit(65);
  if (state.refuse === args[0]) process.exit(1);
  if (args[0] === 'rm') {
    const c = state.containers.find(c => c.id === args[1]);
    if (!c || !['created', 'exited', 'dead'].includes(c.state)) process.exit(1);
    state.containers = state.containers.filter(c => c.id !== args[1]);
  } else {
    if (state.containers.some(c => c.image === args[1])) process.exit(1);
    state.images = state.images.filter(i => i.id !== args[1]);
  }
  fs.writeFileSync(statePath, JSON.stringify(state));
} else process.exit(64);
`, { mode: 0o755 });
  fx.env.RMD_CLEANUP_DOCKER = docker;
  const read = (): DockerState => JSON.parse(readFileSync(statePath, "utf8"));
  const write = (state: DockerState) => writeFileSync(statePath, JSON.stringify(state));
  const calls = (): string[][] => readFileSync(callsPath, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
  return { fx, initial, lock, read, write, calls };
}

function cleanup(fx: Fixture, extra: Record<string, string> = {}) {
  const result = run(fx, { RMD_CLEANUP_NESTED_COVERAGE_ROOTS: "", ...extra });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout;
}

test("test/deploy/the-janitor-prunes-superseded-images-and-stopped-containers.test.ts: removes unheld stopped fleet containers and old unused images, retaining rollback evidence", t => {
  const d = dockerFixture(t);
  const out = cleanup(d.fx);
  assert.deepEqual(d.read().containers.map(c => c.name), d.initial.containers.filter(c => c.name !== "remudero-old").map(c => c.name));
  assert.deepEqual(d.calls().filter(c => c[0] === "rm"), [["rm", d.initial.containers.find(c => c.name === "remudero-old")!.id]]);
  assert.deepEqual(d.calls().filter(c => c[0] === "rmi").map(c => c[1]).sort(), [sha(3), sha(11)].sort());
  assert.deepEqual(d.read().images, d.initial.images.filter(i => ![sha(3), sha(11)].includes(i.id)));
  assert.match(out, /REMOVE container remudero-old: state=exited image=sha256:.*no unit, rollback or recycle hold/);
  for (const name of ["remudero-unit-current", "remudero-unit-direct"]) assert.match(out, new RegExp(`KEEP container ${name}: named by unit or launcher`));
  for (const name of ["remudero-daemon-last-booted", "remudero-site-daemon-image-hold"]) assert.ok(out.includes(`KEEP container ${name}: kept rollback or recycle image hold`), out);
  assert.ok(out.includes(`KEEP image ${repository} ${sha(8)}: newest superseded image kept for rollback`), out);
  assert.ok(out.includes(`KEEP image ${repository} ${sha(4)}: used by a running or kept container`), out);
  assert.ok(out.includes(`REMOVE image ${repository} ${sha(3)}: created=`), out);
  assert.ok(out.includes(`KEEP container remudero-paused: state=paused`), out);
  assert.equal(existsSync(d.lock), false, "the pass releases its own recycle lock");
});

test("W1-T11144 criterion 2: dry run lists every candidate and its evidence, failed probes keep everything, and all decisions give reasons", t => {
  const dry = dockerFixture(t);
  const out = cleanup(dry.fx, { DRY_RUN: "1" });
  assert.deepEqual(dry.read(), dry.initial);
  assert.equal(dry.calls().filter(c => ["rm", "rmi"].includes(c[0])).length, 0);
  assert.equal(existsSync(join(dry.fx.home, ".local")), false, "a dry run creates no recycle lock or parent");
  assert.match(out, /DRYRUN would: docker rm [0-9a-f]+: name=remudero-old state=exited image=sha256:.*no unit, rollback or recycle hold/);
  for (const n of [3, 11]) assert.ok(out.includes(`DRYRUN would: docker rmi ${sha(n)}: repository=`), out);
  const decisions = out.split("\n").filter(line => /^(KEEP (container|image)|DRYRUN would: docker (rm|rmi)) /.test(line));
  assert.equal(decisions.length, dry.initial.containers.length + new Set(dry.initial.images.filter(i => i.repository !== "postgres").map(i => i.id)).size);
  for (const line of decisions) assert.match(line, /: .+/);

  for (const fail of ["mount-list", "container-list", "container-inspect", "image-list"]) {
    const d = dockerFixture(t);
    d.write({ ...d.initial, fail });
    const before = d.read();
    assert.match(cleanup(d.fx), /KEEP fleet Docker: .*probe failed/);
    assert.deepEqual(d.read(), before, fail);
    assert.equal(d.calls().filter(c => ["rm", "rmi"].includes(c[0])).length, 0, fail);
    assert.equal(existsSync(d.lock), false);
  }
});

test("a recycle holder, even an unfiled holder, keeps every container and image", t => {
  const environments: Record<string, string>[] = [{}, { DRY_RUN: "1" }];
  for (const extra of environments) {
    const d = dockerFixture(t);
    mkdirSync(d.lock, { recursive: true });
    writeFileSync(join(d.lock, "holder"), `${process.pid} core\n`);
    assert.match(cleanup(d.fx, extra), /KEEP fleet Docker: recycle lock (present|unavailable)/);
    assert.deepEqual(d.read(), d.initial);
    assert.equal(readFileSync(join(d.lock, "holder"), "utf8"), `${process.pid} core\n`);
    assert.equal(d.calls().filter(c => ["rm", "rmi"].includes(c[0])).length, 0);
  }
});

test("Docker refusal retains the container's image and records failed removals without force", t => {
  const d = dockerFixture(t);
  d.write({ ...d.initial, refuse: "rm" });
  const out = cleanup(d.fx);
  assert.deepEqual(d.read().containers, d.initial.containers);
  assert.match(out, /KEEP container remudero-old: docker rm refused/);
  assert.ok(d.read().images.some(i => i.id === sha(3)));
  assert.ok(out.includes(`KEEP image ${repository} ${sha(3)}: used by a running or kept container`), out);
  const e = dockerFixture(t);
  e.write({ ...e.initial, refuse: "rmi" });
  assert.match(cleanup(e.fx), /KEEP image .*: docker rmi refused/);
  assert.deepEqual(e.read().images, e.initial.images);
});

test("incomplete image evidence aborts before removing containers and shared repositories retain rollback ids", t => {
  const d = dockerFixture(t);
  d.write({ ...d.initial, images: [...d.initial.images, { repository, id: sha(20), created: "unknown" }] });
  assert.match(cleanup(d.fx), /KEEP fleet Docker: image evidence incomplete/);
  assert.equal(d.calls().filter(c => ["rm", "rmi"].includes(c[0])).length, 0);

  const e = dockerFixture(t);
  e.write({ ...e.initial, images: [...e.initial.images, { repository: "remudero-rollback", id: sha(3), created: d.initial.images[0].created }] });
  const out = cleanup(e.fx);
  assert.ok(e.read().images.some(i => i.id === sha(3)));
  assert.ok(out.includes(`KEEP image ${repository} ${sha(3)}: retained by another repository`), out);
});
