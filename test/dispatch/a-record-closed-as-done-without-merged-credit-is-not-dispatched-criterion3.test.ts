import assert from "node:assert/strict";
import { test } from "node:test";
import { partitionByFileOverlap, type ObservedScopeByTask } from "#src/lib/dispatch-overlap.js";
import {
  curatedCandidates, plannedSequence, runDrain, runnableCandidateIds, runnableCandidates, tallyDispatchFilters,
} from "#src/lib/drain.js";
import { loadPlanFromYaml, type Task } from "#src/lib/plan.js";

function planWith(...records: Array<Pick<Task, "id" | "status"> & Partial<Task>>) {
  return loadPlanFromYaml(JSON.stringify(records.map((record) => ({
    title: "Return a named widget",
    repo: "remudero",
    type: "implement",
    verify: "auto",
    origin: "architect",
    files: ["src/lib/widget.ts"],
    acceptance: [{ claim: "Returns the widget", proof: "unit test: returns the widget" }],
    ...record,
  }))), "dispatch plan fixture");
}

test("W1-T16030 criterion 3: queued and credited records keep their existing filter outcomes", () => {
  const plan = planWith(
    { id: "W1-T1", status: "queued" },
    { id: "W1-T2", status: "queued", dispatch_hold: true },
    { id: "W1-T3", status: "queued" },
    { id: "W1-T4", status: "done" },
    { id: "W1-T5", status: "merged" },
    { id: "W1-T6", status: "queued" },
  );
  const credited = new Set(["W1-T3", "W1-T4", "W1-T5"]);
  const filtered = tallyDispatchFilters();
  const reads: string[] = [];
  const selected = runnableCandidates(plan, (id) => { reads.push(id); return credited.has(id); }, 6, {
    ...filtered,
    isCreditIndeterminate: (id) => id === "W1-T6",
  });

  assert.deepEqual(selected.map(({ id }) => id), ["W1-T1"]);
  // origin/main reads each record's merged credit once per pass; the closed-status arm adds no read.
  assert.deepEqual([...reads].sort(), plan.tasks.map(({ id }) => id).sort());
  const reasons = filtered.snapshot();
  assert.deepEqual(reasons["already-merged"].ids, [...credited]);
  assert.deepEqual(reasons.blocked.ids, ["W1-T2"]);
  assert.deepEqual(reasons["credit-indeterminate"].ids, ["W1-T6"]);
});

