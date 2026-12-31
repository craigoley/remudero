import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { restoreProcessEnv, setProcessEnv } from "#test/helpers/process-env.js";

type Defect = { criterion: number; proof: string; defect: string; why: string };
type Verdict = { ok: boolean; defect?: string; defects?: Defect[]; message: string };
// @ts-expect-error The JavaScript gate has no declaration file.
const { evaluateGate, bodyProofTargetMissing, main } = await import("#scripts/acceptance-author-gate.mjs") as {
  evaluateGate: (input: { body: string; criteriaFromHeadPlan?: boolean; rule15Verdict?: { refused: boolean; reason: string } }) => Verdict;
  bodyProofTargetMissing: (criteria: { claim: string; proof: string }[]) => Verdict | undefined;
  main: (args: string[], options: { root: string }) => void;
};

const missingProofs = [1, 2, 3].map(n => `grep: target-${n} in absent-w1-t9236-${n}.ts`);
const bodyFor = (proofs: string[]) =>
  `## Acceptance\n\n${proofs.map((proof, i) => `- claim: criterion ${i + 1}\n  proof: ${JSON.stringify(proof)}`).join("\n")}\n`;

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "rmd-w1-t9236-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const eventPath = join(dir, "event.json");
  const summaryPath = join(dir, "summary.md");
  writeFileSync(join(dir, "CLAUDE.md"), "instructions\n");
  const run = (body: string, actions: boolean, summary = summaryPath, cli = false) => {
    writeFileSync(eventPath, JSON.stringify({ pull_request: { body, user: { login: "a-human" } } }));
    const env: NodeJS.ProcessEnv = { ...process.env, GITHUB_EVENT_PATH: eventPath, GITHUB_STEP_SUMMARY: summary };
    delete env.GITHUB_ACTIONS;
    if (actions) env.GITHUB_ACTIONS = "true";
    if (cli) {
      const source = 'import { main } from "#scripts/acceptance-author-gate.mjs"; main([], { root: process.argv[1] });';
      const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", source, dir], {
        cwd: REPO_ROOT, env, encoding: "utf8", timeout: 60_000,
      });
      assert.ifError(result.error);
      assert.equal(result.signal, null);
      return result;
    }
    const priorEnv = { ...process.env };
    const priorExit = process.exitCode;
    const priorOut = console.log;
    const priorErr = console.error;
    const priorWrite = process.stdout.write;
    let stdout = "", stderr = "";
    try {
      setProcessEnv(t, {
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_STEP_SUMMARY: summary,
        GITHUB_ACTIONS: actions ? "true" : undefined,
      });
      console.log = (...args: unknown[]) => { stdout += args.join(" ") + "\n"; };
      console.error = (...args: unknown[]) => { stderr += args.join(" ") + "\n"; };
      process.stdout.write = ((chunk: string | Uint8Array) => {
        stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
        return true;
      }) as typeof process.stdout.write;
      main([], { root: dir });
      return { stdout, stderr, status: process.exitCode };
    } finally {
      restoreProcessEnv(priorEnv);
      process.exitCode = priorExit;
      console.log = priorOut;
      console.error = priorErr;
      process.stdout.write = priorWrite;
    }
  };
  return { run, summaryPath, dir };
}

test("W1-T9236: a refusal names every failing proof, not only the first", t => {
  const body = bodyFor(missingProofs);
  const verdict = evaluateGate({ body });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.defect, "grep-proof-target-missing");
  assert.equal(verdict.defects?.length, 3);
  missingProofs.forEach((proof, i) => {
    const defect = verdict.defects![i];
    assert.deepEqual({ criterion: defect.criterion, proof: defect.proof, defect: defect.defect }, {
      criterion: i + 1, proof, defect: "grep-proof-target-missing",
    });
    assert.match(defect.why, /does not exist at this head/);
    assert.ok(verdict.message.includes(`absent-w1-t9236-${i + 1}.ts`));
  });
  const direct = bodyProofTargetMissing(missingProofs.map(proof => ({ claim: "missing target", proof })));
  assert.deepEqual(direct, verdict);

  const mixed = evaluateGate({ body: bodyFor([
    missingProofs[0], "grep: `WRAPPED` in CLAUDE.md", "demonstration: observe the console", missingProofs[2],
  ]) });
  assert.equal(mixed.ok, false);
  assert.deepEqual(mixed.defects?.map(({ criterion, defect }) => ({ criterion, defect })), [
    { criterion: 1, defect: "grep-proof-target-missing" },
    { criterion: 4, defect: "grep-proof-target-missing" },
    { criterion: 2, defect: "proof-shape" },
    { criterion: 3, defect: "proof-shape" },
  ]);
  assert.match(mixed.defects![2].why, /wraps its grep pattern/);
  assert.match(mixed.defects![3].why, /cannot execute/);
  const earlierShape = evaluateGate({ body: bodyFor(["grep: `WRAPPED` in CLAUDE.md", missingProofs[0]]) });
  assert.equal(earlierShape.defect, "grep-proof-target-missing", "missing targets retain refusal precedence");
  assert.equal(earlierShape.defects?.[0].defect, earlierShape.defect);
  assert.equal(evaluateGate({ body, criteriaFromHeadPlan: true }).ok, true);
  assert.deepEqual(evaluateGate({ body, rule15Verdict: { refused: true, reason: "split the diff" } }), {
    ok: false, defect: "rule-15-split", message: "split the diff",
  });

  const { run } = fixture(t);
  const local = run(body, false);
  assert.equal(local.status, 1);
  assert.equal(local.stdout, "");
  assert.equal(local.stderr, `acceptance-author-gate: REFUSED (${verdict.defect}) — ${verdict.message}\n`);
});

