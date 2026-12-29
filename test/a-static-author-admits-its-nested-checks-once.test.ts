import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { acquireTestSlot, resolveTestSlotDir, testSlotHasAncestor, testSlotProcessFacts, TEST_SLOT_PARENT_ENV } from "#src/lib/test-slot.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const probe = `
  import { getCompileCacheDir } from 'node:module';
  import { acquireTestSlot } from './src/lib/test-slot.ts';
  const logs=[];
  const lease=acquireTestSlot('real-nested-child',{slots:1,waitBoundMs:0,log:line=>logs.push(JSON.parse(line))});
  lease.refresh(); lease.release();
  console.log(JSON.stringify({outcome:lease.outcome,note:lease.note,concurrency:lease.concurrency,logs,cacheDir:getCompileCacheDir(),disableCompileCache:process.env.NODE_DISABLE_COMPILE_CACHE}));
`;
function child(environment: NodeJS.ProcessEnv) {
  return JSON.parse(execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", probe], {
    cwd: ROOT, encoding: "utf8", timeout: 15_000,
    env: { ...process.env, ...environment, NODE_TEST_CONTEXT: undefined },
  }));
}
function owner(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "rmd-static-slot-owner-"));
  const lease = acquireTestSlot("actual-owner", { dir, slots: 1 });
  t.after(() => { lease.release(); rmSync(dir, { recursive: true, force: true }); });
  assert.equal(lease.outcome, "acquired");
  assert.ok(lease.childEnvironment, "actual kernel process identity is required");
  const claim = JSON.parse(lease.childEnvironment[TEST_SLOT_PARENT_ENV]!);
  const bytes = readFileSync(claim.path, "utf8");
  return { dir, lease, claim, bytes };
}

function assertNestedAdmission(t: Parameters<typeof owner>[0], parentEnvironment: NodeJS.ProcessEnv, cacheDisabled = false) {
  const { dir, lease, bytes, claim } = owner(t);
  // Set the probe's cache mode after inheriting the runner environment, for both probes.
  const ordinaryChildEnvironment = {
    ...parentEnvironment,
    ...lease.childEnvironment,
    NODE_DISABLE_COMPILE_CACHE: cacheDisabled ? parentEnvironment.NODE_DISABLE_COMPILE_CACHE : undefined,
    NODE_V8_COVERAGE: "",
    NODE_TEST_CONTEXT: undefined,
  };
  const result = child(ordinaryChildEnvironment);
  assert.equal(result.outcome, "acquired");
  assert.equal(result.disableCompileCache, cacheDisabled ? "1" : undefined);
  assert.match(result.note, /inherited live parent test slot/);
  assert.equal(result.concurrency, lease.concurrency);
  assert.deepEqual(result.logs, []);
  assert.equal(readFileSync(claim.path, "utf8"), bytes);
  const grandchild = execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { execFileSync } from 'node:child_process';
    process.stdout.write(execFileSync(process.execPath, ${JSON.stringify(["--import", "tsx", "--input-type=module", "-e", probe])}, {encoding:'utf8'}));
  `], { cwd: ROOT, encoding: "utf8", timeout: 15_000, env: ordinaryChildEnvironment });
  const grandchildResult = JSON.parse(grandchild);
  assert.equal(grandchildResult.disableCompileCache, cacheDisabled ? "1" : undefined);
  assert.match(grandchildResult.note, /inherited live parent test slot/);
  if (cacheDisabled) {
    assert.deepEqual(readdirSync(dir), ["slot-1.json"], "disabled compile cache must not create a cache directory");
    assert.equal(result.cacheDir, undefined);
    assert.equal(grandchildResult.cacheDir, undefined);
  } else {
    assert.deepEqual(readdirSync(dir).sort(), ["node-compile-cache", "slot-1.json"],
      "W1-T13916 compile cache (after W1-T13853): ordinary probes use the slot compile cache");
    const cacheDir = join(dir, "node-compile-cache");
    assert.equal(result.cacheDir && dirname(result.cacheDir), cacheDir, "the child must use the slot's compile cache");
    assert.equal(grandchildResult.cacheDir && dirname(grandchildResult.cacheDir), cacheDir,
      "the grandchild must use the slot's compile cache");
  }
  assert.equal(readFileSync(claim.path, "utf8"), bytes);
  return { child: result, grandchild: grandchildResult };
}

test("W1-T13916 criterion 1: author static admission: real child and grandchild borrow one live owner without releasing it", (t) => {
  const admission = assertNestedAdmission(t, process.env);
  assert.equal(admission.child.outcome, "acquired");
});

