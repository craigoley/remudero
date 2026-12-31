import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import { growPrivateRiskReplayAtMeasurement } from "#src/lib/judge-calibration.js";
import { captureSettledRiskInput, riskExamStore } from "#src/lib/judge-replay-settled-corpus.js";
import { appendLedger } from "#src/lib/ledger.js";
import { ledgerPathFor } from "#src/lib/ledger-path.js";
import { loadMounts, mountsPath } from "#src/lib/mounts.js";
import { policyPath } from "#src/lib/policy.js";
import { examineRiskJudge, learnedJudgeForHead, type RiskExamHost } from "#src/lib/risk-judge-exam-run.js";
import { TRIAL_MIN_LABELS } from "#src/lib/risk-judge-trial.js";
import { buildRiskJudgePrompt, parseRiskJudgeResponse, readRiskPolicy, resolveRiskJudgeRoleMount, riskJudgeSpendCollector, runRiskJudge } from "#src/lib/risk-judge.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const DAY = 24 * 60 * 60_000;
/** Long past, so that no stored prompt is ever older than the simulated day. */
const START = Date.parse("2026-06-01T00:00:00.000Z");
const MOUNT = resolveRiskJudgeRoleMount(loadMounts(mountsPath(REPO_ROOT)));
const POLICY = readRiskPolicy(policyPath(REPO_ROOT));

/** `unsure` is a sound change that the model lets go at 0.62: policy's limit of 0.7 makes it a false alarm. `sly` is a fault it rules on alike. */
type Kind = "sound" | "unsure" | "fault" | "sly";
const patchOf = (n: number): string => ["@@ -10,6 +10,10 @@ export function read(path: string) {", `+  const MAX_READ_BYTES = ${4000 + n};`, "+  if (size(file) > MAX_READ_BYTES) {",
  `+    throw new Error("too big ${n}");`, "+  }", "   return file;"].join("\n");

/** A stand-in model. It is unsure about every change until it sees the diff, and it finds each planted fault. */
function model(prompt: string): string {
  const [, kind, n] = /Change <(\w+)-(\d+)>/.exec(prompt)!;
  const planted = !prompt.includes(patchOf(Number(n)));
  const [verdict, confidence] = !prompt.includes("THE DIFF (W1-T7724 ") ? ["low", 0.3] : planted || kind === "fault" ? ["high", 0.9] : ["low", kind === "sound" ? 0.9 : 0.62];
  return `RISK_VERDICT: ${verdict}\nRISK_CONFIDENCE: ${confidence}\nRISK_REASON: r`;
}