test("W1-T16030 criterion 3: a closed record keeps its lane, so queued selection matches origin/main at the same lane budget", () => {
  const records = (closedStatus: Task["status"]) => planWith(
    { id: "W1-T1", status: closedStatus, files: ["src/lib/a.ts"] },
    { id: "W1-T2", status: "queued", files: ["src/lib/a.ts", "src/lib/b.ts"] },
    { id: "W1-T3", status: "queued", files: ["src/lib/b.ts"] },
    { id: "W1-T4", status: "queued", files: ["src/lib/d.ts"] },
  );
  const noCredit = () => false;
  // origin/main never read `status: done`, so the same record at `queued` is origin/main's answer. The queued
  // picks must be origin/main's picks without the closed record: no extra queued task in the closed record's lane.
  const onMain = runnableCandidates(records("queued"), noCredit, 2).map(({ id }) => id);
  assert.deepEqual(onMain, ["W1-T1", "W1-T3"]);
  const plan = records("done");
  assert.deepEqual(runnableCandidates(plan, noCredit, 2).map(({ id }) => id), ["W1-T3"]);
  for (const limit of [3, 4]) {
    const mainPicks = runnableCandidates(records("queued"), noCredit, limit).map(({ id }) => id);
    assert.deepEqual(runnableCandidates(plan, noCredit, limit).map(({ id }) => id),
      mainPicks.filter((id) => id !== "W1-T1"), `natural lanes at limit ${limit}`);
  }
  // W1-T16812: at limit 1 origin/main's only pick is the closed record, so withholding leaves no pick; the pass packs
  // the order without closed records and starts its head.
  assert.deepEqual(runnableCandidates(records("queued"), noCredit, 1).map(({ id }) => id), ["W1-T1"]);
  assert.deepEqual(runnableCandidates(plan, noCredit, 1).map(({ id }) => id), ["W1-T2"], "natural lanes at limit 1");

  const curated = plan.tasks.map(({ id }) => id);
  const curatedOnMain = curatedCandidates(records("queued"), curated, [], noCredit, 2).map(({ id }) => id);
  assert.deepEqual(curatedOnMain, ["W1-T1", "W1-T2"]);
  // W1-T2 shares src/lib/a.ts with W1-T1, so runDrainLanes' partition on origin/main defers it behind W1-T1, and
  // withholding the closed record leaves no pick. W1-T16854: the curated pass then picks again without the closed
  // record, which can never start and so holds no file.
  assert.deepEqual(curatedCandidates(plan, curated, [], noCredit, 2).map(({ id }) => id), ["W1-T2", "W1-T3"]);
  // A record this drain already continued past is still named continued-this-pass when queued; a closed one is
  // named once, as the closed record it is, and takes no slot (origin/main skipped it too).
  const continued = tallyDispatchFilters();
  const afterContinue = curatedCandidates(plan, curated, [], noCredit, 2, {
    onFiltered: continued.onFiltered,
    excludeIds: new Set(["W1-T1", "W1-T2"]),
  });
  assert.deepEqual(afterContinue.map(({ id }) => id), ["W1-T3", "W1-T4"]);
  assert.deepEqual(continued.snapshot()["continued-this-pass"].ids, ["W1-T2"]);
  assert.deepEqual(continued.snapshot()["status-done-without-credit"].ids, ["W1-T1"]);
});

test("W1-T16030 criterion 3: a closed record holds a lane only where origin/main would have picked it", () => {
  const records = (closedStatus: Task["status"]) => planWith(
    { id: "W1-T1", status: closedStatus, verify: "human", files: ["src/lib/a.ts"] },
    { id: "W1-T2", status: closedStatus === "queued" ? "queued" : "merged", dispatch_hold: true, files: ["src/lib/b.ts"] },
    { id: "W1-T3", status: "queued", files: ["src/lib/c.ts"] },
  );
  const noCredit = () => false;
  const plan = records("done");
  // Natural lanes: origin/main refuses verify:human and held records, so neither takes W1-T3's lane.
  assert.deepEqual(runnableCandidates(records("queued"), noCredit, 1).map(({ id }) => id), ["W1-T3"]);
  assert.deepEqual(runnableCandidates(plan, noCredit, 1).map(({ id }) => id), ["W1-T3"]);
  // Curated lanes: origin/main's curated pass reads neither verify nor hold, so it picks W1-T1 at limit 1. The
  // closed record is withheld, and W1-T16854's second pick, without closed records, starts W1-T3.
  const curated = plan.tasks.map(({ id }) => id);
  assert.deepEqual(curatedCandidates(records("queued"), curated, [], noCredit, 1).map(({ id }) => id), ["W1-T1"]);
  assert.deepEqual(curatedCandidates(plan, curated, [], noCredit, 1).map(({ id }) => id), ["W1-T3"]);
  assert.deepEqual(curatedCandidates(plan, curated, [], noCredit, 3).map(({ id }) => id), ["W1-T3"]);
});

// ── The invariant across the overlap partition (#21704 review c3, round 4) ────────────────────────────────────────
// origin/main never read `status: done`, so the same plan with each closed record set to `queued` is origin/main's
// stand-in. Every selector that withholds a closed record must leave the caller's dispatch partition placing
// origin/main's placements less the closed records, never a queued task origin/main would not place.

type Partitioned = { dispatch: string[]; serialized: { task: string; blockedBy: string; paths: string[] }[] };

