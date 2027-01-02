/** Fresh, private case-file snapshot for the nightly fleet refresh: every called task. No publication or routing. */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { readFieldTrialsLedger } from "../src/lib/field-trials-flow.ts";
import { systemClock } from "../src/lib/clock.ts";
import { caseFileCommand, parseCasePrSnapshot } from "../src/lib/report-commands.ts";
import { ghTextAsync } from "../src/lib/github-transport.ts";
import { refreshInstallationToken, startInstallationTokenRefresh } from "../src/lib/github-app.ts";
import { loadPlan } from "../src/lib/plan.ts";
import { resolveRepoLayout } from "../src/lib/repo-layout.ts";
import { readTaskCaseLedgers } from "../src/lib/task-case-file.ts";
import { buildFieldTrialsCaseFiles, CaseFileTokenRefused, caseLedgerWindowDays, creditsTask, ghPrListingPage, parseCarry,
  readCaseFileCatalog, readCaseFileOpsCatalog } from "../src/lib/field-trials-case-files.ts";
import { isMainModule } from "./lib/argv.mjs";

export async function main(_argv = process.argv.slice(2), { startTokenRefresh = startInstallationTokenRefresh,
  buildCaseFiles = buildFieldTrialsCaseFiles, runCaseFileCommand = caseFileCommand,
  error = console.error, log = console.log } = {}) {
const repoRoot = process.env.RMD_FIELD_TRIALS_REPO_ROOT ?? "/app";
const stateDir = process.env.RMD_FIELD_TRIALS_CORE_LEDGER ?? "/home/node/Remudero/state";
const out = process.env.RMD_FIELD_TRIALS_CASE_OUT ?? join(stateDir, "field-trials", "case-files-latest.json");
// W1-T14602: what the last build learned (PR links, finished PR reads), so tonight reads only what changed.
const carryPath = join(dirname(out), "case-files-carry.json");

const read = await readFieldTrialsLedger(stateDir);
if (read.state === "unavailable") throw new Error(`field-trials case-file ledger unavailable: ${read.reason}`);
const plan = loadPlan(resolveRepoLayout(repoRoot).planMonolith);
// W1-T14906: a pass can outlive one installation token, so the token is renewed before it expires until the pass ends.
const tokenLoop = startTokenRefresh({ log: undefined, env: process.env });
if (tokenLoop.armed) {
  const token = await tokenLoop.firstResult;
  if (!token.ok) error(`field-trials case-files: GitHub App token unavailable (${token.reason}); exact PR reads may be unavailable`);
}
const remint = tokenLoop.armed ? () => refreshInstallationToken({ env: process.env }) : undefined;
// W1-T14717: new core tasks are filed in the ops catalog, so select from both; a refused read falls back to the
// daemon's last good snapshot (W1-T14564) and is named in the summary either way.
const catalog = await readCaseFileCatalog(plan, () => readCaseFileOpsCatalog(stateDir));
let carry;
try { carry = parseCarry(JSON.parse(readFileSync(carryPath, "utf8"))); } catch { carry = undefined; }

let unread = [];
const result = await buildCaseFiles(
  { rows: read.rows, planIds: catalog.planIds, carry, opsCatalog: catalog.opsCatalog },
  // W1-T14728: one REST listing of every PR, newest update first, in place of a search per task.
  ghPrListingPage(ghTextAsync, "craigoley/remudero"),
  async (number) => JSON.parse(await ghTextAsync(["pr", "view", String(number), "--repo", "craigoley/remudero",
    "--json", "number,url,state,headRefOid,headRefName,body,mergedAt,statusCheckRollup"])),
  { nowIso: () => systemClock.iso(), sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)), remint },
  async ({ selected, prNumbers, prReads, oldestCallTs }) => {
    const projection = new Map();
    const parsed = new Map();
    for (const taskId of selected) {
      const number = prNumbers.get(taskId);
      const pr = prReads.get(number);
      parsed.set(number, pr ? parseCasePrSnapshot(pr.raw, pr.readAt) : { state: "unavailable", reason: "github-exact-pr-read-failed" });
      const raw = pr?.raw;
      const credited = raw && creditsTask(raw, taskId);
      const source = credited ? String(raw.body ?? "").split(/\r?\n/).includes(`Remudero-Task: ${taskId}`)
        ? "trailer" : "head-branch" : "none";
      projection.set(taskId, { taskId, status: raw?.state === "MERGED" && credited ? "merged"
        : raw?.state === "OPEN" ? "review" : "blocked", merged: raw?.state === "MERGED" && credited,
      source, prNumber: number, prUrl: raw?.url });
    }
    let printed = "";
    const code = await runCaseFileCommand(["--tasks", selected.join(","), "--json"], {
      // W1-T20777: every GitHub read is done before this command starts, and its log read alone takes many minutes.
      githubDeadlineMs: Number.POSITIVE_INFINITY,
      repoRoot, stateDir, resolveOwnerRepo: () => ({ owner: "craigoley", repo: "remudero" }), readTask: catalog.readTask,
      // The ledger read reaches back to the oldest selected call, so no called run falls outside its case file.
      readLedgers: async (dir, taskIds, asOf) => {
        const ledgers = await readTaskCaseLedgers(dir, taskIds, asOf, { windowDays: caseLedgerWindowDays(asOf, oldestCallTs) });
        unread = ledgers.values().next().value?.unread ?? [];
        return ledgers;
      },
      readProjection: (task) => projection.get(task.id), readPr: (number) => parsed.get(number),
      out: (line) => { printed = line; },
    });
    if (code !== 0) throw new Error(`field-trials case-file command refused (${code})`);
    return JSON.parse(printed);
  },
).catch((cause) => {
  if (!(cause instanceof CaseFileTokenRefused)) throw cause;
  // W1-T14906: the last good snapshot stays, and a non-zero exit lets the wrapper release its lock.
  error(`field-trials case-files: stopped: ${cause.message}`);
  return undefined;
});
tokenLoop.stop?.();
if (result === undefined) return 1;