test("W1-T14820 pins the cause of the intermittent failure", async (t) => {
  const { coverageChildEnvironment } = await import("#scripts/test-with-retry.mjs" as string) as {
    coverageChildEnvironment: (env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
  };
  const coverageParent = coverageChildEnvironment(process.env);
  assert.equal(coverageParent.NODE_DISABLE_COMPILE_CACHE, "1");
  const admission = assertNestedAdmission(t, coverageParent);
  assert.equal(admission.child.outcome, "acquired");
  assert.equal(admission.grandchild.outcome, "acquired");
  assert.match(admission.child.note, /inherited live parent test slot/);
  assert.match(admission.grandchild.note, /inherited live parent test slot/);
});

test("W1-T14275 pins the cause of the intermittent failure", (t) => {
  // Force the environment that scripts/test-with-retry.mjs gives the test before either probe starts.
  const admission = assertNestedAdmission(t, { ...process.env, NODE_DISABLE_COMPILE_CACHE: "1" });
  assert.equal(admission.child.disableCompileCache, undefined);
  assert.equal(admission.grandchild.disableCompileCache, undefined);
  assert.ok(admission.child.cacheDir);
  assert.ok(admission.grandchild.cacheDir);
});

test("W1-T13049 pins the cause of the intermittent failure", (t) => {
  const admission = assertNestedAdmission(t, { ...process.env, NODE_DISABLE_COMPILE_CACHE: "1" }, true);
  assert.equal(admission.child.disableCompileCache, "1");
  assert.equal(admission.grandchild.disableCompileCache, "1");
  assert.equal(admission.child.cacheDir, undefined);
  assert.equal(admission.grandchild.cacheDir, undefined);
});

test("author static admission: malformed, wrong-directory and unreadable claims never bypass contention", (t) => {
  const { lease, claim } = owner(t);
  const cases = [
    ["{", "unreadable-parent-claim"],
    ["null", "malformed-claim"],
    [JSON.stringify({ ...claim, path: claim.path + ".wrong" }), "malformed-claim"],
    [JSON.stringify({ ...claim, path: join(tmpdir(), "slot-1.json") }), "different-slot-directory"],
    [JSON.stringify({ ...claim, path: join(dirname(claim.path), "slot-9.json") }), "unreadable-parent-claim"],
    [JSON.stringify({ ...claim, nonce: "wrong" }), "different-holder"],
    [JSON.stringify({ ...claim, start: "wrong" }), "different-holder"],
    [JSON.stringify({ ...claim, concurrency: 0 }), "different-holder"],
  ];
  for (const [raw, reason] of cases) {
    const result = child({ ...lease.childEnvironment, [TEST_SLOT_PARENT_ENV]: raw });
    assert.equal(result.outcome, "wait_bound_exceeded", raw);
    assert.match(result.logs[0].reason, new RegExp(reason!));
    assert.ok(existsSync(claim.path), "a rejected child must preserve the real owner");
  }
});

test("author static admission: changed holder identity, host, nonce and malformed records are rejected", (t) => {
  const { lease, claim, bytes } = owner(t);
  const held = JSON.parse(bytes);
  const cases = [
    JSON.stringify({ ...held, ownerNonce: "replaced" }),
    JSON.stringify({ ...held, host: "foreign-owner" }),
    JSON.stringify({ ...held, concurrency: 0 }),
    JSON.stringify({ ...held, pid: held.pid + 1 }),
    "null", "{}", "{",
  ];
  for (const raw of cases) {
    writeFileSync(claim.path, raw);
    const result = child(lease.childEnvironment!);
    assert.ok(result.logs.some((row: { step: string; reason?: string }) =>
      row.step === "test_slot.parent_rejected" && row.reason === "different-holder"));
    assert.doesNotMatch(result.note, /inherited/);
    writeFileSync(claim.path, bytes);
  }
});

test("author static admission: an old start identity cannot borrow a reused owner PID", (t) => {
  const { lease, claim, bytes } = owner(t);
  writeFileSync(claim.path, JSON.stringify({ ...JSON.parse(bytes), processStart: "old-process-start" }));
  const result = child({ ...lease.childEnvironment, [TEST_SLOT_PARENT_ENV]: JSON.stringify({ ...claim, start: "old-process-start" }) });
  assert.equal(result.outcome, "wait_bound_exceeded");
  assert.equal(result.logs[0].reason, "dead-or-reused-owner");
  writeFileSync(claim.path, bytes);
});

test("author static admission: a real sibling is not an ancestor and cannot borrow another owner's slot", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-static-slot-sibling-"));
  const script = `
    import { acquireTestSlot } from './src/lib/test-slot.ts';
    const lease=acquireTestSlot('sibling-owner',{slots:1});
    console.log(JSON.stringify(lease.childEnvironment));
    process.stdin.resume(); process.stdin.on('end',()=>{lease.release();process.exit(0)});
  `;
  const peer = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    cwd: ROOT, env: { ...process.env, RMD_TEST_SLOT_DIR: dir, NODE_TEST_CONTEXT: undefined,
      [TEST_SLOT_PARENT_ENV]: undefined, NODE_V8_COVERAGE: "" }, stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => { peer.stdin.end(); if (peer.exitCode === null) peer.kill(); rmSync(dir, { recursive: true, force: true }); });
  const environment = await new Promise<NodeJS.ProcessEnv>((resolve, reject) => {
    let output = "";
    const timeout = setTimeout(() => reject(new Error("real sibling failed to acquire private slot")), 10_000);
    peer.once("error", reject); peer.stdout.on("data", (data) => {
      output += String(data); if (output.includes("\n")) { clearTimeout(timeout); resolve(JSON.parse(output.split("\n")[0]!)); }
    });
  });
  const result = child(environment);
  assert.equal(result.outcome, "wait_bound_exceeded");
  assert.equal(result.logs[0].reason, "owner-is-not-an-ancestor");
  assert.ok(existsSync(join(dir, "slot-1.json")));
});

