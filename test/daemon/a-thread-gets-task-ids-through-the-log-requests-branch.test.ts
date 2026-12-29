// W1-T19739: a project thread asks for task ids on the log-requests branch, and the core daemon reserves them on origin.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse as parseYaml } from "yaml";

import { automationRedactionViolation } from "#src/lib/automation-action.js";
import { clockFromMillisFn } from "#src/lib/clock.js";
import { holdConditions } from "#src/lib/hold-release.js";
import {
  createLogRequestPass, liveLogRequestPorts, LOG_REQUEST_ATTEMPTS, LOG_REQUEST_BRANCH, LOG_REQUEST_CLOSED_STEP, LOG_REQUEST_PASS_FAILED_STEP,
  LOG_REQUEST_POLL_MS, LOG_REQUEST_START_BYTES, type LogRequestPorts,
} from "#src/lib/log-request-answers.js";
import { logRequestGuide } from "#src/lib/log-request.js";
import { liveTaskIdPorts, newTaskIdHolder, parseTaskIdRequest, renderTaskIds, TASK_ID_HOLDER, TASK_ID_LEASE_MS, type TaskIdPorts } from "#src/lib/task-id-request.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { fakeGitDataGitHub } from "#test/helpers/fake-github.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Row = Record<string, unknown>;
const REPO = "repos/acme/remudero-ops";
const ASK = { instance: "core", form: "reserve_ids", count: 2 };
const LOGS = { instance: "core", form: "count", per: "day", since: "2026-12-19T12:00:00Z", steps: ["a"] };

/** Origin: the holder of every reserved id. An id is given out once, as the atomic ref does. */
function origin() {
  const holders = new Map<string, string>();
  const calls: string[] = [];
  const ports: TaskIdPorts = {
    heldBy: async (holder) => { calls.push("look"); return [...holders].filter(([, h]) => h === holder).map(([id]) => id); },
    reserve: async (holder, count) => {
      calls.push(`reserve ${count}`);
      for (let i = 0; i < count; i++) holders.set(`W1-T${100 + holders.size}`, holder);
      return {};
    },
  };
  return { holders, calls, ports };
}

function world() {
  const gh = fakeGitDataGitHub({ owner: "acme", repo: "remudero-ops", fileBranch: LOG_REQUEST_BRANCH });
  const at = { ms: Date.parse("2026-12-20T00:00:00Z") };
  const rows: Row[] = [];
  const from = origin();
  const daemon = (over: Partial<LogRequestPorts> = {}) => {
    const pass = createLogRequestPass({
      destination: () => ({ owner: "acme", repo: "remudero-ops" }), api: gh.api, instance: ["core", "remudero"], primary: true, headroom: () => LOG_REQUEST_START_BYTES,
      run: async () => ({ outcome: "failed", why: "no read was expected" }), taskIds: from.ports, log: (step, extra) => { rows.push({ step, ...extra }); },
      clock: clockFromMillisFn(() => at.ms), ...over,
    });
    return async () => { at.ms += LOG_REQUEST_POLL_MS; return pass(); };
  };
  const put = async (path: string, body: unknown) => {
    const parent = gh.refs.get(LOG_REQUEST_BRANCH);
    const base = parent === undefined ? {} : { base_tree: ((await gh.api(["api", `${REPO}/git/commits/${parent}`])) as { tree: { sha: string } }).tree.sha };
    const tree = await gh.api(["api", "--method", "POST", `${REPO}/git/trees`], { ...base, tree: [{ path, content: typeof body === "string" ? body : JSON.stringify(body) }] }) as { sha: string };
    const commit = await gh.api(["api", "--method", "POST", `${REPO}/git/commits`], { tree: tree.sha, parents: parent === undefined ? [] : [parent] }) as { sha: string };
    gh.refs.set(LOG_REQUEST_BRANCH, commit.sha);
  };
  const ask = (id: string, body: unknown = ASK) => put(`requests/${id}.json`, body);
  const answer = (id: string) => gh.file(`answers/${id}.md`);
  const seen = (id: string) => JSON.parse(gh.file(`seen/${id}.json`) ?? "null") as { state: string; attempts: number; holder: string } | null;
  const closed = () => rows.filter((r) => r.step === LOG_REQUEST_CLOSED_STEP);
  return { gh, at, rows, from, daemon, put, ask, answer, seen, closed };
}
/** The ids and the holder a page names. */
const named = (page: string | undefined) => [...(page ?? "").matchAll(/^\| (W1-T\d+) \| (\S+) \|$/gm)].map(([, id, holder]) => [id, holder]);
const until = async (done: () => boolean) => { while (!done()) await new Promise((resolve) => setImmediate(resolve)); };