// W1-T19872: one archive that cannot be read leaves every task without its log, and such files give no call an outcome. They
// never replace the last good snapshot, which keeps its own date; what was learned from GitHub is kept either way.
const noLog = result.files.length > 0 && result.files.every((file) => file.ledger?.state !== "observed");
// W1-T20777: the same holds when the build read pull requests and no case file shows one.
const noPr = !noLog && result.summary.selected > result.summary.selectedWithoutPr
  && result.files.every((file) => file.pr?.state !== "observed");
const blind = noLog || noPr;
mkdirSync(dirname(out), { recursive: true, mode: 0o700 });
for (const [path, body] of blind ? [[carryPath, result.carry]] : [[carryPath, result.carry], [out, result.files]]) {
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(body), { mode: 0o600 });
  renameSync(temporary, path);
}
if (noPr) {
  const lost = result.files.find((file) => file.pr?.reason !== "no-pr-in-current-projection");
  error(`field-trials case-files: stopped: no case file shows a pull request (${lost?.pr?.reason ?? "no reason given"}); the last good snapshot stays`);
  return 1;
}
if (noLog) {
  error(`field-trials case-files: stopped: no task's log could be read (${result.files[0].ledger?.reason ?? "no reason given"}`
    + `${unread.length > 0 ? `: ${unread.map((path) => basename(path)).join(", ")}` : ""}); the last good snapshot stays`);
  return 1;
}
log(JSON.stringify({ event: "field_trials.case_files", asOf: result.files[0]?.asOf ?? null, ...result.summary,
  ledger: read.state, path: out, readFailures: result.readFailures }));
return 0;
}

// diff-cov: process-boundary — the CLI translates the tested main() return into an exit code.
if (isMainModule(import.meta.url)) {
  main().then((code) => { process.exitCode = code; });
}