/** The whole loop over its real gate, ledger, store and daily measurement: only the model, the clock and the labels are made up. */
function life(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "rmd-judge-life-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "state"));
  const config = { root } as Config;
  const location = { stateDir: join(root, "state"), repoRoot: REPO_ROOT };
  let day = 0;
  let n = 0;
  const log = (step: string, fields: Record<string, unknown>) =>
    appendLedger(ledgerPathFor(config), { run_id: "LIFE", task_id: "LIFE", ts: fixedClock(START + day * DAY).iso(), step, ...fields });

  /** One pull request at the live gate: a go-ahead merges, and a stop gets its label unless nobody looks. */
  const change = async (kind: Kind, labelled: boolean): Promise<void> => {
    const pr_number = ++n;
    const head_sha = n.toString(16).padStart(8, "1").padEnd(40, "0");
    const on = { pr_number, head_sha, pr_url: `https://github.com/acme/app/pull/${n}` };
    const view = { files: [{ path: "src/read.ts", additions: 4, deletions: 0, patch: patchOf(n) }], truncated: false };
    const spend = riskJudgeSpendCollector();
    let ruledOn: string | undefined;
    let input_digest: unknown;
    const { action } = await runRiskJudge({ change: { description: `Change <${kind}-${n}>` }, gatesState: {}, planContext: {}, headSha: head_sha, prNumber: n }, {
      judge: async (input) => {
        ruledOn = buildRiskJudgePrompt(input);
        const outcome = parseRiskJudgeResponse(model(ruledOn));
        assert.equal(outcome.kind, "parsed");
        return outcome.verdict;
      },
      escalate: () => "url", spend, captureInput: (prompt = ruledOn) => (prompt === undefined ? undefined : captureSettledRiskInput(location, prompt)),
      log: (step, fields) => { input_digest = fields?.input_digest ?? input_digest; log(step, { ...fields, ...on }); },
      diffSource: { read: async () => view, inputBudgetChars: () => 50_000 },
      learned: learnedJudgeForHead({
        location, policy: () => POLICY, mount: () => MOUNT, headSha: head_sha, prompt: () => ruledOn, spend, clock: fixedClock(START + day * DAY),
        spawn: (async (args) => ({ text: model(args.prompt), costUsd: 0.002, numTurns: 1 })) as RiskExamHost["spawn"], at: () => ({ cwd: root, settingsFile: "s.json" }),
      }),
    }, { confidenceThreshold: POLICY.confidenceThreshold });
    if (action.kind === "proceed") log("pr.terminal", { ...on, state: "merged", merged_at: fixedClock(START + day * DAY).iso() });
    if (labelled && (action.kind === "escalate" || kind === "sly")) {
      log("risk_judge.stop_checked", { ...on, input_digest, pull_request: `acme/app#${n}`, label: kind === "unsure" ? "false_alarm" : "confirmed", decided_by: "main_check", findings: ["f"], reasons: ["r"] });
    }
  };
  return {
    state: () => riskExamStore(location).readState(),
    rows: (step: string) => readFileSync(ledgerPathFor(config), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>).filter((row) => row.step === step),
    /** So many days of these changes, each day with the measurement that ends it. */
    live: async (days: number, kinds: readonly Kind[], labelled = true): Promise<void> => {
      for (const last = day + days; day < last; day++) {
        for (const kind of kinds) await change(kind, labelled);
        const clock = fixedClock(START + (day + 1) * DAY - 1);
        await growPrivateRiskReplayAtMeasurement(config, clock, REPO_ROOT);
        await examineRiskJudge(config, REPO_ROOT, clock, {
          spawn: (async (args) => ({ text: args.prompt.startsWith("A risk judge reads") ? "LESSON: Read the whole change first." : model(args.prompt), costUsd: 0.002, numTurns: 1 })) as RiskExamHost["spawn"],
          usage: async () => ({ weekly: [{ label: "all models", percentUsed: 10 }] }) as unknown as Awaited<ReturnType<RiskExamHost["usage"]>>,
        });
      }
    },
  };
}
/** Enough of each kind of case for an exam once the sound changes are a week old. */
const BUSY: readonly Kind[] = [...Array.from({ length: 40 }, () => "sound" as const), ...Array.from({ length: 30 }, () => "unsure" as const), "fault"];

test("W1-T19755 criterion 3: the loop learns a limit from its own ledger, puts it to work, and takes it back when a fault gets by", async (t) => {
  const { live, state, rows } = life(t);
  await live(1, BUSY);
  await live(8, ["sound"]);
  assert.deepEqual([state().learned?.name, state().learned?.phase], ["limit 0.6", "trial"]);
  await live(13, ["sound", "unsure"]);
  assert.equal(state().learned?.phase, "trial");
  await live(3, ["sound", "unsure"]);
  assert.equal(state().learned?.phase, "live");
  const passed = rows("risk_judge.learned_changed").at(-1)!;
  assert.deepEqual([passed.to, passed.stops_labelled as number >= TRIAL_MIN_LABELS], ["live", true], "the row says on how many labels the trial ended well");
  assert.equal(rows("risk_judge.learned_checked").some((row) => row.result === "held"), true);
  // It lets go what policy's limit stopped, and the gate says whose ruling that was.
  const newest = rows("risk_judge.decision").at(-1)!;
  assert.deepEqual([newest.action, newest.old_action, newest.learned], ["proceed", "escalate", "limit 0.6"]);

  await live(1, ["sly"]);
  assert.deepEqual([state().learned, state().barredLimit], [undefined, 0.6]);
  assert.match(String(rows("risk_judge.learned_changed").at(-1)!.reason), /let 1 confirmed faults go/);
});

test("W1-T19755 criterion 4: invariant:no-trial-passes-on-missing-labels when the labels stop, the judge of plan/policy.yaml comes back", async (t) => {
  const { live, state, rows } = life(t);
  await live(1, BUSY);
  await live(8, ["sound"]);
  const { since } = state().learned!;
  await live(27, ["sound", "unsure"], false);
  assert.equal(state().learned?.phase, "trial");
  await live(2, ["sound", "unsure"], false);
  assert.equal(state().learned, undefined);
  const back = rows("risk_judge.learned_changed");
  assert.deepEqual([back.length, back[0]!.to, back[0]!.now_rules, back[0]!.stops_labelled], [1, "back", "policy", 0], since);
  assert.match(String(back[0]!.reason), /too little evidence in four weeks: 0 of 5 stops labelled/);
});
