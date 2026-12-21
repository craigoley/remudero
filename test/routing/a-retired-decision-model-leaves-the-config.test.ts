/**
 * W1-T17480 — Microsoft retires Decision-1 on 2027-02-04, so the risk judge's decision shadow moves to its successor,
 * Microsoft-Decision-1.1 (systemone-1-1-eastus2, deployment decision-1-1), and the decision-1 row leaves the config.
 * Every other judge row keeps the shadow arm it resolved on origin/main before this change.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { loadMounts, mountsPath } from "#src/lib/mounts.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const TABLE = readFileSync(mountsPath(REPO_ROOT), "utf8");
const MOUNTS = loadMounts(mountsPath(REPO_ROOT));
const AUTO = { provider: "auto", deployment: "auto" };
const DEEPSEEK_FALLBACK = { provider: "cash", deployment: "DeepSeek-V4-Flash" };

test("W1-T17480 criterion 1: a retired decision model leaves the config: the risk judge shadows on decision-1-1", () => {
  const risk = MOUNTS.risk_judge!;
  assert.equal(risk.shadow?.provider, "decisions");
  assert.ok(risk.shadow?.provider === "decisions");
  assert.equal(risk.shadow.candidate.name, "systemone-1-1-eastus2");
  assert.equal(risk.shadow.deployment, "decision-1-1");
  assert.equal(risk.shadow.candidate.shape, "microsoft-systemone");
  assert.deepEqual({ model: risk.model, effort: risk.effort, maxTurns: risk.maxTurns, contextBudget: risk.contextBudget, provider: risk.provider },
    { model: "haiku", effort: "low", maxTurns: 400, contextBudget: 60000, provider: undefined }, "only the shadow changed");
  // The retired model is gone: no decision_models row deploys decision-1, and its row name is declared nowhere.
  const declared = Object.values(MOUNTS.decision_models ?? {});
  assert.ok(declared.length > 0, "positive control: the live file declares decision models");
  assert.deepEqual(declared.filter((c) => c.deployment === "decision-1").map((c) => c.name), []);
  assert.equal(MOUNTS.decision_models?.["systemone-eastus2"], undefined);
  assert.match(TABLE, /^risk_judge: \{.*, shadow: systemone-1-1-eastus2 \}$/m);
});

test("W1-T17480 criterion 3: a retired decision model leaves the config: other judge rows keep their shadow", () => {
  // Each arm as origin/main resolved it before W1-T17480 (risk_judge and fix_progress_judge are the rows it changes).
  assert.deepEqual(MOUNTS.verify_human_judge?.shadow, AUTO);
  assert.deepEqual(MOUNTS.ci_judge?.shadow, { ...AUTO, fallback: DEEPSEEK_FALLBACK });
  for (const [name, row] of Object.entries({ judge: MOUNTS.judge, escalation_judge: MOUNTS.escalation_judge,
    machine_filing_judge: MOUNTS.machine_filing_judge, feedback_summary: MOUNTS.feedback_summary })) {
    assert.notEqual(row, undefined, name);
    assert.equal(Object.hasOwn(row!, "shadow"), false, `${name} had no shadow on origin/main and still has none`);
  }
  assert.deepEqual(MOUNTS.judge_shadows, { "refresh-value": AUTO, "quiet-worker-watchdog": AUTO, "head-rehome": AUTO, "typed-judgment": AUTO });
  assert.equal(MOUNTS.judge_primaries, undefined);
  // The fix-progress pool still draws auto with its fallback, and leaves out no member: the one it excluded has retired.
  assert.deepEqual(MOUNTS.fix_progress_judge?.shadow, { ...AUTO, fallback: DEEPSEEK_FALLBACK });
});
