// scripts/clock-shift.mjs — shift Date.now()/`new Date()` AND fs stat times forward under FK_SHIFT_DAYS,
// so a suite runs as though the wall clock had already moved and any fixture that depends on it shows
// itself. Usage: `FK_SHIFT_DAYS=400 node --test --import tsx --import ./test/setup/tmp-hygiene.ts --import scripts/clock-shift.mjs <file>`.
//
// ISOLATION FIRST (W1-T14780): a non-zero shift refuses to load unless test/setup/tmp-hygiene.ts already ran
// (it pins RMD_TEST_LIVE_DENY_ROOT). Without it, a suite that calls main() appended shifted cli.invoked rows to
// the LIVE ledger, and every Field Trials read after that was partial (five 2027-dated rows, 2026-11-23).
//
// INVARIANT: only the no-arg `Date.now()`/`new Date()` forms move. `Date.parse`, `Date.UTC` and a
// dated `new Date(...)` call keep resolving to their real instant, so a fixture literal ages
// relative to "now" — that widening gap is the signal. Falsifier: test/clock-shift-probe.test.ts.
//
// FILE CLOCK (W1-T6035): every stat form (sync, callback, promises, FileHandle.stat) returns its four
// times moved by the same shift, and utimes/futimes/lutimes un-shift a Date or number argument, so a
// file written "now" reads back at the shifted now and a time written with a shifted Date is not moved
// twice. Without it every ledger append gains a ledger.future_stamp row (W1-T5407).
// Falsifier: test/a-shifted-clock-moves-the-file-clock-with-it.test.ts.
//
// CHILD PROCESSES (W1-T17723): a shifted process appends this file to NODE_OPTIONS (once), so a Node child, and
// its own children, read the shifted clock; bigint stats move with the number form (Ms and Ns fields); and a
// `date` shim first on PATH adds the shift for a shell child only when no instant is given. A Node child that
// inherits the preload without test isolation stays unshifted instead of crashing. Falsifier:
// test/infra/a-shifted-clock-reaches-child-processes.test.ts.
//
// TRAP: a git or docker child's clock, and a Playwright browser's, still do not move — only an LD_PRELOAD tool
// such as libfaketime reaches them; a suite sets GIT_COMMITTER_DATE from its own clock instead. A failure here
// means "wall-clock sensitive", not "broken". Why: a stale fixture date took `main` red (#2250); docs/forensics/clock-shift.md.
import { createRequire, syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const DAYS = Number(process.env.FK_SHIFT_DAYS ?? 0);
const SHIFT = DAYS * 86_400_000;

// Whether this process was given the preload by its own command line (`--import <this file>`), as opposed to
// inheriting it through NODE_OPTIONS from a shifted parent.
function loadedExplicitly() {
  const self = fileURLToPath(import.meta.url);
  const values = [];
  process.execArgv.forEach((arg, i) => {
    if (arg.startsWith("--import=")) values.push(arg.slice("--import=".length));
    else if (arg === "--import" && process.execArgv[i + 1] !== undefined) values.push(process.execArgv[i + 1]);
  });
  return values.some((v) => v === import.meta.url || (!v.startsWith("file:") && resolve(v) === self));
}

const ISOLATED = Boolean(process.env.RMD_TEST_LIVE_DENY_ROOT);
// An inherited child with no isolation marker must not crash: it stays unshifted, as before this task.
const INHERITED_WITHOUT_ISOLATION = !ISOLATED && !loadedExplicitly();

if (Number.isFinite(SHIFT) && SHIFT !== 0 && !ISOLATED && !INHERITED_WITHOUT_ISOLATION) {
  throw new Error("clock-shift: FK_SHIFT_DAYS is set but test isolation is not active, so a shifted run could write the "
    + "live ledger. Load test/setup/tmp-hygiene.ts first: FK_SHIFT_DAYS=<n> node --test --import tsx "
    + "--import ./test/setup/tmp-hygiene.ts --import scripts/clock-shift.mjs <file>");
}

if (Number.isFinite(SHIFT) && SHIFT !== 0 && !INHERITED_WITHOUT_ISOLATION) {
  const RealDate = Date;
  const realNow = RealDate.now.bind(RealDate);

  class ShiftedDate extends RealDate {
    constructor(...args) {
      // Only this no-arg form moves — a dated call must keep resolving to its real instant, or the
      // probe would discriminate nothing. docs/forensics/clock-shift.md#shifteddate-constructor
      if (args.length === 0) super(realNow() + SHIFT);
      else super(...args);
    }
    static now() {
      return realNow() + SHIFT;
    }
  }
  ShiftedDate.parse = RealDate.parse;
  ShiftedDate.UTC = RealDate.UTC;

  globalThis.Date = ShiftedDate;
  await shiftFileClock(SHIFT, RealDate);
  reachChildProcesses(SHIFT);
}

// Node children inherit this file through NODE_OPTIONS (once, by absolute file URL), and shell children get a
// `date` shim first on PATH.
function reachChildProcesses(shift) {
  const flag = `--import=${import.meta.url}`;
  const options = process.env.NODE_OPTIONS ?? "";
  if (!options.split(/\s+/).includes(flag)) process.env.NODE_OPTIONS = options === "" ? flag : `${options} ${flag}`;
  installDateShim();
}

// A `date` that adds the shift unless an instant is named (-d, -r, -s, -f, or a clustered form of them); `-I` and
// BSD `-v` take an attached value, so the letters after them are not options. The shift is read from FK_SHIFT_DAYS
// each time it runs, so a child that overrides or drops it moves with it. Real `date` is found before the shim
// goes on PATH and baked in by absolute path, so the shim never calls itself.
function installDateShim() {
  const require = createRequire(import.meta.url);
  const fs = require("node:fs");
  const path = require("node:path");
  const existing = process.env.RMD_CLOCK_SHIFT_DATE_SHIM;
  if (existing && fs.existsSync(path.join(existing, "date"))) {
    if (!(process.env.PATH ?? "").split(path.delimiter).includes(existing)) {
      process.env.PATH = `${existing}${path.delimiter}${process.env.PATH ?? ""}`;
    }
    return;
  }
  const real = (process.env.PATH ?? "").split(path.delimiter)
    .map((dir) => path.join(dir, "date"))
    .find((candidate) => { try { fs.accessSync(candidate, fs.constants.X_OK); return fs.statSync(candidate).isFile(); } catch { return false; } });
  if (real === undefined) return;
  const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "rmd-clock-shift-date-"));
  const script = [
    "#!/bin/sh",
    `real='${real.replace(/'/g, "'\\''")}'`,
    'case "${FK_SHIFT_DAYS:-0}" in 0|"") exec "$real" "$@" ;; *[!0-9.-]*) exec "$real" "$@" ;; esac',
    'for arg in "$@"; do',
    '  case "$arg" in',
    "    --date|--date=*|--reference|--reference=*|--set|--set=*|--file|--file=*) exec \"$real\" \"$@\" ;;",
    "    --*) ;;",
    "    -*)",
    '      rest="${arg#-}"',
    '      while [ -n "$rest" ]; do',
    '        c="${rest%"${rest#?}"}"; rest="${rest#?}"',
    '        case "$c" in',
    '          d|r|s|f) exec "$real" "$@" ;;',
    "          I|v) break ;;",
    "        esac",
    "      done ;;",
    "  esac",
    "done",
    `now=$("$real" +%s) || exec "$real" "$@"`,
    'shift_s=$(awk -v d="$FK_SHIFT_DAYS" \'BEGIN { printf "%d", d * 86400 }\') || exec "$real" "$@"',
    'target=$((now + shift_s))',
    `if "$real" -d @0 >/dev/null 2>&1; then exec "$real" -d "@$target" "$@"; fi`,
    'exec "$real" -r "$target" "$@"',
    "",
  ].join("\n");
  fs.writeFileSync(path.join(dir, "date"), script, { mode: 0o755 });
  process.env.RMD_CLOCK_SHIFT_DATE_SHIM = dir;
  process.env.PATH = `${dir}${path.delimiter}${process.env.PATH ?? ""}`;
  process.on("exit", () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } });
}

