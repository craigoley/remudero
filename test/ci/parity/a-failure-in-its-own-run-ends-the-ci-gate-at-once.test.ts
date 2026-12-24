import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
// @ts-expect-error -- plain .mjs script, no .d.ts; runs unmodified via the shared tsx loader.
import { CONTRACT_PATH, contractRun } from "#scripts/ci-gate-from-contract.mjs";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const OWN_RUN = "5001";
const OTHER_RUN = "6001";

type Row = { name: string; conclusion: string; details_url?: string; external_id?: string };

const job = (name: string, conclusion: string, run: string): Row => ({
  name,
  conclusion,
  details_url: `https://github.com/example/example/actions/runs/${run}/job/7`,
  external_id: "0f3c",
});
/** A posted row's stored details_url names the check, never the Actions run. */
const posted = (name: string, conclusion: string, run: string): Row => ({
  name,
  conclusion,
  details_url: "https://github.com/example/example/runs/9",
  external_id: `run:${run}:1:job:7`,
});

/** Runs ci-gate.yml's real step. Reads answer `first` until the gate sleeps, then `later`; `sleep`
 *  advances a fake clock, so `waited` is the seconds the gate would have held. */
function gate(first: Row[], later: Row[] = first, runId: string = OWN_RUN) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}ci-gate-own-run-`));
  const shim = ghShim([{ when: "/check-runs", stdoutFile: join(dir, "page") }], { parent: dir });
  try {
    const page = (rows: Row[]) =>
      JSON.stringify([
        { check_runs: rows.map((row, id) => ({ id, status: "completed", started_at: "2026-12-21T21:00:00Z", ...row })) },
      ]);
    writeFileSync(join(dir, "page"), page(first));
    writeFileSync(join(dir, "later"), page(later));
    writeFileSync(join(dir, "clock"), "0\n");
    const bin = (name: string, body: string) =>
      writeFileSync(join(dir, name), `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n`, { mode: 0o755 });
    bin("date", `cat "${dir}/clock"`);
    bin("sleep", `echo $(( $(cat "${dir}/clock") + $1 )) > "${dir}/clock"\ncp "${dir}/later" "${dir}/page"`);
    const { env, script } = contractRun(readFileSync(join(REPO_ROOT, CONTRACT_PATH), "utf8"));
    const result = spawnSync("bash", ["--noprofile", "--norc", "-euo", "pipefail", "-c", script], {
      encoding: "utf8",
      env: {
        ...process.env,
        ...env,
        PATH: `${shim.dir}:${dir}:${process.env.PATH}`,
        REPO: "example/example",
        SHA: "deadbeef",
        GATE_EVENT: "",
        HEAD_REF: "",
        GITHUB_RUN_ID: runId,
        REQUIRED: JSON.stringify([...new Set(first.map((row) => row.name))]),
      },
    });
    return {
      status: result.status,
      out: `${result.stdout}${result.stderr}`,
      waited: Number(readFileSync(join(dir, "clock"), "utf8")),
      window: Number(env.GRACE_WINDOW_SECONDS),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("W1-T17711 criterion 1: a failed job or posted check of the gate's own run ends it red without a wait", () => {
  for (const row of [job("ci", "failure", OWN_RUN), posted("lint-plan", "failure", OWN_RUN)]) {
    const { status, out, waited } = gate([row, job("License Review", "success", OTHER_RUN)]);
    assert.equal(status, 1, out);
    assert.equal(waited, 0, out);
    assert.match(out, new RegExp(`no grace window[^\\n]*\\n  - ${row.name}\\n`));
    assert.match(out, new RegExp(`required check\\(s\\) FAILED[^\\n]*\\n  - ${row.name}\\n`));
  }
});

test("W1-T17711 criterion 2: a failure in another workflow's run keeps the window and still clears when its re-run passes", () => {
  for (const make of [job, posted]) {
    const cleared = gate([make("commitlint", "failure", OTHER_RUN)], [make("commitlint", "success", OTHER_RUN)]);
    assert.equal(cleared.status, 0, cleared.out);
    assert.ok(cleared.waited > 0, cleared.out);
    const held = gate([make("commitlint", "failure", OTHER_RUN)]);
    assert.equal(held.status, 1, held.out);
    assert.ok(held.waited >= held.window, held.out);
    assert.equal(gate([make("commitlint", "failure", OWN_RUN)]).waited, 0, "the same failure from the gate's own run waits for nothing");
  }
});

test("W1-T17711 criterion 3: with failures in both, the own-run failure decides and the gate names every failed check", () => {
  const { status, out, waited } = gate([job("ci", "failure", OWN_RUN), job("commitlint", "failure", OTHER_RUN)]);
  assert.equal(status, 1, out);
  assert.equal(waited, 0, out);
  assert.match(out, /no grace window[^\n]*\n {2}- ci\n(?! {2}- )/);
  assert.match(out, /required check\(s\) FAILED[^\n]*\n(?: {2}- (?:ci|commitlint)\n){2}/);
});

test("W1-T17711 criterion 4: a failed check whose run cannot be read keeps the window", () => {
  const unread: Array<[Row, string]> = [
    [{ name: "ci", conclusion: "failure" }, OWN_RUN],
    [{ name: "ci", conclusion: "failure", details_url: "https://example.com/build/5001" }, OWN_RUN],
    [{ name: "ci", conclusion: "failure", external_id: "job:7" }, OWN_RUN],
    [job("ci", "failure", OWN_RUN), ""],
  ];
  for (const [row, runId] of unread) {
    const { status, out, waited, window } = gate([row], [row], runId);
    assert.equal(status, 1, out);
    assert.ok(waited >= window, out);
  }
  assert.equal(gate([job("ci", "failure", OWN_RUN)]).waited, 0, "the same check with a readable run waits for nothing");
});
