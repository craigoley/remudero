/**
 * W1-T18704: a narrow selection looks through every test that lists a folder of src/ for which folders it lists. That scan
 * ran again on the same texts in every selection, so the suite that selects once per recorded edge spent more than half
 * its time in it and was one of the longest files of every short run. What a text lists is now kept beside its imports.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { affectedSourceWalkScans, selectAffectedSuites } from "#src/lib/affected-suites.js";
import { fullCollection } from "#src/lib/daemon-memory-policy.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const CHANGED = "src/lib/walk-probe.ts";
/** A suite that lists `folder` at run time and imports nothing under it. */
const walker = (folder: string, more = ""): string =>
  `import { readdirSync } from "node:fs";\nimport { join } from "node:path";\nconst found = readdirSync(join(REPO_ROOT, "${folder}"));\nvoid found;\n${more}`;

function narrow(files: ReadonlyMap<string, string>): { suites: readonly string[]; scans: number } {
  const before = affectedSourceWalkScans();
  const selection = selectAffectedSuites([CHANGED], { files, pathReaders: [], symbolSuites: [], packageRoot: REPO_ROOT });
  assert.equal(selection.fullRun, false, selection.reasons[0]);
  return { suites: selection.narrow!, scans: affectedSourceWalkScans() - before };
}

test("W1-T18704 criterion 1: a text already searched for walks of src/ is not searched again, and the selection is the same", () => {
  const files = new Map([
    [CHANGED, "export const probe = 1;\n"],
    ["test/walks-lib.test.ts", walker("src/lib")],
    ["test/walks-cli.test.ts", walker("src/cli")],
    ["test/walks-nothing.test.ts", "void 1;\n"],
  ]);
  const first = narrow(files);
  assert.deepEqual(first, { suites: ["test/walks-lib.test.ts"], scans: 2 }, "control: only the two that list a folder are searched");
  assert.deepEqual(narrow(files), { suites: first.suites, scans: 0 }, "the same tree");
  assert.deepEqual(narrow(new Map(files)), { suites: first.suites, scans: 0 }, "another listing of the same texts");
});

test("W1-T18704 criterion 2: a changed text is searched again, in the same listing and in a new one", () => {
  const files = new Map([[CHANGED, "export const probe = 2;\n"], ["test/walks-changed.test.ts", walker("src/cli", "// criterion 2\n")]]);
  assert.deepEqual(narrow(files), { suites: [], scans: 1 });
  files.set("test/walks-changed.test.ts", walker("src/lib", "// criterion 2\n"));
  assert.deepEqual(narrow(files), { suites: ["test/walks-changed.test.ts"], scans: 1 }, "the listing's own text was replaced");
  assert.deepEqual(narrow(new Map([...files, ["test/walks-changed.test.ts", walker("src/cli", "// criterion 2\n")]])), { suites: [], scans: 1 });
});

test("W1-T18704 criterion 2: what is kept of a walk holds none of the text it was found in", () => {
  const suites = 20;
  const bytes = 500_000;
  const more = `export function aHelperWithALongName(): void {}\n${"void 1;\n".repeat(bytes / 8)}`;
  // Decoded from bytes, as a file is, so that each text is whole before the scan.
  const files = new Map([[CHANGED, "export const probe = 3;\n"], ...Array.from({ length: suites }, (_, at): [string, string] =>
    [`test/walks-large-${at}.test.ts`, Buffer.from(walker("src/lib/a-folder-with-a-long-name", `// ${at}\n${more}`)).toString("utf8")])]);
  const before = (fullCollection(), process.memoryUsage().heapUsed);
  assert.equal(narrow(files).scans, suites);
  fullCollection();
  const kept = process.memoryUsage().heapUsed - before;
  // The caller still holds the files' own texts, so anything near their size is a second copy.
  assert.ok(kept < (suites * bytes) / 10, `${kept} bytes kept beside ${suites * bytes} bytes of text`);
});
