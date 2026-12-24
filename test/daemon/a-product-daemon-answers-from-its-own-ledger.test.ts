// W1-T18390: only core's state directory holds the file that names the private repository, so every product daemon's log
// request pass was off and said nothing. These tests run core and product daemons over one in-memory GitHub, each with
// its own ledger on disk, its live ports and a real read.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { clockFromMillisFn, fixedClock } from "#src/lib/clock.js";
import {
  createLogRequestPass, liveLogRequestPorts, LOG_REQUEST_BRANCH, LOG_REQUEST_CHILD_HEAP_MB, LOG_REQUEST_LIGHT_START_BYTES, LOG_REQUEST_POLL_MS,
  LOG_REQUEST_SMALL_CONTAINER_BYTES, LOG_REQUEST_SMALL_HEAP_MB, LOG_REQUEST_SMALL_MOST_BYTES, LOG_REQUEST_SMALL_START_BYTES, LOG_REQUEST_SMALL_STOP_BYTES,
  LOG_REQUEST_START_BYTES, LOG_REQUEST_STOP_BYTES, LOG_REQUEST_UNSEEN_MS, logRequestChildRunner, logRequestHeadroom, logRequestInstanceNames,
} from "#src/lib/log-request-answers.js";
import { planDestinationRepository, PRIVATE_RECORDS_OFF_STEP, privateRecordsDestination, registryInstanceName, resolvePlanDestination } from "#src/lib/plan-destination.js";
import { liveReviewReasonsMirrorPorts, mirrorReviewReasons, REVIEW_REASONS_BRANCH, REVIEW_REASONS_MIRRORED_STEP } from "#src/lib/review-reasons-mirror.js";
import { readMemoryHeadroom, readMemoryRoom } from "#src/lib/test-slot.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { fakeGitDataGitHub } from "#test/helpers/fake-github.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

type Row = Record<string, unknown>;
const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
const CHILD = fileURLToPath(import.meta.resolve("#src/log-request-child.js"));
const DAY = "2026-12-20";

/** Core names no repository in its row, as the live registry does; the shared private repository names none either. */
const REGISTRY = `instances:
  core:
    repo: remudero
    github_repo: acme/remudero
  shop:
    repo: v0-corner-shop
    github_repo: acme/v0-corner-shop
    escalation_repository: acme/remudero-ops
  site:
    repo: remudero-site
    github_repo: acme/remudero-site
    escalation_repository: acme/remudero-ops
  ops:
    repo: remudero-ops
    github_repo: acme/remudero-ops
`;

/** `gh` as a daemon calls it: a request body travels in the file \`--input\` names. */
function ghOver(api: (args: string[], body?: unknown) => Promise<unknown>): (args: string[]) => Promise<unknown> {
  return (args) => {
    const input = args.indexOf("--input");
    return input === -1 ? api(args) : api(args, JSON.parse(readFileSync(args[input + 1]!, "utf8")));
  };
}

function stateDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}product-daemon-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** One private repository and the daemons that share it, each over a ledger with its own number of rows. */
function fleet(t: TestContext) {
  const gh = fakeGitDataGitHub({ owner: "acme", repo: "remudero-ops", fileBranch: LOG_REQUEST_BRANCH });
  const at = { ms: Date.parse(`${DAY}T12:00:00Z`) };
  const rows: Row[] = [];
  const daemon = (repo: string, buildsDone: number, registry: string = REGISTRY) => {
    const dir = writeLedger(Array.from({ length: buildsDone }, (_, i) => ({ step: "build.done", ts: `${DAY}T0${i}:00:00.000Z`, run_id: `${repo}-${i}` })), { scope: t }).dir;
    if (repo === "remudero") writeFileSync(join(dir, "plan-destination.json"), JSON.stringify({ repository: "acme/remudero-ops", kinds: ["task"] }));
    const live = liveLogRequestPorts({ stateDir: dir, owner: "acme", repo, primary: repo === "remudero", entry: CHILD, gh: ghOver(gh.api),
      clock: clockFromMillisFn(() => at.ms), log: (step, extra) => { rows.push({ step, repo, ...extra }); }, registry: () => registry });
    const pass = createLogRequestPass({ ...live, headroom: () => LOG_REQUEST_START_BYTES });
    return async () => { at.ms += LOG_REQUEST_POLL_MS; return pass(); };
  };
  const put = async (names: Record<string, string>) => {
    const repo = "repos/acme/remudero-ops";
    const parent = gh.refs.get(LOG_REQUEST_BRANCH);
    const base = parent === undefined ? {} : { base_tree: ((await gh.api(["api", `${repo}/git/commits/${parent}`])) as { tree: { sha: string } }).tree.sha };
    const tree = await gh.api(["api", "--method", "POST", `${repo}/git/trees`], { ...base, tree: Object.entries(names).map(([name, instance]) => ({ path: `requests/${name}.json`,
      content: JSON.stringify({ instance, form: "count", per: "day", since: `${DAY}T00:00:00Z`, steps: ["build.done"] }) })) }) as { sha: string };
    const commit = await gh.api(["api", "--method", "POST", `${repo}/git/commits`], { tree: tree.sha, parents: parent === undefined ? [] : [parent] }) as { sha: string };
    gh.refs.set(LOG_REQUEST_BRANCH, commit.sha);
  };
  return { gh, at, rows, daemon, put };
}

