import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { fixedClock } from "#src/lib/clock.js";
import { gateGardenSpec, loadGateProbes, renderDefuseShard, type GateDefuseSources } from "#src/lib/gate-gardener.js";
import { gardenStatePath, runGarden, runGardenAsync, type GardenCheckout } from "#src/lib/gardener.js";
import { planDestinationPath } from "#src/lib/plan-destination.js";
import { withMovedFromLine } from "#src/lib/plan-task-move.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import { lintPlanCommand } from "#src/run-task.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const NOW = Date.parse("2026-10-04T00:00:00Z");
const DAY = 86_400_000;
const FILE = "test/fixture.test.ts";
const ORIGIN = `expiring-fixture:${FILE}`;
const probes = loadGateProbes(ROOT);

async function fixture(daysLeft = 14, extra = "") {
  const repo = gitRepo({ kind: "defuse-garden" });
  const put = (path: string, text: string) => {
    mkdirSync(join(repo.dir, path, ".."), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  };
  const stamp = new Date(NOW + (daysLeft - 30) * DAY).toISOString();
  put(FILE, `const row = {\n  lastActivityAt: "${stamp}",\n  postedAt: "${stamp}",\n};\n${extra}`);
  put("scripts/source-size-baseline.json", "{}\n");
  put("scripts/comment-load-baseline.json", "{}\n");
  put("scripts/learnings-budget-baseline.json", '{"measuredChars":0,"measuredActiveEntries":0}\n');
  put(".github/workflows/ci-gate.yml", 'jobs:\n  ci-gate:\n    env:\n      REQUIRED: >-\n        [\n        "ci"\n        ]\n      ADVISORY: >-\n        [\n        "dashboard"\n        ]\n');
  put("plan/tasks.yaml", "[]\n");
  put("test/expiring-fixture-census.test.ts", "export {};\n");
  repo.git("add", ".");
  repo.git("commit", "-qm", "seed census fixture");
  mkdirSync(join(repo.dir, "state"));
  for (const c of ["tighten", "refresh", "demote"]) put(`state/GATE_OFF-${c}`, "");
  const landed: Array<{ paths: string[]; title: string; body: string }> = [];
  const rows: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  let minted = 0;
  const deps = {
    repoRoot: repo.dir, stateDir: join(repo.dir, "state"), clock: fixedClock(NOW), seed: 1,
    log: (step: string, extra?: Record<string, unknown>) => rows.push({ step, extra }),
    openWorkspace: () => ({
      root: repo.dir, branch: "run-unfiled-1791072000000",
      land: (opts: { paths: string[]; title: string; body: string }) => {
        landed.push(opts);
        return "https://github.com/acme/remudero/pull/1";
      },
      dispose: () => {},
    }),
  };
  const sources = {
    thresholdDays: 30,
    mintTaskId: (branch: string) => {
      assert.equal(branch, "run-unfiled-1791072000000");
      return `W1-T${6000 + ++minted}`;
    },
    openOrigins: () => [] as string[],
    // W1-T6036: these fixtures stand for a confirmed bomb — red only once the clock is shifted past it.
    runSuite: (_file: string, shiftDays: number) => shiftDays < 1,
  };
  return { repo, put, deps, sources, landed, rows, probes: await probes, minted: () => minted };
}

test("W1-T5539: a crossing inside the lead horizon files one defuse shard only when admission permits it", async () => {
  const f = await fixture();
  const spec = gateGardenSpec(f.deps, f.probes, f.sources);
  const inv = spec.inventory();
  const actions = inv.candidates.filter((a) => a.class === "defuse");
  assert.equal(actions.length, 1, "two stamps in one file produce only one finding");
  const blocked = await fixture();
  const refusedPass = runGarden(gateGardenSpec(blocked.deps, blocked.probes, { ...blocked.sources, admissionViolations: () => ["refused here"] }), blocked.deps);
  assert.deepEqual(refusedPass.plan?.acting, ["defuse"]);
  assert.equal(blocked.landed.length, 0);
  assert.equal(blocked.minted(), 0, "an inadmissible filing must not reserve an id");
  assert.match(String(blocked.rows.find((r) => r.step === "gate.garden_filing_failed")?.extra?.reason), /machine-filing-admission/);
  // W1-T8523: the base admission now recognises a defuse draft, so the real pass files exactly one shard.
  const pass = runGarden(spec, f.deps);
  assert.deepEqual(pass.plan?.acting, ["defuse"]);
  assert.equal(f.landed.length, 1);
  assert.equal(f.minted(), 1);
  const path = "plan/tasks.d/W1-T6001-defuse-fixture.yaml";
  const { text, refused } = renderDefuseShard(actions[0]!, "W1-T6001");
  assert.equal(refused, undefined, "the shared renderer alone cannot see base-only admission");
  f.put(path, text);
  const task = loadPlanFromYaml(text, path).tasks[0]!;
  assert.equal(task.origin, ORIGIN);
  assert.equal(task.author_class, "machine");
  assert.deepEqual(task.files, [FILE]);
  assert.match(task.rationale!, /test\/fixture.test.ts:2/);
  assert.match(task.rationale!, /2026-10-18T00:00:00.000Z/);
  assert.match(task.rationale!, /sweep.staleDays/);
  assert.match(task.rationale!, /injected clock/);
  assert.match(task.rationale!, /relative/);
  assert.match(task.acceptance![0]!.claim!, /past.*2026-10-18/);
  assert.equal(f.rows.filter((r) => r.step === "gate_garden.defuse_filed").length, 1);
  const code = await lintPlanCommand(["--plan", join(f.repo.dir, "plan/tasks.yaml"), "--base", "HEAD"], {
    offline: true, repoRoot: f.repo.dir,
  });
  assert.equal(code, 0, "criterion 1: base admission admits the defuse draft once plan.ts recognises it (W1-T8523)");
});

test("W1-T5539: a covered fixture is deferred, not refiled", async () => {
  const f = await fixture();
  runGarden(gateGardenSpec(f.deps, f.probes, { ...f.sources, openOrigins: () => [ORIGIN] }), f.deps);
  assert.equal(f.landed.length, 0);
  assert.equal(f.minted(), 0);
  assert.deepEqual(f.rows.filter((r) => r.step === "gate_garden.defuse_deferred").map((r) => r.extra), [{
    file: FILE, line: 2, crossingDate: "2026-10-18T00:00:00.000Z", leadDays: 21,
  }]);
});

test("W1-T5539: queued shards cover a file and urgent crossings have priority one", async () => {
  const queued = await fixture();
  queued.put("plan/tasks.d/defuse.yaml", `- id: W1-T5999\n  title: defuse fixture\n  repo: remudero\n  depends_on: []\n  type: implement\n  verify: human\n  risk: low\n  status: queued\n  attempts: 0\n  origin: ${ORIGIN}\n`);
  runGarden(gateGardenSpec(queued.deps, queued.probes, queued.sources), queued.deps);
  assert.equal(queued.landed.length, 0);
  assert.equal(queued.minted(), 0);
  assert.equal(queued.rows.filter((r) => r.step === "gate_garden.defuse_deferred").length, 1);
  const urgent = await fixture(3);
  const action = gateGardenSpec(urgent.deps, urgent.probes, urgent.sources).inventory().candidates.find((a) => a.class === "defuse")!;
  assert.equal(loadPlanFromYaml(renderDefuseShard(action, "W1-T6002").text, "urgent").tasks[0]!.priority, 1);
});

function runAwaitedDefuse(f: Awaited<ReturnType<typeof fixture>>, overrides: GateDefuseSources = {}) {
  for (const lane of ["compress", "headroom", "false-positive"]) f.put(`state/GATE_OFF-${lane}`, "");
  const { openOrigins: _openOrigins, ...sources } = f.sources;
  return runGardenAsync(gateGardenSpec(f.deps, f.probes, {
    ...sources,
    execFile: (command, args, options) => command === "gh" ? "[]" : execFileSync(command, args, options),
    ...overrides,
  }), f.deps);
}

test("W1-T14588: a crossing covered by a merged ops filing is not filed again", async () => {
  for (const status of ["merged", "queued"] as const) {
    const f = await fixture(3);
    const action = gateGardenSpec(f.deps, f.probes, f.sources).inventory().candidates.find((a) => a.class === "defuse")!;
    const id = "W1-T5999";
    const { text, refused } = renderDefuseShard(action, id);
    assert.equal(refused, undefined);
    let opsText = text.replace("status: queued", `status: ${status}`);
    if (status === "queued") {
      const path = "plan/tasks.d/defuse.yaml";
      f.put(path, text);
      f.repo.git("add", path);
      f.repo.git("commit", "-qm", "seed the public record at copy");
      opsText = withMovedFromLine(text, id, f.repo.git("rev-parse", "HEAD"));
      f.put(path, text.replace("status: queued", "status: blocked"));
    }
    const plan = loadPlanFromYaml(opsText, "ops defuse");
    const pass = await runAwaitedDefuse(f, { opsSnapshot: {
      outcome: "ok", plan, counts: { treeEntries: 3, shards: 1, bytes: opsText.length, passes: 1, fetchedObjects: [], cachedObjects: 0 },
    } });
    assert.equal(pass.prUrl, undefined, status);
    assert.equal(f.landed.length, 0, status);
    assert.equal(f.minted(), 0, status);
    assert.deepEqual(f.rows.filter((r) => r.step === "gate_garden.defuse_deferred").map((r) => r.extra?.file), [FILE], status);
  }
});

test("W1-T14588: an unreadable ops catalog defers the defuse filing", async () => {
  for (const [configuration, outcome] of [
    [JSON.stringify({ repository: "acme/ops", kinds: ["task"] }), "unreadable"],
    ["{", "destination_unreadable"],
  ] as const) {
    const f = await fixture(3);
    writeFileSync(planDestinationPath(f.deps.stateDir), configuration);
    const pass = await withGhShim([{ when: "api repos/acme/ops", stderr: "gh: HTTP 503", exit: 1 }], async (shim) => {
      const result = await runAwaitedDefuse(f);
      assert.deepEqual(shim.calls(), outcome === "unreadable" ? ["api repos/acme/ops"] : []);
      return result;
    });
    assert.equal(pass.prUrl, undefined, outcome);
    assert.equal(f.landed.length, 0, outcome);
    assert.equal(f.minted(), 0, outcome);
    assert.deepEqual(f.rows.filter((r) => r.step === "gate_garden.defuse_deferred").map((r) => r.extra), [{
      file: FILE, line: 2, crossingDate: "2026-10-07T00:00:00.000Z", leadDays: 21,
      reason: "ops_catalog_unreadable", opsCatalogOutcome: outcome,
    }]);
  }
});

test("W1-T5539: time advancing without a commit discovers the lead crossing", async () => {
  const f = await fixture(22);
  const before = runGarden(gateGardenSpec(f.deps, f.probes, f.sources), f.deps);
  assert.equal(before.prUrl, undefined);
  const later = { ...f.deps, clock: fixedClock(NOW + 2 * DAY) };
  const pass = runGarden(gateGardenSpec(later, f.probes, f.sources), later);
  assert.deepEqual(pass.plan?.acting, ["defuse"]);
  assert.equal(pass.plan?.actions.length, 1);
});

test("W1-T5539: the default open filing reader recognizes the per-file origin", async () => {
  const f = await fixture();
  let queries = 0;
  const { openOrigins: _openOrigins, ...sources } = f.sources;
  const spec = gateGardenSpec(f.deps, f.probes, {
    ...sources,
    execFile: (command, args, options) => {
      if (command !== "gh") return execFileSync(command, args, options);
      queries++;
      assert.deepEqual(args, ["pr", "list", "--state", "open", "--limit", "1000", "--json", "body"]);
      return JSON.stringify([{ body: `A different file: expiring-fixture:test/other.test.ts\nFiling: \`${ORIGIN}\`` }]);
    },
  });
  assert.equal(spec.inventory().candidates.filter((a) => a.class === "defuse").length, 0);
  assert.equal(queries, 1);
  assert.equal(f.rows.filter((r) => r.step === "gate_garden.defuse_deferred").length, 1);
});

test("W1-T5539: unreadable open filing evidence fails the pass rather than claiming absence", async () => {
  const f = await fixture();
  const spec = gateGardenSpec(f.deps, f.probes, { ...f.sources, openOrigins: () => { throw new Error("open PRs unavailable"); } });
  assert.throws(() => spec.inventory(), /open PRs unavailable/);
  assert.equal(f.minted(), 0);
  assert.equal(f.rows.length, 0);
});

async function filingFixture(sources: GateDefuseSources = {}) {
  const f = await fixture();
  const spec = gateGardenSpec(f.deps, f.probes, {
    ...f.sources,
    admissionViolations: (task, context) => {
      assert.equal(task.origin, ORIGIN);
      assert.equal(task.verify, "human");
      assert.equal(context.plan.tasks[0], task);
      assert.equal(context.releasedIds.size, 0);
      assert.equal(context.pathExists!(FILE), true);
      assert.equal(context.pathExists!("test/missing.test.ts"), false);
      return [];
    },
    ...sources,
  });
  const action = spec.inventory().candidates.find((a) => a.class === "defuse")!;
  const workspace: GardenCheckout = f.deps.openWorkspace();
  const apply = () => spec.apply(workspace, { acting: ["defuse"], actions: [action] }, {});
  return { ...f, workspace, action, apply };
}

test("W1-T5539: an admitted filing writes its reserved shard and logs only a landed remedy", async () => {
  const f = await filingFixture();
  const result = f.apply()!;
  assert.equal(f.minted(), 1);
  assert.deepEqual(result.paths, ["plan/tasks.d/W1-T6001-defuse-fixture.yaml"]);
  const task = loadPlanFromYaml(readFileSync(join(f.repo.dir, result.paths[0]!), "utf8"), "filed").tasks[0]!;
  assert.equal(task.id, "W1-T6001");
  assert.equal(task.origin, ORIGIN);
  assert.deepEqual(task.files, [FILE]);
  assert.equal(task.author_class, "machine");
  assert.match(result.title, /file 1 expiring fixture remedy task/);
  assert.match(result.body, /proof: grep: expiring-fixture:test\/fixture.test.ts in plan\/tasks.d\/W1-T6001-defuse-fixture.yaml/);
  assert.equal(f.rows.some((r) => r.step === "gate_garden.defuse_filed"), false);
  assert.equal(f.workspace.land(result), "https://github.com/acme/remudero/pull/1");
  assert.deepEqual(f.landed, [result]);
  assert.deepEqual(f.rows.filter((r) => r.step === "gate_garden.defuse_filed").map((r) => r.extra), [{
    file: FILE, line: 2, crossingDate: "2026-10-18T00:00:00.000Z", leadDays: 21,
  }]);
});

test("W1-T5539: an unlanded or failed filing never logs a filed remedy", async () => {
  for (const throws of [false, true]) {
    const f = await filingFixture();
    f.workspace.land = () => {
      if (throws) throw new Error("landing failed");
      return undefined;
    };
    const result = f.apply()!;
    if (throws) assert.throws(() => f.workspace.land(result), /landing failed/);
    else assert.equal(f.workspace.land(result), undefined);
    assert.equal(f.rows.some((r) => r.step === "gate_garden.defuse_filed"), false);
  }
});

test("W1-T5539: reservation output must contain a held id before writing a shard", async () => {
  for (const output of ["RESERVED W1-T6010 on origin\n", "unreserved W1-T6010\n"]) {
    let reservations = 0;
    const f = await filingFixture({
      mintTaskId: undefined,
      execFile: (command, args, options) => {
        if (command !== process.execPath) return execFileSync(command, args, options);
        reservations++;
        assert.deepEqual(args, ["--import", "tsx", join(options.cwd, "src/run-task.ts"), "next-task-id", "--reserve", "--branch", "run-unfiled-1791072000000"]);
        return output;
      },
    });
    if (output.startsWith("RESERVED")) {
      assert.deepEqual(f.apply()!.paths, ["plan/tasks.d/W1-T6010-defuse-fixture.yaml"]);
    } else {
      assert.throws(f.apply, /task-id reservation returned no held id/);
      assert.equal(existsSync(join(f.repo.dir, "plan/tasks.d")), false);
    }
    assert.equal(reservations, 1);
    assert.equal(f.rows.some((r) => r.step === "gate_garden.defuse_filed"), false);
  }
});

test("W1-T5539: the default reservation process runs in the operator checkout", async () => {
  const f = await filingFixture({ mintTaskId: undefined });
  symlinkSync(join(ROOT, "node_modules"), join(f.repo.dir, "node_modules"), "dir");
  f.put("src/run-task.ts", `import assert from "node:assert/strict";
assert.equal(process.cwd(), ${JSON.stringify(f.repo.dir)});
assert.deepEqual(process.argv.slice(2), ["next-task-id", "--reserve", "--branch", "run-unfiled-1791072000000"]);
process.stdout.write("RESERVED W1-T6011 on origin\\n");
`);
  assert.deepEqual(f.apply()!.paths, ["plan/tasks.d/W1-T6011-defuse-fixture.yaml"]);
  const failing = await filingFixture({ mintTaskId: undefined });
  symlinkSync(join(ROOT, "node_modules"), join(failing.repo.dir, "node_modules"), "dir");
  failing.put("src/run-task.ts", 'throw new Error("reservation unavailable");\n');
  assert.throws(failing.apply, /reservation unavailable/);
  assert.equal(existsSync(join(failing.repo.dir, "plan/tasks.d")), false);
  assert.equal(failing.rows.some((r) => r.step === "gate_garden.defuse_filed"), false);
});

test("W1-T5539: malformed filings and missing branches fail before reservation", async () => {
  const branchless = await filingFixture();
  Reflect.deleteProperty(branchless.workspace, "branch");
  assert.throws(branchless.apply, /filing workspace has no branch/);
  assert.equal(branchless.minted(), 0);
  const mixed = await filingFixture();
  mixed.action.edit = { kind: "row", key: "fixture", to: 1 };
  assert.throws(mixed.apply, /mixed defuse plan/);
  assert.equal(mixed.minted(), 0);
  const invalid = await filingFixture();
  assert.equal(invalid.action.edit.kind, "defuse");
  if (invalid.action.edit.kind === "defuse") invalid.action.edit.finding.file = "test/fixture.test.ts\n    - [";
  assert.throws(invalid.apply, /defuse shard refused/);
  assert.equal(invalid.minted(), 0);
  assert.equal(existsSync(join(invalid.repo.dir, "plan/tasks.d")), false);
});

test("W1-T5539: an invalid reserved id fails rendering without writing or claiming a filing", async () => {
  const f = await filingFixture({ mintTaskId: () => "W1-T6012\n  title: [" });
  assert.throws(f.apply, /defuse shard refused/);
  assert.equal(existsSync(join(f.repo.dir, "plan/tasks.d")), false);
  assert.equal(f.rows.some((r) => r.step === "gate_garden.defuse_filed"), false);
});

/** GNU and BSD grep can differ in whether recursive single-file output includes its target. */
function assertExecutorGrepLine(output: string, target: string, line: string): void {
  const match = `1:${line}\n`;
  assert.ok(output === match || output === `${target}:${match}`, "grep must return the exact matching line with only an optional exact target prefix");
}

test("W1-T5539: a grep fixture checks the exact matching line with or without the target prefix", () => {
  const target = "/fixture/proof-target.txt";
  const line = 'test("a literal backslash \\ and [1]* stay matched", () => {});';
  assertExecutorGrepLine(`1:${line}\n`, target, line);
  assertExecutorGrepLine(`${target}:1:${line}\n`, target, line);
  for (const output of [`/another/target:1:${line}\n`, `1:${line.replace("\\", "")}\n`, `2:${line}\n`, `1:${line}\nextra output\n`]) {
    assert.throws(() => assertExecutorGrepLine(output, target, line));
  }
});

test("W1-T5539: the defuse proof matches its own title under the executor's grep when the path holds a backslash", async () => {
  const f = await fixture();
  const action = gateGardenSpec(f.deps, f.probes, f.sources).inventory().candidates.find((a) => a.class === "defuse")!;
  assert.equal(action.edit.kind, "defuse");
  if (action.edit.kind === "defuse") action.edit.finding.file = "test/a\\d[1]*.test.ts";
  const task = loadPlanFromYaml(renderDefuseShard(action, "W1-T6013").text, "backslash").tasks[0]!;
  const pattern = /^grep: (.*) in test\/a\\d\[1\]\*\.test\.ts$/.exec(task.acceptance![0]!.proof!)?.[1];
  assert.ok(pattern, task.acceptance![0]!.proof);
  const target = join(f.repo.dir, "proof-target.txt");
  const matchingLine = `test("W1-T6013: test/a\\d[1]*.test.ts stays defused across 2026-10-18T00:00:00.000Z", () => {});`;
  writeFileSync(target, `${matchingLine}\n`);
  assertExecutorGrepLine(execFileSync("grep", ["-arn", "--", pattern, target], { encoding: "utf8" }), target, matchingLine);
  writeFileSync(target, `test("W1-T6013: test/ad[1]*.test.ts stays defused across 2026-10-18T00:00:00.000Z", () => {});\n`);
  assert.throws(() => execFileSync("grep", ["-arn", "--", pattern, target], { encoding: "utf8", stdio: "pipe" }));
});

test("W1-T14578: a crossing already inside the lead gets a defuse task", async () => {
  // 14 days left on a 21-day lead: inside the lead the first time the gardener looks, and it never enters it.
  const f = await fixture(14);
  const statePath = gardenStatePath(f.deps.stateDir, "gate");
  // The first pass sees the crossing but files nothing: its defuse draw lost (Beta(1, 10^6) never reaches even odds).
  writeFileSync(statePath, JSON.stringify({ classes: { defuse: { alpha: 1, beta: 1_000_000 } } }) + "\n");
  const first = runGarden(gateGardenSpec(f.deps, f.probes, f.sources), f.deps);
  assert.deepEqual(first.plan?.acting, []);
  assert.equal(f.landed.length, 0);
  const seen = JSON.parse(readFileSync(statePath, "utf8")) as { lastPass?: { fingerprint: string; landed?: string } };
  assert.equal(seen.lastPass?.fingerprint, ORIGIN, "the first pass recorded the uncovered crossing it saw");
  assert.equal(seen.lastPass?.landed, undefined);
  // The next day the draw wins; nothing entered the lead, so the candidate set (the fingerprint) is unchanged.
  writeFileSync(statePath, JSON.stringify({ ...seen, classes: { defuse: { alpha: 1_000_000, beta: 1 } } }) + "\n");
  const later = { ...f.deps, clock: fixedClock(NOW + DAY) };
  const pass = runGarden(gateGardenSpec(later, f.probes, f.sources), later);
  assert.deepEqual(pass.plan?.acting, ["defuse"], "an unchanged fingerprint over an uncovered crossing is not work done");
  assert.equal(f.landed.length, 1);
  assert.match(f.landed[0]!.body, new RegExp(`${ORIGIN} has a machine-filed remedy`));
  // Once filed and landed, the same inventory is trusted: the crossing is not filed twice.
  const again = { ...f.deps, clock: fixedClock(NOW + 2 * DAY) };
  runGarden(gateGardenSpec(again, f.probes, { ...f.sources, openOrigins: () => [ORIGIN] }), again);
  assert.equal(f.landed.length, 1);
});