/** The caller's partition, in the daemon's call shape: the lanes it passed as `inFlight` first, then the picks. */
function partitionAfter(inFlight: readonly Task[], picks: readonly Task[], observed: ObservedScopeByTask): Partitioned {
  const { dispatch, serialized } = partitionByFileOverlap([...inFlight, ...picks], observed);
  const occupied = new Set(inFlight.map(({ id }) => id));
  return {
    dispatch: dispatch.map(({ id }) => id).filter((id) => !occupied.has(id)),
    serialized: serialized.filter(({ task }) => !occupied.has(task)),
  };
}

/** The batch the caller starts is origin/main's batch less the closed records, and every pick is one origin/main made. */
function assertOriginMainLessClosed(
  inFlight: readonly Task[], picks: readonly Task[], mainPicks: readonly Task[], observed: ObservedScopeByTask,
  closed: ReadonlySet<string>, label: string,
): Partitioned {
  const onMain = partitionAfter(inFlight, mainPicks, observed);
  const ids = picks.map(({ id }) => id);
  assert.deepEqual(partitionAfter(inFlight, picks, observed).dispatch, onMain.dispatch.filter((id) => !closed.has(id)),
    `the batch is origin/main's less the closed records: ${label}`);
  assert.ok(ids.every((id) => !closed.has(id) && mainPicks.some((pick) => pick.id === id)),
    `never a pick origin/main would not make: ${label}`);
  return onMain;
}

test("W1-T16030 criterion 3: a queued task sharing a closed record's file stays out of the batch origin/main would hold it from", async () => {
  const records = (closedStatus: Task["status"]) => planWith(
    { id: "W1-T1", status: closedStatus, files: ["src/lib/a.ts"] },
    { id: "W1-T2", status: "queued", files: ["src/lib/a.ts"] },
  );
  const noCredit = () => false;
  const closed = new Set(["W1-T1"]);
  const curated = ["W1-T1", "W1-T2"];
  // origin/main packs both (nothing disjoint remains) and its partition serializes W1-T2 behind W1-T1.
  const onMain = partitionAfter([], runnableCandidates(records("queued"), noCredit, 2), new Map());
  assert.deepEqual(onMain, { dispatch: ["W1-T1"], serialized: [{ task: "W1-T2", blockedBy: "W1-T1", paths: ["src/lib/a.ts"] }] });
  const curatedOnMain = partitionAfter([], curatedCandidates(records("queued"), curated, [], noCredit, 2), new Map());
  assert.deepEqual(curatedOnMain, onMain);

  const plan = records("done");
  // W1-T16812: origin/main's batch less the closed record is empty, so the natural pass packs the order without the
  // closed record: W1-T2 can start, since a record that can never start holds no file.
  assert.deepEqual(runnableCandidates(plan, noCredit, 2).map(({ id }) => id), ["W1-T2"]);
  assert.deepEqual(partitionAfter([], runnableCandidates(plan, noCredit, 2), new Map()), { dispatch: ["W1-T2"], serialized: [] });
  // W1-T16854: the curated pass does the same from the curated order.
  assert.deepEqual(curatedCandidates(plan, curated, [], noCredit, 2).map(({ id }) => id), ["W1-T2"]);
  assert.deepEqual(partitionAfter([], curatedCandidates(plan, curated, [], noCredit, 2), new Map()), { dispatch: ["W1-T2"], serialized: [] });

  // End to end through runDrainLanes, natural and curated: origin/main's first concurrent set is [W1-T1]. Both passes
  // (W1-T16812, W1-T16854) start W1-T2.
  const firstPass = async (drained: ReturnType<typeof records>, opts: { curated?: string[] }) => {
    const ran: string[] = [];
    const sets: unknown[] = [];
    await runDrain(drained, {
      refreshMerged: () => noCredit,
      log: (step, extra) => { if (step === "dispatch.concurrent_set") sets.push(extra?.tasks); },
      runOne: async (id) => {
        ran.push(id);
        return { taskId: id, runId: `${id}-run`, merged: true, costUsd: 0, verdict: "merged" };
      },
    }, { laneCount: 2, max: 2, ...opts });
    return { ran, first: sets[0] ?? [] };
  };
  // This fixture never credits a merge, so at max 2 the natural drain starts its one startable task again; the curated
  // drain never offers an attempted id twice.
  for (const [opts, started, ran] of [[{}, ["W1-T2"], ["W1-T2", "W1-T2"]], [{ curated }, ["W1-T2"], ["W1-T2"]]] as const) {
    const main = await firstPass(records("queued"), opts);
    assert.deepEqual(main.first, ["W1-T1"], `origin/main's first pass, ${JSON.stringify(opts)}`);
    const held = await firstPass(plan, opts);
    assert.deepEqual(held.first, started, `the closed record's first pass, ${JSON.stringify(opts)}`);
    assert.deepEqual(held.ran, ran, `what starts in the closed record's lane, ${JSON.stringify(opts)}`);
  }
});

