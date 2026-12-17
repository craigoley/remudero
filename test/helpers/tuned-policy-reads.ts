// Loaded with --import: this process reads the file named by RMD_TEST_TUNED_POLICY wherever it asks for the committed
// plan/policy.yaml, however it spells the path.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const COMMITTED = fileURLToPath(new URL("../../plan/policy.yaml", import.meta.url));
const tuned = process.env.RMD_TEST_TUNED_POLICY;
if (!tuned) throw new Error("tuned-policy-reads: RMD_TEST_TUNED_POLICY names no file");

const asked = (path: unknown): unknown => {
  const text = path instanceof URL && path.protocol === "file:" ? fileURLToPath(path) : path;
  return typeof text === "string" && resolve(text) === COMMITTED ? tuned : path;
};
type Reader = (path: unknown, ...rest: unknown[]) => unknown;
function redirect(module: object, names: readonly string[]): void {
  const readers = module as Record<string, Reader>;
  for (const name of names) {
    const real = readers[name]!;
    readers[name] = function (this: unknown, path, ...rest) { return real.call(this, asked(path), ...rest); };
  }
}
redirect(fs, ["readFileSync", "readFile", "openSync", "open", "createReadStream", "copyFileSync", "copyFile"]);
redirect(fs.promises, ["readFile", "open", "copyFile"]);
syncBuiltinESMExports();
