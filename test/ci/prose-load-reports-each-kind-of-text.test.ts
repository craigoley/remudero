/**
 * W1-T12043 — one command measures how hard each kind of text is to read.
 *
 * scripts/prose-load.mjs reports, for each kind of text, the share of sentences over 25 words, the words in capitals
 * and the glossary words not to use, with the ten worst files. It is a measurement and never a gate, so it exits 0.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

// @ts-ignore the executable .mjs module has no declaration file.
import * as proseLoad from "#scripts/prose-load.mjs";
import { makeTempDir } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type FileRow = { file: string; score: number; sentences: number; longSentences: number; capitalWords: number; avoidedWords: number };
type KindReport = {
  unread?: string;
  files: number;
  sentences: number;
  words: number;
  longSentences: number;
  longSentenceShare: number;
  capitalWords: number;
  avoidedWords: number;
  worstFiles: FileRow[];
};
type Report = { measurement: string; glossary: { terms?: number; unread?: string }; kinds: Record<string, KindReport> };
type Deps = { gitLog?: (root: string) => string };
const { measure, main } = proseLoad as unknown as {
  measure(root: string, deps?: Deps): Report;
  main(argv: string[], opts: { write: (line: string) => void; deps?: Deps }): number;
};

const SCRIPT = join(REPO_ROOT, "scripts/prose-load.mjs");
const SEVEN_KINDS = ["agent-rules", "documents", "code-comments", "task-titles", "commit-subjects", "escalations", "command-help"];

/** Writes `files` (repo-relative path to text) into a new temp tree that the test removes. */
function tree(t: TestContext, files: Record<string, string>): string {
  const root = makeTempDir("prose-load");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const GLOSSARY = [
  "# Glossary",
  "",
  "| Term | Meaning | Do not use | Source |",
  "|---|---|---|---|",
  "| operator | The person who decides. | human, user | a |",
  "| fleet | Every daemon. | swarm, system (for this meaning) | b |",
  "",
].join("\n");

/** Thirty words, so one sentence over 25. */
const LONG =
  "This sentence has exactly thirty words in it so that the measurement counts it as one long sentence for the reader who has to read every single word here today.";
/** One long sentence, one word in capitals, one word not to use and one word the glossary only qualifies. */
const BAD = `${LONG} Do NOT stop now. The user decides. The system works.\n`;

/** Twelve bad documents, the first with two more words in capitals, and one clean one. */
function badDocs(): Record<string, string> {
  const files: Record<string, string> = { "docs/glossary.md": GLOSSARY, "docs/clean.md": "The operator reads this short page.\n" };
  for (let i = 1; i <= 12; i += 1) files[`docs/bad-${String(i).padStart(2, "0")}.md`] = i === 1 ? `${BAD}EVERY RULE counts.\n` : BAD;
  return files;
}

test("W1-T12043 criterion 1: each kind reports the share over 25 words, the capitals and the words not to use, with the ten worst files", (t) => {
  const report = measure(tree(t, badDocs()), { gitLog: () => "" });
  const docs = report.kinds.documents!;

  assert.equal(report.glossary.terms, 3, "human, user and swarm, and no qualified word");
  assert.equal(docs.files, 14);
  assert.equal(docs.longSentences, 12);
  assert.equal(docs.longSentenceShare, Math.round((12 / docs.sentences) * 1000) / 1000);
  assert.ok(docs.longSentenceShare > 0 && docs.longSentenceShare < 1);
  assert.equal(docs.capitalWords, 14, "NOT in each bad file, and EVERY and RULE in the first");
  assert.equal(docs.avoidedWords, 15, "user in each bad file, and human, user and swarm in the glossary table");

  assert.deepEqual(
    docs.worstFiles.map((row) => row.file),
    ["docs/bad-01.md", ...Array.from({ length: 9 }, (_, i) => `docs/bad-${String(i + 2).padStart(2, "0")}.md`)],
    "ten files, the worst first, a clean file never",
  );
  assert.deepEqual(docs.worstFiles[0], {
    file: "docs/bad-01.md",
    score: 5,
    sentences: 5,
    words: 30 + 4 + 3 + 3 + 3,
    longSentences: 1,
    capitalWords: 3,
    avoidedWords: 1,
  });
});

test("W1-T12043 criterion 2: every kind of text is measured, and a machine-read token is not a word", (t) => {
  const prose25 =
    "The daemon reads W1-T12043 from src/lib/plan.ts and #17617 then writes pr.opened with --dry-run and runTask " +
    "so the operator can see what happened in this run today before the next sweep starts.";
  const root = tree(t, {
    "docs/glossary.md": GLOSSARY,
    "CLAUDE.md": "- **Run the preflight before the push.**\n",
    "doctrine/before-you-push/one.md": "Read the summary first.\n",
    "docs/guide.md": `${prose25}\n`,
    "docs/code.md": `${prose25.replace(/\.$/, "")} \`now\`.\n`,
    "src/lib/thing.ts": "// The daemon keeps one rule here.\nexport const x = 1;\n",
    "deploy/run.sh": "#!/bin/sh\n# Start the daemon now.\necho hi\n",
    "bin/rmd-x": "#!/usr/bin/env node\n// Print one line.\n",
    "plan/tasks.d/W1-T1-x.yaml": '- id: W1-T1\n  title: "One command measures each kind of text"\n',
    "plan/tasks.yaml": "tasks:\n  - id: W1-T2\n    title: >-\n      A folded title\n      on two lines\n  - id: W1-T3\n    title: Plain title here\n",
    "src/lib/escalate.ts": [
      'export const m = "The operator must decide this now."; // a "comment string" is not one',
      "export const n = `Pull request #${pr} has waited ${min} minutes for {a} review.`;",
      "export const o = 'Line one here.\\nLine two here.';",
      "",
    ].join("\n"),
    "src/run-task.ts": 'const COMMANDS: readonly CommandSpec[] = [\n  {\n    syntax: "rmd status [--json]",\n    summary: "Print the state of the fleet.",\n  },\n] as const;\n',
  });
  const report = measure(root, { gitLog: () => "abc1234\tfeat(ci): one command measures text (W1-T12043)\n" });

  assert.deepEqual(Object.keys(report.kinds), SEVEN_KINDS);
  const words = Object.fromEntries(SEVEN_KINDS.map((kind) => [kind, report.kinds[kind]!.words]));
  assert.deepEqual(words, {
    "agent-rules": 6 + 4,
    documents: 25 + 26 + 24, // the glossary: 7 words in its heading and header, 8 and 9 in its rows
    "code-comments": 6 + 4 + 3,
    "task-titles": 7 + 6 + 3,
    "commit-subjects": 4,
    escalations: 6 + 10 + 6, // an interpolation is one word
    "command-help": 6,
  });
  assert.deepEqual(report.kinds["agent-rules"]!.files, 2);
  assert.deepEqual(report.kinds["command-help"]!.files, 1);
  assert.equal(report.kinds["task-titles"]!.files, 3, "a file of many tasks is counted by task");
  assert.equal(report.kinds.escalations!.sentences, 4);
  assert.deepEqual(
    report.kinds.documents!.worstFiles.find((row) => row.file !== "docs/glossary.md"),
    { file: "docs/code.md", score: 1, sentences: 1, words: 26, longSentences: 1, capitalWords: 0, avoidedWords: 0 },
    "25 words and six machine-read tokens is not long; inline code is one more word, and that is",
  );
});

test("fenced code is excluded and prose after either fence is measured", (t) => {
  const root = tree(t, {
    "docs/glossary.md": GLOSSARY,
    "README.md": [
      "The operator reads.",
      "```ts",
      BAD,
      "```",
      "The operator decides.",
      "~~~sh",
      BAD,
      "~~~",
      "The operator acts.",
    ].join("\n"),
  });
  const docs = measure(root, { gitLog: () => "" }).kinds.documents!;
  const control = measure(tree(t, { "docs/glossary.md": GLOSSARY }), { gitLog: () => "" }).kinds.documents!;
  assert.equal(docs.words - control.words, 9);
  assert.equal(docs.sentences - control.sentences, 3);
  assert.equal(docs.longSentences, 0);
  assert.equal(docs.capitalWords, 0);
  assert.equal(docs.avoidedWords, control.avoidedWords);
});

test("multiword glossary terms count repeated whole phrases without matching longer words", (t) => {
  const root = tree(t, {
    "docs/glossary.md": "| preferred | meaning | old phrase, absent phrase | source |\n",
    "README.md": "Old phrase and OLD PHRASE replace old phrases and threshold phrase.\n",
  });
  const report = measure(root, { gitLog: () => "" });
  assert.equal(report.glossary.terms, 2);
  assert.equal(report.kinds.documents!.avoidedWords, 4, "two uses in the document and two terms in the glossary");
  assert.deepEqual(report.kinds.documents!.worstFiles.map(({ file, avoidedWords }) => ({ file, avoidedWords })), [
    { file: "README.md", avoidedWords: 2 },
    { file: "docs/glossary.md", avoidedWords: 2 },
  ]);
});

test("the default git reader measures real history and reports a failed git log", (t) => {
  const history = measure(REPO_ROOT).kinds["commit-subjects"]!;
  assert.equal(history.unread, undefined);
  assert.ok(history.files > 0);
  assert.ok(history.sentences > 0);
  const missing = measure(tree(t, { "docs/glossary.md": GLOSSARY })).kinds["commit-subjects"]!;
  assert.match(missing.unread ?? "", /^git log: .*not a git repository/s);
  assert.equal(missing.sentences, undefined);
});

/** The environment for a child with no git variables of its own. */
function childEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  return { ...env, ...extra };
}