test("W1-T16030 criterion 3: every selector's picks are origin/main's picks less the closed records, across the overlap partition", () => {
  // A seeded sweep over small plans: shared files, priorities, expedites, occupied lanes (the daemon's `inFlight`
  // prefix) and observed scope, at every lane budget. Deterministic, so a red names a reproducible case.
  let seed = 0x16030;
  const random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(random() * xs.length)];
  const paths = ["src/lib/a.ts", "src/lib/b.ts", "src/lib/c.ts"];
  const someFiles = () => random() < 0.6 ? [pick(paths)] : [...new Set([pick(paths), pick(paths)])];
  const noCredit = () => false;
  const ids = (tasks: readonly Task[]) => tasks.map(({ id }) => id);
  const held = { natural: 0, curated: 0, closedPicked: 0, fallback: 0 };
  for (let n = 0; n < 300; n++) {
    const count = 2 + Math.floor(random() * 4);
    const shape = Array.from({ length: count }, (_, i) => ({
      id: `W1-T${i + 1}`,
      closed: random() < 0.4 ? pick(["done", "merged"] as const) : undefined,
      files: someFiles(),
      ...(random() < 0.5 ? { priority: pick([0.1, 0.5]) } : {}),
      ...(random() < 0.15 ? { expedite: "operator ruling" } : {}),
    }));
    const records = (asOnMain: boolean) => planWith(...shape.map(({ closed, ...record }) =>
      ({ ...record, status: closed && !asOnMain ? closed : "queued" as Task["status"] })));
    const closed = new Set(shape.filter((record) => record.closed).map(({ id }) => id));
    const inFlight = random() < 0.35 ? planWith({ id: "W1-T90", status: "queued", files: someFiles() }).tasks : [];
    const observed: ObservedScopeByTask = random() < 0.3 ? new Map([[pick(shape).id, { files: [pick(paths)] }]]) : new Map();
    const curated = [...shape.map(({ id }) => id)].sort(() => random() - 0.5);
    const limit = 1 + Math.floor(random() * count);
    const opts = { inFlight, observedByTask: observed };
    const onMain = records(true);
    const plan = records(false);
    const label = JSON.stringify({ n, shape, inFlight: inFlight.map(({ id, files }) => ({ id, files })), observed: [...observed],
      curated, limit });

    for (const [selector, select] of [
      ["natural", (p: typeof plan) => runnableCandidates(p, noCredit, limit, opts)],
      ["curated", (p: typeof plan) => curatedCandidates(p, curated, [], noCredit, limit, opts)],
    ] as const) {
      const mainPicks = select(onMain);
      const picks = select(plan);
      const mainBatch = partitionAfter(inFlight, mainPicks, observed).dispatch.filter((id) => !closed.has(id));
      if (mainBatch.length === 0) {
        // W1-T16812: origin/main's batch less the closed records is empty. W1-T16030's picks (those in-flight work
        // defers) stand when there are any; otherwise, when origin/main picked a closed record and a queued record can
        // start beside the in-flight work, the pass is the same plan's pass with its closed records removed. W1-T16854:
        // the curated pass asks that of its own second picks, which follow the curated order rather than a disjoint pack.
        const deferred = (task: Task) => !partitionByFileOverlap([...inFlight, task], observed).dispatch.includes(task);
        const kept = ids(mainPicks.filter((task) => !closed.has(task.id) && deferred(task)));
        const withoutClosed = planWith(...shape.filter((record) => !record.closed).map(({ closed: _closed, ...record }) =>
          ({ ...record, status: "queued" as Task["status"] })));
        const startable = (selector === "natural" ? withoutClosed.tasks : select(withoutClosed)).some((task) => !deferred(task));
        const fallback = kept.length === 0 && ids(mainPicks).some((id) => closed.has(id)) && startable;
        const expected = kept.length > 0 ? kept : fallback ? ids(select(withoutClosed)) : [];
        assert.deepEqual(ids(picks), expected, `${selector}, empty batch ${label}`);
        if (fallback && expected.length > 0) held.fallback++;
      }
      const mainPartition = mainBatch.length === 0
        ? partitionAfter(inFlight, mainPicks, observed)
        : assertOriginMainLessClosed(inFlight, picks, mainPicks, observed, closed, `${selector} ${label}`);
      if (mainPartition.serialized.some(({ task, blockedBy }) => closed.has(blockedBy) && !closed.has(task))) held[selector]++;
      if (selector === "natural" && ids(mainPicks).some((id) => closed.has(id))) held.closedPicked++;
    }
    // Membership (the operator's frontier panel) and the serial preview (nextRunnable, one lane in sequence).
    const mainIds = runnableCandidateIds(onMain, noCredit, opts);
    assert.deepEqual(runnableCandidateIds(plan, noCredit, opts), new Set([...mainIds].filter((id) => !closed.has(id))), `ids ${label}`);
    assert.deepEqual(plannedSequence(plan, noCredit, { max: count }),
      plannedSequence(onMain, noCredit, { max: count }).filter((id) => !closed.has(id)), `serial ${label}`);
  }
  // The sweep is not vacuous: closed records were picked, and held queued tasks behind them, on both lane paths, and
  // the W1-T16812 fallback started a task.
  assert.ok(held.closedPicked > 0 && held.natural > 0 && held.curated > 0 && held.fallback > 0, JSON.stringify(held));
});

