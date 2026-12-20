import assert from "node:assert/strict";
import { test } from "node:test";
import { batchFits, GITHUB_PULL_REQUEST_BODY_LIMIT, movePlanTask, type MovePorts } from "#src/lib/plan-task-move.js";
import { blobAt, moveWorld, OPS, record, shard, type MoveWorld } from "#test/helpers/plan-move-world.js";

const IDS = ["W1-T1", "W1-T2"];
const records = () => Object.fromEntries(IDS.map(id => [id, record(id, id === IDS[1] ? "  depends_on: [W1-T1]\n" : "# original café bytes\n")]));
const members = (w: MoveWorld) => IDS.map(id => ({ id, path: shard(id), blob: w.pub.origin.git("rev-parse", `main:${shard(id)}`) }));
const options = (w: MoveWorld) => ({ publicCommit: w.main("public"), opsCommit: w.main("ops"), opsRepo: OPS });
const reservationRefs = (w: MoveWorld) => new Map(IDS.map(id => [`refs/rmd-id/${id}`, w.main("public")]));

function snapshot(w: MoveWorld) {
  return {
    refs: [w.pub.origin.git("show-ref"), w.ops.origin.git("show-ref")],
    objects: [w.pub.clone.git("count-objects", "-v"), w.ops.clone.git("count-objects", "-v")],
    pulls: w.pulls.length, preflights: w.preflights.length, rows: w.ledger.length,
  };
}

async function refuses(w: MoveWorld, reason: string, ports: Partial<MovePorts>, apply = true) {
  const before = snapshot(w);
  const result = await w.run(apply, ports);
  assert.deepEqual(result.out, { step: "unknown", applied: false, publicCommit: w.main("public"), opsCommit: w.main("ops"), reason });
  assert.equal(result.status, 1);
  assert.deepEqual(snapshot(w), before, "refusal precedes object writes, preflight, push, PR creation and step reporting");
}

test("plan-task-move refuses a move batch above a traced ceiling before moving any task", async t => {
  await t.test("the first single record is checked in apply and dry-run modes", async st => {
    const w = moveWorld(st, { "W1-T1": record("W1-T1") });
    await refuses(w, "github_pull_request_body_limit", { bodyLimit: 1 });
    await refuses(w, "github_pull_request_body_limit", { bodyLimit: 1 }, false);
  });

  await t.test("an indivisible first dependency group must fit both receipts", async st => {
    const w = moveWorld(st, records());
    const o = options(w), refs = reservationRefs(w), batch = members(w);
    const fits = (limit: number) => batchFits(o, refs, limit)(batch);
    let limit = 0;
    while (!fits(limit)) limit++;
    assert.equal(fits(limit), true, "positive control: the complete group fits at the boundary");
    await refuses(w, "github_pull_request_body_limit", { bodyLimit: limit - 1 });
  });

  await t.test("the future REMOVE is checked even when COPY fits exactly", async st => {
    const w = moveWorld(st, records());
    const o = { ...options(w), opsRepo: "fixture/operations-catalog" };
    const batch = members(w), before = snapshot(w);
    const copyBody = "Each public record, byte for byte, plus one moved_from line after its id line.\n\n" +
      batch.map(m => `Remudero-Move-Copy: ${m.id} path=${m.path} blob=${m.blob} from=remudero@${o.publicCommit}\n` +
        `Remudero-Move-Reservation: ${m.id} ${o.publicCommit}\n`).join("");
    assert.equal(batchFits(o, reservationRefs(w), copyBody.length)(batch), false, "the longer ops repository name makes REMOVE exceed COPY");
    const env = { ...w.env, GIT_CONFIG_VALUE_1: `https://github.com/${o.opsRepo}.git` };
    const previous = new Map(Object.keys(env).map(key => [key, process.env[key]]));
    const lines: string[] = [];
    Object.assign(process.env, env);
    try {
      const status = await movePlanTask([
        "--public-root", w.pub.clone.dir, "--public-commit", o.publicCommit, "--public-repo", "fixture/remudero",
        "--ops-root", w.ops.clone.dir, "--ops-commit", o.opsCommit, "--ops-repo", o.opsRepo, "--apply",
      ], {
        bodyLimit: copyBody.length,
        graphql: async query => JSON.parse(JSON.stringify(w.answer(query)).replaceAll(OPS, o.opsRepo)),
        ledger: () => assert.fail("no step is written"),
        preflight: async () => assert.fail("no commit reaches preflight"),
        createPull: async () => assert.fail("no pull request is opened"),
        print: line => { lines.push(line); },
      });
      assert.equal(status, 1);
    } finally {
      for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    }
    assert.deepEqual(JSON.parse(lines.at(-1)!), { step: "unknown", applied: false,
      publicCommit: o.publicCommit, opsCommit: o.opsCommit, reason: "github_pull_request_body_limit" });
    assert.deepEqual(snapshot(w), before);
  });

  await t.test("convergence checks REMOVE, ROLLBACK and RESTORE before writing", async st => {
    const w = moveWorld(st, records());
    assert.equal((await w.run()).out.step, "copy");
    w.merge(w.pulls[0]!);
    await refuses(w, "github_pull_request_body_limit", { bodyLimit: 1 });
    w.pub.origin.git("update-ref", "refs/rmd-dispatch/W1-T1", w.main("public"));
    await refuses(w, "github_pull_request_body_limit", { bodyLimit: 1 });
    w.pub.origin.git("update-ref", "-d", "refs/rmd-dispatch/W1-T1");
    assert.equal((await w.run()).out.step, "remove");
    w.merge(w.pulls[1]!);
    w.commitTo("ops", Object.fromEntries(IDS.map(id => [shard(id), null])), "remove lost ops copies");
    await refuses(w, "github_pull_request_body_limit", { bodyLimit: 1 });
  });

  await t.test("the existing prospective catalog heap ceiling still refuses", async st => {
    const w = moveWorld(st, records());
    await refuses(w, "catalog_incompatible", { bounds: { heap: () => ({ used_heap_size: 750, heap_size_limit: 1000 }) } });
  });

  await t.test("the existing pinned catalog input ceiling still refuses", async st => {
    const w = moveWorld(st, { "W1-T1": record("W1-T1", `#${"x".repeat(48 * 1024 * 1024)}\n`) });
    await refuses(w, "catalog_unreadable", {});
  });

  await t.test("incomplete GitHub search evidence still refuses", async st => {
    const w = moveWorld(st, records());
    await refuses(w, "incomplete_merge_credit", { graphql: async query => {
      const answer = w.answer(query) as { data: Record<string, unknown> };
      if (query.includes("byTrailer:search")) answer.data.byTrailer = {
        issueCount: 101, nodes: Array.from({ length: 100 }, (_, i) => ({ number: i + 1 })), pageInfo: { hasNextPage: true },
      };
      return answer;
    } });
  });
});