test("W1-T19739 criterion 1: a request for ids is answered with ids that origin holds for it, and a holder that no filter masks", async () => {
  const w = world();
  await w.ask("two-ids");
  await w.ask("one-id", { instance: "remudero", form: "reserve_ids" });
  assert.deepEqual(await w.daemon()(), { state: "closed", answered: ["one-id", "two-ids"], refused: [] });
  const [one, two] = [named(w.answer("one-id")), named(w.answer("two-ids"))];
  assert.deepEqual([one.length, two.length], [1, 2]);
  assert.deepEqual([...one, ...two], [...w.from.holders]);
  assert.notEqual(one[0]![1], two[0]![1], "each request has a holder of its own");
  assert.deepEqual(w.closed().map((r) => [r.request, r.form, r.ids, r.holder]), [["one-id", "reserve_ids", [one[0]![0]], one[0]![1]], ["two-ids", "reserve_ids", two.map(([id]) => id), two[0]![1]]]);
  const page = w.answer("two-ids")!;
  assert.match(page, new RegExp(`reservation hand-off: ${two[0]![1]}\``));
  assert.match(page, new RegExp(`git ls-remote origin refs/rmd-id/${two[0]![0]}\``));
  assert.equal(automationRedactionViolation({ page }), undefined);
  for (let i = 0; i < 200; i++) assert.match(newTaskIdHolder(), TASK_ID_HOLDER);
  assert.doesNotMatch(newTaskIdHolder(), /\d/);
  assert.doesNotMatch([...w.from.holders.values()].join(), /two-ids|one-id/, "origin is public, so the holder says nothing of the request");
  assert.match(logRequestGuide(), /"form": "reserve_ids", "count": 2/);
});

test("W1-T19739 criterion 2: invariant:one-owner-per-id: two daemons that overlap give one request one set of ids", async () => {
  const w = world();
  await w.ask("two-ids");
  let first = 0;
  const racing = (): Partial<LogRequestPorts> => ({ api: async (args, body) => {
    // Both have read the request before either writes: the second waits until the first has claimed it.
    if (args.includes("POST") && args.some((a) => a.endsWith("/git/trees")) && first++ === 1) await until(() => w.seen("two-ids") !== null);
    return w.gh.api(args, body);
  } });
  await w.put("README.md", logRequestGuide());
  const results = await Promise.all([w.daemon(racing())(), w.daemon(racing())()]);
  assert.deepEqual(results.map((r) => r.state).sort(), ["closed", "waiting"]);
  assert.equal(w.from.holders.size, 2);
  assert.deepEqual(named(w.answer("two-ids")), [...w.from.holders]);
  assert.equal(w.closed().length, 1);
});

test("W1-T19739 criterion 3: ids reserved by a daemon that ended before it answered are found and given out", async () => {
  const w = world();
  await w.ask("two-ids");
  void w.daemon({ taskIds: { ...w.from.ports, reserve: async (holder) => { w.from.holders.set("W1-T50", holder); return new Promise(() => {}); } } })();
  await until(() => w.from.holders.size === 1);
  const next = w.daemon();
  assert.equal((await next()).state, "waiting", "the first daemon may still be at work");
  assert.equal(w.from.calls.length, 0);
  w.at.ms += TASK_ID_LEASE_MS;
  assert.deepEqual(await next(), { state: "closed", answered: ["two-ids"], refused: [] });
  assert.deepEqual(w.from.calls, ["look", "reserve 1", "look"], "only the missing one is reserved");
  assert.deepEqual(named(w.answer("two-ids")).map(([id]) => id), ["W1-T50", "W1-T101"]);
  assert.deepEqual([w.closed()[0]!.found_after_cut_off, w.closed()[0]!.attempts], [1, 2]);

  // A slow daemon comes back after another has answered: its late page and its late marker are both held back.
  const slow = world();
  await slow.ask("two-ids");
  let go = (): void => {};
  const late = slow.daemon({ taskIds: { ...slow.from.ports, reserve: async (holder, count) => { await new Promise<void>((resolve) => { go = resolve; }); return slow.from.ports.reserve(holder, count); } } })();
  await until(() => slow.seen("two-ids") !== null);
  slow.at.ms += TASK_ID_LEASE_MS;
  assert.equal((await slow.daemon()()).state, "closed");
  const page = slow.answer("two-ids");
  go();
  assert.equal((await late).state, "waiting");
  assert.equal(slow.answer("two-ids"), page);
});

