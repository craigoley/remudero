import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { writePlainMessage } from "#src/lib/inbox-plain.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

async function inboxGlossaryEntries(): Promise<string[]> {
  let glossaryLine: string | undefined;
  await writePlainMessage({ id: "machine-judge:W1-T12045", summary: "A risk decision is requested" }, {
    summarize: ({ context }) => {
      glossaryLine = context.split("\n").find((line) => line.startsWith("Glossary: "));
      return null;
    },
  });
  assert.ok(glossaryLine, "the inbox writer receives the glossary");
  return glossaryLine.slice("Glossary: ".length).split(". Use the plain wording")[0]!.split("; ");
}

const glossaryRows = readFileSync(join(REPO_ROOT, "docs/glossary.md"), "utf8").split("\n");

test("W1-T12045 criterion 1: every inbox glossary term has a definition in the repository glossary", async () => {
  const inboxEntries = await inboxGlossaryEntries();
  const terms = inboxEntries.map((entry) => entry.split(" = ")[0]!);
  const undefinedTerms = terms.filter((term) => !glossaryRows.some((line) => line.startsWith(`| ${term} | `)));
  assert.deepEqual(undefinedTerms, [], "inbox terms without a glossary definition");
});

test("W1-T12045 criterion 2: the inbox uses the glossary meanings for lane, gate, sweep and ratchet", async () => {
  const inboxEntries = await inboxGlossaryEntries();
  for (const [term, wording] of [
    ["lane", "place for a run"],
    ["gate", "check that must pass"],
    ["sweep", "pass in which the daemon visits every open pull request and acts on each one"],
    ["ratchet", "limit that may only move in one direction"],
  ] as const) {
    assert.ok(inboxEntries.includes(`${term} = ${wording}`), `inbox wording for ${term}`);
    const definition = glossaryRows.find((line) => line.startsWith(`| ${term} | `))?.split("|")[2];
    assert.ok(definition?.includes(wording), `glossary meaning for ${term}`);
  }
});