test("author static admission: release never removes a replacement nonce and suite fixtures remain private", (t) => {
  const { lease, claim, bytes, dir } = owner(t);
  writeFileSync(claim.path, JSON.stringify({ ...JSON.parse(bytes), ownerNonce: "replacement" }));
  lease.release();
  assert.ok(existsSync(claim.path));
  const isolated = resolveTestSlotDir({ ...lease.childEnvironment, NODE_TEST_CONTEXT: "child" });
  assert.equal(isolated.scope, "test-process");
  assert.notEqual(isolated.dir, dir);
});

test("author static admission: an actual child detects a removed or replaced parent before completion", async (t) => {
  for (const kind of ["removed", "replaced"]) {
    const { lease, claim, bytes } = owner(t);
    const peer = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { acquireTestSlot } from './src/lib/test-slot.ts';
      const lease=acquireTestSlot('parent-loss-child',{slots:1,waitBoundMs:0});
      console.log('ready');
      process.stdin.resume(); process.stdin.on('end',()=>{
        const errors=[];
        for(const method of ['refresh','release']) {
          try { lease[method](); errors.push('incorrect success'); }
          catch(error) { errors.push(String(error.message)); }
        }
        console.log(JSON.stringify(errors));
      });
    `], { cwd: ROOT, env: { ...process.env, ...lease.childEnvironment, NODE_TEST_CONTEXT: undefined }, stdio: ["pipe", "pipe", "pipe"] });
    t.after(() => { if (peer.exitCode === null) peer.kill(); });
    let output = "", stderr = "";
    peer.stderr.on("data", (data) => { stderr += String(data); });
    const finished = new Promise<void>((resolve, reject) => {
      peer.once("error", reject); peer.once("exit", (code) => code === 0 ? resolve() : reject(Error(`child exit ${code}: ${stderr}`)));
    });
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(Error("parent-loss child never reached admission")), 10_000);
      peer.stdout.on("data", (data) => { output += String(data); if (output.startsWith("ready\n")) { clearTimeout(timeout); resolve(); } });
    });
    if (kind === "removed") rmSync(claim.path);
    else writeFileSync(claim.path, JSON.stringify({ ...JSON.parse(bytes), ownerNonce: "replacement" }));
    peer.stdin.end();
    await finished;
    const errors: string[] = JSON.parse(output.trim().split("\n")[1]!);
    assert.equal(errors.length, 2);
    for (const error of errors) assert.match(error, /ENOENT|lost its live owner/);
  }
});

test("author static admission: kernel identity has real defaults and unknown facts never certify an owner", () => {
  assert.ok(testSlotProcessFacts(process.pid)?.start);
  assert.equal(testSlotProcessFacts(-1), undefined);
  assert.equal(testSlotProcessFacts(2_000_000_000), undefined);
  const tail = ["S", "1", ...Array(17).fill("0"), "123"];
  assert.deepEqual(testSlotProcessFacts(5, () => `5 (contains ) spaces) ${tail.join(" ")}`, () => { throw Error("not ps"); }),
    { start: "proc:123", parent: 1 });
  assert.deepEqual(testSlotProcessFacts(5, () => "bad proc", () => " 1 Mon Oct 5 00:00:00 2026\n"),
    { start: "ps:Mon Oct 5 00:00:00 2026", parent: 1 });
  assert.equal(testSlotProcessFacts(5, () => { throw Error("no proc"); }, () => "bad ps"), undefined);
  assert.equal(testSlotHasAncestor(1, 2_000_000_000), false, 'an unknown real process never certifies ancestry');
  assert.equal(testSlotHasAncestor(7, 3, () => ({ parent: 3, start: 'loop' })), false);
  assert.equal(testSlotHasAncestor(7, 1000, (pid) => ({ parent: pid + 1, start: 'unbounded' })), false);
});