test("W1-T16030 criterion 3: the serial drain runs origin/main's sequence less the closed record", async () => {
  const records = (closedStatus: Task["status"]) => planWith(
    { id: "W1-T1", status: closedStatus, files: ["src/lib/a.ts"] },
    { id: "W1-T2", status: "queued", files: ["src/lib/a.ts"] },
    { id: "W1-T3", status: "queued", files: ["src/lib/b.ts"] },
  );
  const drained = async (plan: ReturnType<typeof records>, opts: { curated?: string[] }) => {
    const ran: string[] = [];
    const merged = new Set<string>();
    await runDrain(plan, {
      refreshMerged: () => (id) => merged.has(id),
      runOne: async (id) => {
        ran.push(id);
        merged.add(id);
        return { taskId: id, runId: `${id}-run`, merged: true, costUsd: 0, verdict: "merged" };
      },
    }, { max: 3, ...opts });
    return ran;
  };
  for (const opts of [{}, { curated: ["W1-T1", "W1-T2", "W1-T3"] }]) {
    const onMain = await drained(records("queued"), opts);
    assert.deepEqual(onMain, ["W1-T1", "W1-T2", "W1-T3"], `origin/main's serial drain, ${JSON.stringify(opts)}`);
    assert.deepEqual(await drained(records("done"), opts), onMain.filter((id) => id !== "W1-T1"), JSON.stringify(opts));
  }
});