test("W1-T9236: a refusal writes one error annotation listing every defect", t => {
  const { run, dir, summaryPath } = fixture(t);
  const proofs = [...missingProofs, "grep: `100%|<wrapped>` in CLAUDE.md", "demonstration: observe\r\n::warning::injected"];
  const body = bodyFor(proofs);
  const result = run(body, true, summaryPath, true);
  assert.equal(result.status, 1, result.stderr);
  const commands = result.stdout.trimEnd().split("\n");
  assert.equal(commands.length, 1, result.stdout);
  assert.ok(commands[0].startsWith("::error title=acceptance-author-gate (grep-proof-target-missing)::"));
  const message = commands[0].split("::").slice(2).join("::");
  const decoded = message.replaceAll("%0D", "\r").replaceAll("%0A", "\n").replaceAll("%25", "%");
  for (const defect of evaluateGate({ body }).defects!) {
    assert.ok(decoded.includes(`criterion ${defect.criterion}: ${defect.proof} (${defect.defect}) — ${defect.why}`), decoded);
  }
  assert.ok(message.includes("%25"), message);
  assert.ok(message.includes("%0D%0A"), message);
  assert.ok(message.includes("%0A"), message);
  assert.doesNotMatch(result.stdout, /\n::warning::/);

  const noSummary = run(bodyFor(missingProofs), true, "");
  assert.equal(noSummary.status, 1);
  assert.equal(noSummary.stdout.match(/^::error /gm)?.length, 1);
  const failedSummary = run(bodyFor(missingProofs), true, dir);
  assert.equal(failedSummary.status, 1);
  assert.equal(failedSummary.stdout.match(/^::error /gm)?.length, 1);
  assert.match(failedSummary.stderr, /could not write step summary:.*EISDIR/);

  const structural = run("no acceptance block", true);
  assert.equal(structural.status, 1);
  assert.match(structural.stdout, /^::error title=acceptance-author-gate \(no-header\)::/);
});

test("W1-T9236: a refusal writes a step summary row per defect", t => {
  const { run, summaryPath } = fixture(t);
  const proofs = [...missingProofs, "grep: `100%|<wrapped>` in CLAUDE.md", "demonstration: observe\r\nthe console"];
  const body = bodyFor(proofs);
  writeFileSync(summaryPath, "Earlier step content\n");
  const result = run(body, true);
  assert.equal(result.status, 1, result.stderr);
  const summary = readFileSync(summaryPath, "utf8");
  assert.ok(summary.startsWith("Earlier step content\n"));
  const rows = summary.split("\n").filter(line => /^\| [0-9]+ \|/.test(line));
  const defects = evaluateGate({ body }).defects!;
  assert.ok(defects, "the refusal supplies structured defects");
  assert.equal(rows.length, defects.length);
  defects.forEach(({ criterion }, i) => {
    assert.ok(rows[i].startsWith(`| ${criterion} | `));
    assert.equal(rows[i].split("|").length, 5, rows[i]);
    const reason = i < 3 ? /does not exist at this head/ : i === 3 ? /wraps its grep pattern/ : /cannot execute/;
    assert.match(rows[i].split("|")[3], reason, "each row carries its own defect's reason");
  });
  missingProofs.forEach(proof => assert.ok(summary.includes(proof)));
  assert.match(summary, /&#124;&lt;wrapped&gt;/);
  assert.match(summary, /observe<br>the console/);
  assert.match(summary, /Point the proof at the file's current path/);

  writeFileSync(summaryPath, "");
  const local = run(body, false);
  assert.equal(local.status, 1);
  assert.equal(local.stdout, "");
  assert.equal(readFileSync(summaryPath, "utf8"), "");
  rmSync(summaryPath);
  run(body, false);
  assert.equal(existsSync(summaryPath), false);

  const valid = run(bodyFor(["grep: instructions in CLAUDE.md"]), true);
  assert.equal(valid.status, 0, valid.stderr);
  assert.match(valid.stdout, /^acceptance-author-gate: OK/);
  assert.equal(valid.stderr, "");
  assert.equal(existsSync(summaryPath), false);
});