/** Runs the command on `root` and returns its exit status, its lines and its one JSON line. */
function run(root: string, env: NodeJS.ProcessEnv) {
  const res = spawnSync(process.execPath, [SCRIPT, "--root", root], { encoding: "utf8", env, maxBuffer: 64 * 1024 * 1024 });
  const lines = res.stdout.trimEnd().split("\n");
  const json = lines.filter((line) => line.startsWith("{"));
  assert.equal(json.length, 1, `one JSON line: ${res.stderr}`);
  assert.equal(json[0], lines.at(-1), "the JSON line is the last line");
  return { status: res.status, lines, report: JSON.parse(json[0]!) as Report };
}

test("W1-T12043 criterion 3: the command exits 0 whatever it measures, and prints one JSON line a gardener can read", (t) => {
  const bad = tree(t, badDocs());
  const noGit = run(bad, childEnv({ GIT_CEILING_DIRECTORIES: dirname(bad) }));
  assert.equal(noGit.status, 0);
  assert.equal(noGit.report.measurement, "prose-load");
  assert.deepEqual(Object.keys(noGit.report.kinds), SEVEN_KINDS);
  assert.equal(noGit.report.kinds.documents!.longSentences, 12);
  assert.match(noGit.report.kinds["commit-subjects"]!.unread ?? "", /^git log: /, "a failed read is named, never a zero");
  assert.match(noGit.report.kinds["command-help"]!.unread ?? "", /run-task\.ts/);
  assert.ok(noGit.lines.some((line) => line.startsWith("documents ")), "a table for a person");

  const gitDir = spawnSync("git", ["-C", REPO_ROOT, "rev-parse", "--absolute-git-dir"], { encoding: "utf8", env: childEnv({}) }).stdout.trim();
  const withGit = run(bad, childEnv({ GIT_DIR: gitDir }));
  assert.equal(withGit.status, 0);
  assert.ok(withGit.report.kinds["commit-subjects"]!.sentences > 0, "git log's subjects are measured");

  const broken = tree(t, { "doctrine": "a file where a folder should be\n", "docs/a.md": BAD });
  const written: string[] = [];
  assert.equal(main(["--root", broken], { write: (line) => written.push(line), deps: { gitLog: () => "" } }), 0);
  const report = JSON.parse(written.at(-1)!) as Report;
  assert.match(report.glossary.unread ?? "", /glossary\.md/);
  assert.match(report.kinds["agent-rules"]!.unread ?? "", /ENOTDIR/);
  assert.equal(report.kinds.documents!.longSentences, 1);
});