test("plan-task-move moves a batch unchanged when every ceiling holds", async t => {
  const originals = records();
  const w = moveWorld(t, originals);
  const publicCommit = w.main("public"), opsCommit = w.main("ops");
  const batch = members(w), o = options(w), refs = reservationRefs(w);
  assert.equal(GITHUB_PULL_REQUEST_BODY_LIMIT, 65_536);
  assert.equal(batchFits(o, refs)(batch), true);
  const tooMany = Array.from({ length: 1000 }, () => batch[0]!);
  assert.equal(batchFits(o, refs)(tooMany), false, "the default remains GitHub's ceiling");
  let limit = 0;
  while (!batchFits(o, refs, limit)(batch)) limit++;

  const copy = await w.run(true, { bodyLimit: limit });
  assert.equal(copy.status, 0, copy.lines.join("\n"));
  assert.deepEqual([copy.out.step, copy.out.applied, copy.out.id, copy.out.ids, copy.out.repository, copy.out.reason],
    ["copy", true, IDS[0], IDS, OPS, null]);
  const copyPr = w.pulls[0]!;
  assert.equal(copyPr.title, "chore(plan): move 2 tasks into the ops catalog");
  const copyReceipts = batch.map(m => `Remudero-Move-Copy: ${m.id} path=${m.path} blob=${m.blob} from=remudero@${publicCommit}\n` +
    `Remudero-Move-Reservation: ${m.id} ${publicCommit}\n`).join("");
  assert.equal(copyPr.body, "Each public record, byte for byte, plus one moved_from line after its id line.\n\n" + copyReceipts);
  for (const id of IDS) {
    assert.equal(blobAt(w.ops.origin.dir, `${copyPr.head}:${shard(id)}`),
      originals[id]!.replace(`- id: ${id}\n`, `- id: ${id}\n  moved_from: remudero@${publicCommit}\n`));
  }
  assert.deepEqual(copy.out.evidence, { tasks: batch.map(m => ({ id: m.id, path: m.path, reason: null, sourceCommit: publicCommit,
    sourceBlob: m.blob, reservation: publicCommit })), completed: [] });
  assert.deepEqual(w.ledger.map(row => [row.move_step, row.outcome, row.task_ids]), [["copy", "opened", IDS]]);
  assert.deepEqual([copy.out.publicCommit, copy.out.opsCommit], [publicCommit, opsCommit]);

  const copiedAt = w.merge(copyPr);
  const remove = await w.run(true, { bodyLimit: limit });
  assert.equal(remove.status, 0, remove.lines.join("\n"));
  assert.deepEqual([remove.out.step, remove.out.applied, remove.out.ids], ["remove", true, IDS]);
  const removePr = w.pulls[1]!;
  assert.equal(removePr.title, "chore(plan): move 2 tasks to the ops catalog");
  assert.equal(removePr.body, "The ops catalog holds each of these records byte for byte plus its moved_from line.\n\n" +
    batch.map(m => `Remudero-Moved-To: ${OPS}@${copiedAt} ${m.id} path=${m.path} blob=${m.blob}\n` +
      `Remudero-Move-Reservation: ${m.id} ${publicCommit}\n`).join(""));
  assert.deepEqual(removePr.files, batch.map(m => m.path));
  w.merge(removePr);
  const done = await w.run();
  assert.equal(done.out.step, "complete");
  assert.deepEqual((done.out.completed as Array<{ id: string; reservationUnchanged: boolean }>).map(m => [m.id, m.reservationUnchanged]),
    IDS.map(id => [id, true]));
  assert.equal(w.pulls.length, 2);

  await t.test("raw API errors remain named without exposing their text", async st => {
    const v = moveWorld(st, { "W1-T1": record("W1-T1") });
    await refuses(v, "unreadable_evidence", { graphql: async () => { throw new Error("private path and record bytes"); } });
  });
});