test("W1-T19739 criterion 4: a try that fails is one row and is repeated, and the last one says what is held", async (t) => {
  const tries = async (over: Partial<TaskIdPorts>) => {
    const w = world();
    await w.ask("two-ids");
    const tick = w.daemon({ taskIds: { ...w.from.ports, ...over } });
    for (let i = 1; i <= LOG_REQUEST_ATTEMPTS; i++) {
      assert.equal((await tick()).state, "waiting");
      assert.deepEqual([w.seen("two-ids")!.state, w.seen("two-ids")!.attempts], ["waiting to try again", i]);
    }
    const last = await tick();
    return { w, last, failed: w.rows.filter((r) => r.step === LOG_REQUEST_PASS_FAILED_STEP) };
  };
  await t.test("nothing could be reserved", async () => {
    const { w, last, failed } = await tries({ reserve: async () => ({ failed: "the push was refused" }) });
    assert.deepEqual(last, { state: "closed", answered: [], refused: ["two-ids"] });
    assert.deepEqual(failed.map((r) => [r.phase, r.held, r.error]), Array.from({ length: LOG_REQUEST_ATTEMPTS }, () => ["task ids", 0, "the push was refused"]));
    assert.match(w.answer("two-ids")!, /no id could be reserved in 3 tries/);
    assert.ok(w.answer("two-ids")!.includes(w.seen("two-ids")!.holder), "a thread can still look for an id that was left behind");
  });
  await t.test("fewer than asked for", async () => {
    const kept = new Map<string, string>();
    const { w, last } = await tries({ reserve: async (holder) => { kept.set("W1-T7", holder); return {}; }, heldBy: async (holder) => [...kept].filter(([, h]) => h === holder).map(([id]) => id) });
    assert.deepEqual(last, { state: "closed", answered: ["two-ids"], refused: [] });
    assert.match(w.answer("two-ids")!, /Reserved 1 of 2 task ids[^]*Fewer ids than you asked for/);
  });
  await t.test("origin cannot be read", async () => {
    const { w, failed } = await tries({ heldBy: async () => { throw new Error("git ls-remote for the reservations failed: offline"); } });
    assert.match(String(failed[0]!.error), /ls-remote for the reservations failed/);
    assert.match(w.answer("two-ids")!, /its holder is run-unfiled-asked-/);
  });
});

test("W1-T19739 criterion 5: invariant:a-request-is-data: only a count is taken, and only by the core daemon", async (t) => {
  await t.test("anything else in the request refuses it", async () => {
    const w = world();
    const bad = { "with-branch": { ...ASK, branch: "x" }, "with-count": { ...ASK, count: 11 }, "with-half": { ...ASK, count: 1.5 }, "with-text": { ...ASK, count: "2" } };
    for (const [id, body] of Object.entries(bad)) await w.ask(id, body);
    assert.deepEqual(await w.daemon()(), { state: "closed", answered: [], refused: ["with-branch", "with-count", "with-half", "with-text"] });
    assert.match(w.answer("with-branch")!, /takes only instance, form and count/);
    assert.match(w.answer("with-count")!, /count must be a whole number from 1 to 10/);
    assert.equal(w.from.calls.length, 0);
    for (const other of ["{", "null", "7", JSON.stringify(LOGS), JSON.stringify({ ...ASK, instance: "site" })]) assert.equal(parseTaskIdRequest(other, ["core"]), undefined);
  });
  await t.test("a daemon that has no id ports leaves the form to its own reader", async () => {
    const w = world();
    await w.ask("for-site", { ...ASK, instance: "site" });
    assert.deepEqual(await w.daemon({ instance: ["site"], primary: false, taskIds: undefined })(), { state: "closed", answered: [], refused: ["for-site"] });
    const live = (primary: boolean) => liveLogRequestPorts({ stateDir: tmpdir(), owner: "acme", repo: "remudero", primary, entry: "x.ts", taskIds: { repoRoot: tmpdir(), entry: "y.ts" },
      gh: async () => ({}), registry: () => undefined, clock: clockFromMillisFn(() => 0), log: () => {} });
    assert.deepEqual([live(true).taskIds === undefined, live(false).taskIds === undefined], [false, true]);
  });
  await t.test("a damaged marker is refused by name", async () => {
    for (const mark of ["{", "null", JSON.stringify({ holder: "main", attempts: 1, at: "2026-12-20T00:00:00Z" })]) {
      const w = world();
      await w.ask("two-ids");
      await w.put("seen/two-ids.json", mark);
      assert.deepEqual(await w.daemon()(), { state: "closed", answered: [], refused: ["two-ids"] });
      assert.match(w.answer("two-ids")!, /marker of this request is damaged/);
    }
  });
});

