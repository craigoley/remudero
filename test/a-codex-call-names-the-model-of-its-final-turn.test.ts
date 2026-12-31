import "#test/setup/tmp-hygiene.js";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import type { Config } from "#src/lib/config.js";
import { CODEX_SERVED_MODEL_REASON, CodexJsonlAccumulator, spawnCodexWorker } from "#src/lib/worker-provider.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const requested = "gpt-6-luna";
const terra = "gpt-6.1-terra";
const threadId = "codex-final-turn";
const start = { type: "turn.started" };
const unnamed = { servedModel: null, servedModelReason: CODEX_SERVED_MODEL_REASON };
type Event = Record<string, unknown>;

function reroute(model: string): Event {
  return { type: "item.completed", item: { type: "error", message: `model rerouted: ${requested} -> ${model} (HighRiskCyberActivity)` } };
}

function turn(...events: Event[]): Event[] {
  return [start, ...events, { type: "item.completed", item: { type: "agent_message", text: "done" } },
    { type: "turn.completed", usage: { input_tokens: 3, cached_input_tokens: 0, output_tokens: 2 } }];
}

function jsonl(events: Event[]): string {
  return events.map(event => JSON.stringify(event) + "\n").join("");
}

async function runCodex(events: Event[], sessionModel?: string) {
  const root = mkdtempSync(join(tmpdir(), "rmd-codex-final-turn-"));
  const home = join(root, "codex-home");
  try {
    if (sessionModel !== undefined) {
      const day = join(home, "sessions", "2026", "12", "31");
      mkdirSync(day, { recursive: true });
      writeFileSync(join(day, `rollout-test-${threadId}.jsonl`),
        jsonl([{ type: "turn_context", payload: { model: sessionModel } }]));
    }
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    });
    const result = await spawnCodexWorker({
      workerHome: join(root, "home"), cwd: REPO_ROOT, prompt: "review",
      settingsFile: join(REPO_ROOT, "settings", "worker.json"), tools: ["Read"],
      containment: {
        spawn: () => {
          setImmediate(() => {
            child.stdout.end(jsonl([{ type: "thread.started", thread_id: threadId }, ...events]));
            setImmediate(() => child.emit("exit", 0));
          });
          return { process: child as never, pid: 31_337 };
        },
        teardown: () => {},
      },
    }, {
      claudeBin: "/unused/claude", root,
      workerProviders: { enabled: ["codex"], codexBin: "/bin/sh", codexModel: requested, codexHome: home },
    } as Config, { model: requested, effort: "low" });
    assert.equal(result.isError, false, result.stderr);
    return result;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("W1-T14208 criterion 1: an unnamed final turn does not inherit an earlier reroute", async () => {
  const result = await runCodex([...turn(reroute(terra)), ...turn()]);
  assert.equal(result.numTurns, 2);
  assert.equal(result.servedModel, unnamed.servedModel);
  assert.equal(result.servedModelReason, unnamed.servedModelReason);
  assert.equal(result.servedModelSource, undefined);
});

test("W1-T14208 criterion 2: the final turn supplies its own reroute and one-turn attribution still works", async () => {
  const last = "gpt-5.3-codex";
  const bothRerouted = [...turn(reroute(terra)), ...turn(reroute(last))];
  const finalRerouted = await runCodex(bothRerouted);
  assert.equal(finalRerouted.servedModel, last);
  assert.equal(finalRerouted.servedModelSource, "codex-exec-stream");
  const finalUnnamed = await runCodex([...bothRerouted, ...turn()], requested);
  assert.equal(finalUnnamed.servedModel, unnamed.servedModel);
  assert.equal(finalUnnamed.servedModelReason, unnamed.servedModelReason);
  assert.equal((await runCodex([...turn(), ...turn(reroute(last))])).servedModel, last);
  assert.equal((await runCodex(turn(reroute(terra)))).servedModel, terra);
  assert.equal((await runCodex(turn(reroute(terra), reroute(last)))).servedModel, last);
  const plain = await runCodex(turn());
  assert.equal(plain.servedModel, unnamed.servedModel);
  assert.equal(plain.servedModelReason, unnamed.servedModelReason);
  const sessionNamed = await runCodex(turn(), requested);
  assert.equal(sessionNamed.servedModel, requested);
  assert.equal(sessionNamed.servedModelSource, "codex-session-file");
});

test("W1-T14208 criterion 3: an interrupted attempt only names a model observed in the current turn", () => {
  const stdout = new CodexJsonlAccumulator(0);
  stdout.push(jsonl(turn(reroute(terra))));
  assert.deepEqual(stdout.observedServedModel(), { servedModel: terra });
  stdout.push(jsonl([start]));
  assert.deepEqual(stdout.observedServedModel(), unnamed);
  const last = "gpt-5.3-codex";
  stdout.push(jsonl([reroute(last)]));
  assert.deepEqual(stdout.observedServedModel(), { servedModel: last });
});
