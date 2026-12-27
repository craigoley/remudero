/**
 * W1-T19399: a booting serve takes its last analytics from a small file beside the checkpoint. MEASURED 2026-12-27 on
 * core: the checkpoint is 210 MiB, and a boot parsed all of it on its main thread, beside the server it replaces, for a
 * snapshot of a few MiB. The falsifiers: a boot that needs the large file's content, and one that shows figures of
 * another checkpoint than the one on disk.
 */
import assert from "node:assert/strict";
import { appendFileSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createAnalyticsSnapshotCache, type AnalyticsSnapshot, type AnalyticsTimer } from "#src/lib/analytics-route.js";
import { withTempDir } from "#src/lib/tmp.js";

const noTimers = (): AnalyticsTimer => ({ unref: () => {}, cancel: () => {} });
const at = (minute: number): string => new Date(Date.parse("2026-12-27T08:00:00.000Z") + minute * 60_000).toISOString();
const rows = (n: number): string => [
  { ts: at(n), task_id: "CLI", run_id: `CLI-${n}`, step: "cli.invoked", verb: `verb-${n}` },
  { ts: at(n), task_id: `W1-T${n}`, run_id: `R${n}`, step: "run.start" },
  { ts: at(n), task_id: `W1-T${n}`, run_id: `R${n}`, step: "worker.assignment",
    worker_assignment: { id: `assignment-${n}`, selected: { provider: "claude", model: "claude-sonnet-4" }, routing: { mode: "multi-provider" } } },
  { ts: at(n), task_id: `W1-T${n}`, run_id: `R${n}`, step: "verdict", verdict: "merged", lane: "run-task", model: "sonnet",
    selection_assignment_id: `assignment-${n}`, total_cost_usd: 1.5, worker_duration_ms: 2000, tokens: { input: 100, output: 20, cacheRead: 300, cacheCreation: 40 } },
].map((row) => `${JSON.stringify(row)}\n`).join("");

type Fields = Record<string, unknown>;
const all = (owner: object): Fields => Object.fromEntries(Object.getOwnPropertyNames(owner).sort().map((name) => [name, (owner as Fields)[name]]));
const hidden = (owner: object): string[] => Object.getOwnPropertyNames(owner).filter((name) => !Object.prototype.propertyIsEnumerable.call(owner, name)).sort();
const shape = (snapshot: AnalyticsSnapshot) => ({ top: all(snapshot), topHidden: hidden(snapshot), routing: all(snapshot.routingTelemetry), routingHidden: hidden(snapshot.routingTelemetry) });

async function withSaved(run: (world: { large: string; small: string; boot: () => AnalyticsSnapshot; save: () => Promise<void> }) => void | Promise<void>): Promise<void> {
  await withTempDir("analytics-boot-file", async (stateDir) => {
    let saves = 0;
    const cache = () => createAnalyticsSnapshotCache({ stateDir, offThread: true, schedule: noTimers });
    /** One more set of rows and its save: at once for a fresh thread state, at the stop for a held-back one. */
    const save = async (): Promise<void> => {
      const before = saves === 0 ? undefined : readFileSync(large, "utf8");
      appendFileSync(join(stateDir, "ledger.ndjson"), rows(++saves));
      const writer = cache();
      await writer.refresh();
      writer.stop();
      const smallNow = (): string => { try { return readFileSync(small, "utf8"); } catch { return ""; } };
      const done = (): boolean => { try { return readFileSync(large, "utf8") !== before && (JSON.parse(smallNow()) as { of: { mtimeMs: number } }).of.mtimeMs === statSync(large).mtimeMs; } catch { return false; } };
      for (let i = 0; i < 400 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 25));
      assert.ok(done(), "positive control: both files were saved");
    };
    const large = join(stateDir, ".analytics-console-v1.checkpoint.json"), small = join(stateDir, ".analytics-console-v1.boot.json");
    await save();
    await run({ large, small, save, boot: () => cache().current() });
  });
}

test("W1-T19399: the small file shows every field that the large one would", () =>
  withSaved(({ small, boot }) => {
    const fromSmall = shape(boot());
    rmSync(small);
    const fromLarge = shape(boot());
    assert.ok(fromLarge.top.usage && fromLarge.top.legacyUsage && fromLarge.topHidden.includes("abilityMap"), "positive control: hidden and recomputed fields are compared");
    assert.deepEqual(fromSmall, fromLarge);
  }));

test("W1-T19399: a boot does not read the large file when the small one belongs to it", () =>
  withSaved(({ large, small, boot }) => {
    const asOf = boot().asOf;
    writeFileSync(large, " ".repeat(statSync(large).size));
    const saved = JSON.parse(readFileSync(small, "utf8")) as { of: { mtimeMs: number } };
    saved.of.mtimeMs = statSync(large).mtimeMs;
    writeFileSync(small, JSON.stringify(saved));
    assert.ok(asOf !== null);
    assert.equal(boot().asOf, asOf, "the large file holds nothing readable now, and the boot is still warm");
  }));

test("W1-T19399: a small file of another save or format, or a damaged one, is not used", () =>
  withSaved(async ({ large, small, save, boot }) => {
    const older = readFileSync(small, "utf8");
    await save();
    const newest = boot();
    assert.ok(newest.invocationsByVerb["verb-2"], "positive control: the second save is on disk");
    const current = JSON.parse(readFileSync(small, "utf8")) as { version: number; usageVersions: string[]; of: { size: number; mtimeMs: number }; wire: unknown };
    const wrong: Array<[string, string | undefined]> = [
      ["another save's", older],
      ["cut short", older.slice(0, 200)],
      ["missing", undefined],
      ["another size", JSON.stringify({ ...current, wire: (JSON.parse(older) as typeof current).wire, of: { ...current.of, size: current.of.size + 1 } })],
      ["another time", JSON.stringify({ ...current, wire: (JSON.parse(older) as typeof current).wire, of: { ...current.of, mtimeMs: current.of.mtimeMs - 1 } })],
      ["another format", JSON.stringify({ ...current, wire: (JSON.parse(older) as typeof current).wire, version: current.version + 1 })],
      ["another usage format", JSON.stringify({ ...current, wire: (JSON.parse(older) as typeof current).wire, usageVersions: ["usage-v0"] })],
    ];
    for (const [name, text] of wrong) {
      if (text === undefined) rmSync(small);
      else writeFileSync(small, text);
      const served = boot();
      assert.equal(served.asOf, newest.asOf, name);
      assert.ok(served.invocationsByVerb["verb-2"], name);
    }
    writeFileSync(small, JSON.stringify(current));
    rmSync(large);
    assert.equal(boot().asOf, null, "and without a large file the boot is cold, as before");
  }));