test("W1-T19739 criterion 6: ids wait for no memory and for no read of the logs", async () => {
  const w = world();
  await w.ask("a-logs", LOGS);
  await w.ask("two-ids");
  const tick = w.daemon({ headroom: () => 0 });
  assert.deepEqual(await tick(), { state: "closed", answered: ["two-ids"], refused: [] });
  let end = (): void => {};
  let read = 0;
  const reading = w.daemon({ run: async () => { read++; await new Promise<void>((resolve) => { end = resolve; }); return { outcome: "failed", why: "over" }; }, sleep: async () => {
    if (read === 1 && w.answer("more-ids") === undefined) { await w.ask("more-ids"); await w.ask("b-logs", LOGS); } else if (w.answer("more-ids") !== undefined) end();
    await new Promise((resolve) => setImmediate(resolve));
  } })();
  assert.equal((await reading).state, "closed");
  assert.equal(named(w.answer("more-ids")).length, 2);
  assert.deepEqual([read, w.answer("b-logs")], [1, undefined], "beside a short read no second read starts");
});

test("W1-T19739 criterion 7: the live ports reserve on a real origin and read back only their own ids", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}task-id-request-`));
  try {
    const { origin, clone } = originWithClone(join(dir, "clone"), { scope: t, seed: { "a.txt": "a" } });
    // The verb runs in a child without the fixture's identity, and a CI host has none of its own.
    clone.git("config", "user.name", "fixture");
    clone.git("config", "user.email", "fixture@example.invalid");
    // The verb's own reserver without its reads of GitHub and of the plan.
    const entry = join(dir, "verb.mts");
    writeFileSync(entry, `
      import { spawnSync } from "node:child_process";
      import { gitRemoteRefReserver, reserveTaskIdRemote } from ${JSON.stringify(join(REPO_ROOT, "src/lib/task-id-reservation.ts"))};
      const [verb, flag, , count, , branch] = process.argv.slice(2);
      if (verb !== "next-task-id" || flag !== "--reserve" || process.env.RMD_SELF_SYNC_DONE !== "1") throw new Error("wrong command");
      if (branch === "refused") { console.error("a first line"); console.error("REFUSED: the namespace is closed"); process.exit(2); }
      if (branch === "silent") process.exit(3);
      const run = (args) => { const r = spawnSync("git", args, { encoding: "utf8" }); return { status: r.status ?? 1, stdout: r.stdout, stderr: r.stderr }; };
      for (let i = 0; i < Number(count); i++) reserveTaskIdRemote(1, gitRemoteRefReserver({ run, filingBranch: branch }));
    `);
    const ports = liveTaskIdPorts({ repoRoot: clone.dir, entry, execArgv: ["--import", import.meta.resolve("tsx")] });
    const [mine, other] = [newTaskIdHolder(), newTaskIdHolder()];
    assert.deepEqual(await ports.heldBy(mine), [], "an origin without reservations holds nothing");
    assert.deepEqual(await ports.reserve(mine, 2), {});
    assert.deepEqual(await ports.reserve(other, 1), {});
    assert.deepEqual([await ports.heldBy(mine), await ports.heldBy(other), await ports.heldBy("main")], [["W1-T1", "W1-T2"], ["W1-T3"], []]);
    assert.equal(origin.git("for-each-ref", "refs/rmd-id/").split("\n").length, 3);
    assert.deepEqual(await ports.reserve("refused", 1), { failed: "REFUSED: the namespace is closed" });
    assert.match((await ports.reserve("silent", 1)).failed!, /Command failed/);
    clone.git("remote", "set-url", "origin", join(dir, "gone.git"));
    await assert.rejects(ports.heldBy(mine), /git ls-remote for the reservations failed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W1-T19787: the answer to a request for ids says how to hold a task that its thread builds, in a form the release reads", () => {
  const page = renderTaskIds({ name: "a", holder: "run-unfiled-asked-bcdfghjkmnpqrs", ids: ["W1-T20", "W1-T21"], count: 2, at: "2026-12-29T00:00:00Z" });
  const lines = page.split("\n").filter((line) => /^ {6}\S/.test(line)).map((line) => line.trim().replace("<milliseconds>", "1797926004955"));
  const hold = parseYaml(lines.join("\n")) as Record<string, unknown>;
  assert.equal(hold.dispatch_hold, true);
  assert.deepEqual(holdConditions({ id: "W1-T20", ...hold }), [{ kind: "own_build", id: "W1-T20", branch: "run-W1-T20-1797926004955", name: "open:run-W1-T20-1797926004955" }]);
});