test("W1-T18390 criterion 1: a product daemon with no plan destination file answers its own requests from its own ledger, and only those", async (t) => {
  const f = fleet(t);
  const core = f.daemon("remudero", 5);
  const shop = f.daemon("v0-corner-shop", 2);
  const site = f.daemon("remudero-site", 3);
  const ops = f.daemon("remudero-ops", 4);
  await f.put({ "ask-core": "core", "ask-shop-1": "shop", "ask-shop-2": "v0-corner-shop", "ask-site": "site", "ask-ops": "ops" });
  const answer = (id: string): string | undefined => f.gh.file(`answers/${id}.md`);

  assert.deepEqual(await shop(), { state: "closed", answered: ["ask-shop-1", "ask-shop-2"], refused: [] });
  for (const id of ["ask-shop-1", "ask-shop-2"]) assert.match(answer(id)!, new RegExp(`\\| ${DAY} \\| 2 \\|`));
  assert.deepEqual([answer("ask-core"), answer("ask-site"), answer("ask-ops"), f.gh.file("README.md")], [undefined, undefined, undefined, undefined],
    "it leaves the other daemons' requests and the guide alone");

  assert.deepEqual(await core(), { state: "closed", answered: ["ask-core"], refused: [] });
  assert.match(answer("ask-core")!, new RegExp(`\\| ${DAY} \\| 5 \\|`));
  assert.deepEqual([answer("ask-site"), answer("ask-ops")], [undefined, undefined], "core answers for no product");

  assert.deepEqual(await site(), { state: "closed", answered: ["ask-site"], refused: [] });
  assert.match(answer("ask-site")!, new RegExp(`\\| ${DAY} \\| 3 \\|`));
  assert.deepEqual(await ops(), { state: "closed", answered: ["ask-ops"], refused: [] }, "the shared repository's own daemon answers too");
  assert.match(answer("ask-ops")!, new RegExp(`\\| ${DAY} \\| 4 \\|`));

  f.at.ms += LOG_REQUEST_UNSEEN_MS;
  assert.equal((await core()).state, "idle", "nothing is left for core to refuse");
  assert.deepEqual(f.rows.filter((r) => r.step !== "log_request.closed").map((r) => [r.step, r.state]), [["log_request.pass", "idle"]], "no look failed, and none was switched off");
});