// A bigint stat carries each time as Ms and Ns bigints; both move by the same amount as the number form.
function shiftBigStats(s, bigShift, RealDate) {
  const define = (key, value) => Object.defineProperty(s, key, { value, writable: true, enumerable: true, configurable: true });
  for (const k of ["atime", "mtime", "ctime", "birthtime"]) {
    const ms = s[`${k}Ms`] + bigShift;
    define(`${k}Ms`, ms);
    if (typeof s[`${k}Ns`] === "bigint") define(`${k}Ns`, s[`${k}Ns`] + bigShift * 1_000_000n);
    define(k, new RealDate(Number(ms)));
  }
  return s;
}

async function shiftFileClock(shift, RealDate) {
  const fs = createRequire(import.meta.url)("node:fs");
  const bigShift = BigInt(Math.round(shift));
  const shiftStats = (s) => {
    if (typeof s?.mtimeMs === "bigint") return shiftBigStats(s, bigShift, RealDate);
    if (typeof s?.mtimeMs !== "number") return s;
    for (const k of ["atime", "mtime", "ctime", "birthtime"]) {
      const ms = s[`${k}Ms`] + shift;
      Object.defineProperty(s, `${k}Ms`, { value: ms, writable: true, enumerable: true, configurable: true });
      Object.defineProperty(s, k, { value: new RealDate(ms), writable: true, enumerable: true, configurable: true });
    }
    return s;
  };
  const unshift = (t) =>
    t instanceof RealDate ? new RealDate(t.getTime() - shift) : typeof t === "number" ? t - shift / 1000 : t;
  const wrap = (owner, name, make) => {
    if (typeof owner[name] === "function") owner[name] = make(owner[name]);
  };
  for (const name of ["statSync", "lstatSync", "fstatSync"]) {
    wrap(fs, name, (orig) => function (...a) { return shiftStats(orig.apply(this, a)); });
  }
  for (const name of ["stat", "lstat", "fstat"]) {
    wrap(fs, name, (orig) => function (...a) {
      const cb = a.at(-1);
      if (typeof cb === "function") a[a.length - 1] = (err, s) => cb(err, shiftStats(s));
      return orig.apply(this, a);
    });
  }
  for (const name of ["stat", "lstat"]) wrap(fs.promises, name, (orig) => async (...a) => shiftStats(await orig(...a)));
  for (const name of ["utimesSync", "futimesSync", "lutimesSync", "utimes", "futimes", "lutimes"]) {
    wrap(fs, name, (orig) => function (p, at, mt, ...rest) { return orig.call(this, p, unshift(at), unshift(mt), ...rest); });
  }
  for (const name of ["utimes", "lutimes"]) wrap(fs.promises, name, (orig) => (p, at, mt) => orig(p, unshift(at), unshift(mt)));
  const handle = await fs.promises.open(fileURLToPath(import.meta.url), "r");
  const fileHandle = Object.getPrototypeOf(handle);
  await handle.close();
  wrap(fileHandle, "stat", (orig) => async function (...a) { return shiftStats(await orig.apply(this, a)); });
  wrap(fileHandle, "utimes", (orig) => function (at, mt) { return orig.call(this, unshift(at), unshift(mt)); });
  syncBuiltinESMExports();
}