test("W1-T18390 criterion 2: review reasons of a product land in a folder of its name, and core's stay where they are", async (t) => {
  const gh = fakeGitDataGitHub({ owner: "acme", repo: "remudero-ops", fileBranch: REVIEW_REASONS_BRANCH });
  const head = "a".repeat(40);
  const mirror = async (repo: string, reason: string) => {
    const dir = writeLedger([{ step: "review.posted", ts: `${DAY}T01:00:00.000Z`, pr_url: `https://github.com/acme/${repo}/pull/41`, head_sha: head, state: "failure",
      review_attempt_id: `${repo}-1`, decision_verdict: { criteria: [{ claim: "it works", met: false, proof_exec: "executed_fail", reason }] } }], { scope: t }).dir;
    if (repo === "remudero") writeFileSync(join(dir, "plan-destination.json"), JSON.stringify({ repository: "acme/remudero-ops", kinds: ["task"] }));
    const rows: Row[] = [];
    const result = await mirrorReviewReasons(liveReviewReasonsMirrorPorts(dir, { code: `acme/${repo}`, gh: ghOver(gh.api), clock: fixedClock(Date.parse(`${DAY}T02:00:00Z`)),
      log: (step, extra) => { rows.push({ step, ...extra }); }, registry: () => REGISTRY }));
    assert.equal(result.state, "mirrored", JSON.stringify(result));
    assert.deepEqual(rows.map((r) => r.step), [REVIEW_REASONS_MIRRORED_STEP]);
    return String(rows[0]!.path);
  };
  const site = await mirror("remudero-site", "the site's reason");
  const core = await mirror("remudero", "core's reason");
  assert.deepEqual([site, core], [`review-reasons/remudero-site/pr-41/${head}.md`, `review-reasons/pr-41/${head}.md`], "two repositories' pull request 41 are two files");
  assert.match(gh.file(site)!, /the site's reason/);
  assert.match(gh.file(core)!, /core's reason/);
});

test("W1-T18390 criterion 3: a pass that finds no private repository writes one row saying why", async (t) => {
  const dir = stateDir(t);
  const rows: Row[] = [];
  let registry: string | undefined = "instances:\n  shop:\n    repo: shop\n    github_repo: acme/shop\n";
  const to = privateRecordsDestination({ stateDir: dir, code: "acme/shop", reader: "log-requests", log: (step, extra) => { rows.push({ step, ...extra }); }, registry: () => registry });
  assert.deepEqual([to(), to()], [{ off: "no private plan destination is named" }, { off: "no private plan destination is named" }]);
  assert.deepEqual(rows, [{ step: PRIVATE_RECORDS_OFF_STEP, reader: "log-requests", reason: "no private plan destination is named" }], "one row, not one for each pass");
  registry = "instances:\n  not a row\n";
  assert.match(JSON.stringify(to()), /escalation-registry-unreadable/);
  assert.equal(rows.length, 2, "a new reason is a new row");
  registry = undefined;
  assert.deepEqual(to(), { off: "no private plan destination is named" });
  registry = REGISTRY.replaceAll("v0-corner-shop", "shop");
  assert.deepEqual(to(), { owner: "acme", repo: "remudero-ops" });
  assert.equal(rows.length, 3);
  writeFileSync(join(dir, "plan-destination.json"), "{not json");
  assert.match(JSON.stringify(to()), /not valid JSON/, "a host file that cannot be read never falls back to the registry");
  rmSync(join(dir, "plan-destination.json"));
  const unnamed = privateRecordsDestination({ stateDir: dir, reader: "review-reasons", log: () => {}, registry: () => REGISTRY });
  assert.deepEqual(unnamed(), { off: "no private plan destination is named" }, "a daemon that names no repository takes nobody else's");

  assert.equal(registryInstanceName("acme/v0-corner-shop", () => REGISTRY), "shop");
  assert.deepEqual([registryInstanceName("acme/ghost", () => REGISTRY), registryInstanceName("acme/shop", () => "instances:\n  not a row\n"),
    registryInstanceName("acme/shop", () => undefined)], [undefined, undefined, undefined]);
  assert.deepEqual([logRequestInstanceNames("remudero", "core"), logRequestInstanceNames("oley-arcade", "oleyarcade")], [["core", "remudero"], ["oley-arcade", "oleyarcade"]]);
});

test("W1-T18390 criterion 4: invariant:products-file-their-own-plans: a product's new plan files still go to the product", (t) => {
  const dir = stateDir(t);
  const own = { owner: "acme", repo: "v0-corner-shop", checkoutDir: "/repos/v0-corner-shop" };
  assert.deepEqual(privateRecordsDestination({ stateDir: dir, code: "acme/v0-corner-shop", reader: "log-requests", log: () => {}, registry: () => REGISTRY })(),
    { owner: "acme", repo: "remudero-ops" });
  assert.deepEqual(planDestinationRepository(dir), { outcome: "off" });
  for (const kind of ["task", "decision", "feedback"] as const) assert.deepEqual(resolvePlanDestination(kind, dir, own), { outcome: "off", ...own });
});

test("W1-T18390 criterion 5: a read starts in a small container only if its most leaves the reserve, and a large one is judged as before", async (t) => {
  const host = 10 * GIB;
  const small = 2_942 * MIB;
  await t.test("whatever the container already holds, a read that starts cannot take it over its limit", () => {
    let started = 0;
    for (let held = 0; held <= small; held += 16 * MIB) {
      const free = logRequestHeadroom(LOG_REQUEST_SMALL_START_BYTES, { host, container: { free: small - held, limit: small } })!;
      if (free < LOG_REQUEST_LIGHT_START_BYTES) continue;
      started++;
      assert.ok(held + LOG_REQUEST_SMALL_MOST_BYTES <= small - LOG_REQUEST_SMALL_STOP_BYTES, `${held} bytes held`);
    }
    assert.ok(started > 0, "an idle small container can start one");
    const withBuild = { host, container: { free: small - 1_678 * MIB - 1_127 * MIB, limit: small } };
    assert.ok(logRequestHeadroom(LOG_REQUEST_SMALL_START_BYTES, withBuild)! < LOG_REQUEST_LIGHT_START_BYTES, "beside a build it waits");
  });
  await t.test("a build that grows beside a running read stops the read at the reserve", () => {
    const at = (free: number) => logRequestHeadroom(LOG_REQUEST_SMALL_STOP_BYTES, { host, container: { free, limit: small } })!;
    assert.ok(at(LOG_REQUEST_SMALL_STOP_BYTES) >= LOG_REQUEST_STOP_BYTES);
    assert.ok(at(LOG_REQUEST_SMALL_STOP_BYTES - 1) < LOG_REQUEST_STOP_BYTES);
  });
  await t.test("the host's own reserve, and a large container, count as before", () => {
    const roomy = { free: small, limit: small };
    assert.equal(logRequestHeadroom(LOG_REQUEST_SMALL_START_BYTES, { host: LOG_REQUEST_STOP_BYTES, container: roomy }), LOG_REQUEST_STOP_BYTES);
    assert.equal(logRequestHeadroom(LOG_REQUEST_SMALL_START_BYTES, { container: roomy }), undefined, "an unknown host reading starts nothing");
    const large = { free: 2 * GIB, limit: LOG_REQUEST_SMALL_CONTAINER_BYTES };
    assert.equal(logRequestHeadroom(LOG_REQUEST_SMALL_START_BYTES, { host, container: large }), 2 * GIB);
    assert.equal(logRequestHeadroom(LOG_REQUEST_SMALL_START_BYTES, { container: large }), 2 * GIB);
    assert.equal(logRequestHeadroom(LOG_REQUEST_SMALL_START_BYTES, { host }), host);
  });
  await t.test("the two readings are the ones the smaller of which was used before", () => {
    const files: Record<string, string> = { "/proc/meminfo": "MemAvailable: 8388608 kB\n", "/sys/fs/cgroup/memory.current": `${2 * GIB}\n`,
      "/sys/fs/cgroup/memory.high": `${3 * GIB}\n`, "/sys/fs/cgroup/memory.max": "max\n", "/sys/fs/cgroup/memory.stat": `file ${GIB}\nshmem 0\n` };
    const read = (path: string): string => files[path] ?? assert.fail(path);
    assert.deepEqual(readMemoryRoom(read, { platform: "linux" }), { host: 8 * GIB, container: { free: 2 * GIB, limit: 3 * GIB } });
    assert.equal(readMemoryHeadroom(read, { platform: "linux" }), 2 * GIB);
    files["/sys/fs/cgroup/memory.high"] = "max\n";
    assert.deepEqual(readMemoryRoom(read, { platform: "linux" }), { host: 8 * GIB }, "a container without a limit has no say");
  });
  await t.test("the read runs under the smaller heap there, and the kernel ends it before any build", { skip: process.platform !== "linux" }, async (t) => {
    const dir = writeLedger([{ step: "build.done", ts: `${DAY}T01:00:00.000Z` }], { scope: t }).dir;
    const ask = JSON.stringify({ instance: "site", form: "count", per: "day", since: `${DAY}T00:00:00Z`, steps: ["build.done"] });
    for (const [limit, heap, says] of [[small, LOG_REQUEST_SMALL_HEAP_MB, /more than 512 MiB/], [16 * GIB, LOG_REQUEST_CHILD_HEAP_MB, /more than 1 GiB/]] as const) {
      const seen: { args?: string[]; score?: string } = {};
      const refused: string[] = [];
      const start = (script?: string) => logRequestChildRunner({ entry: CHILD, stateDir: dir, room: () => ({ host, container: { free: limit, limit } }), log: (step) => { refused.push(step); },
        spawnChild: ((file: string, args: string[], o: object) => {
          seen.args = args;
          const child = spawn(file, script === undefined ? args : ["-e", script], o);
          setImmediate(() => { seen.score = readFileSync(`/proc/${child.pid}/oom_score_adj`, "utf8").trim(); });
          return child;
        }) as unknown as typeof spawn })([ask]);
      assert.equal((await start()).outcome, "answered");
      assert.ok(seen.args!.includes(`--max-old-space-size=${heap}`), String(seen.args));
      assert.deepEqual([seen.score, refused], ["1000", []]);
      assert.match(JSON.stringify(await start("console.error('heap out of memory'); process.exit(134)")), says);
    }
  });
});
