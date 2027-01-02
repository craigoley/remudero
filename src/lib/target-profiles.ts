/**
 * W1-T15818 — the one reader of `contracts/target-profiles.json`: each target repository's suite roots and quality
 * profile. The file is resolved from THIS harness's own tree, never from a target checkout, so a target never declares
 * its own commands. It is read on first use, so importing a consumer of this module needs no data file; a missing or
 * invalid file throws, and no caller gets a built-in row in its place.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const name = z.string().min(1);

const suiteRoot = z.strictObject({
  root: z.string().regex(/^(?:[\w-][\w.-]*\/)+$/),
  runner: z.enum(["node", "vitest"]),
  configPath: name.optional(),
});

const consumerProfile = z.strictObject({
  kind: z.literal("consumer"),
  /** Every package.json script a command may name, with the exact declaration the target must still carry. */
  scripts: z.record(name, name),
  /** Extra argv appended to `npm run <script>`. */
  scriptArgs: z.record(name, z.array(name)).optional(),
  /** W1-T20693: argv added after `scriptArgs` in the pre-open gate only. Hosted CI still runs the whole suite. */
  lightArgs: z.record(name, z.array(name).min(1)).optional(),
  /** The exact CI line that runs a script, where CI does not write it as `npm run <script>` (W1-T18748). */
  ciCommands: z.record(name, name).optional(),
  /** `.github/workflows/<name>` files read for those lines, besides `ci.yml`. */
  ciWorkflows: z.array(z.string().regex(/^[\w-]+\.ya?ml$/)).optional(),
  /** `scripts/<check>.mjs` files in the target, run before the package scripts. */
  checks: z.array(name),
  run: z.array(name).min(1),
  /** Present only where the target declares a coverage command: it replaces one script under coverage or CI parity. */
  coverage: z.strictObject({ replaces: name, script: name }).optional(),
  tools: z.array(name),
  /** Added under CI parity only. */
  parity: z.strictObject({ run: z.array(name), tools: z.array(name), audit: z.array(name).min(1).optional() }).optional(),
}).superRefine((profile, ctx) => {
  // An undeclared name would compare `undefined === undefined` against a target missing the script, and pass.
  const named = [...profile.run, ...(profile.parity?.run ?? []), ...Object.keys(profile.scriptArgs ?? {}),
    ...Object.keys(profile.lightArgs ?? {}), ...Object.keys(profile.ciCommands ?? {}),
    ...(profile.coverage ? [profile.coverage.replaces, profile.coverage.script] : [])];
  for (const script of named) {
    if (!Object.hasOwn(profile.scripts, script)) ctx.addIssue({ code: "custom", message: `undeclared script: ${script}` });
  }
});

const targetProfile = z.strictObject({
  owner: name,
  repo: name,
  suiteRoots: z.array(suiteRoot).min(1),
  /** Absent: the target registers a suite and no quality profile, so its preflight refuses. */
  preflight: z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("core") }), consumerProfile]).optional(),
});

const targetProfilesFile = z.strictObject({
  manifest: z.literal("target-profiles"),
  schemaVersion: z.literal("target-profiles-v1"),
  description: name,
  targets: z.array(targetProfile),
  /** W1-T15863: targets reviewed as having no suite and no quality command. Their preflight runs commit policy only. */
  declaredEmpty: z.array(z.strictObject({ owner: name, repo: name })).default([]),
}).superRefine((file, ctx) => {
  const keys = [...file.targets, ...file.declaredEmpty].map((t) => `${t.owner}/${t.repo}`);
  for (const key of new Set(keys.filter((k, i) => keys.indexOf(k) !== i))) {
    ctx.addIssue({ code: "custom", message: `duplicate target row: ${key}` });
  }
});

export type SuiteRoot = Readonly<z.infer<typeof suiteRoot>>;
export type TargetProfile = z.infer<typeof targetProfile>;
type TargetProfilesFile = z.infer<typeof targetProfilesFile>;

function parseFile(text: string): TargetProfilesFile {
  return targetProfilesFile.parse(JSON.parse(text));
}

export function parseTargetProfiles(text: string): readonly TargetProfile[] {
  return parseFile(text).targets;
}

let loaded: TargetProfilesFile | undefined;

function profilesFile(): TargetProfilesFile {
  loaded ??= parseFile(readFileSync(fileURLToPath(new URL("../../contracts/target-profiles.json", import.meta.url)), "utf8"));
  return loaded;
}

export function targetProfiles(): readonly TargetProfile[] {
  return profilesFile().targets;
}

/** Whether this exact owner AND repository name is declared empty. Such a target has no {@link TargetProfile} row. */
export function targetDeclaredEmpty(owner: string, repo: string): boolean {
  return profilesFile().declaredEmpty.some((t) => t.owner === owner && t.repo === repo);
}

/** The test folders of every registered target, each once. A folder no row names is never one, whoever asks for it. */
export function registeredTestRoots(): string[] {
  return [...new Set(targetProfiles().flatMap((t) => t.suiteRoots.map((r) => r.root)))];
}

/** The row for this exact owner AND repository name; the same name under another owner is another target. */
export function targetProfileFor(owner: string, repo: string): TargetProfile | undefined {
  return targetProfiles().find((t) => t.owner === owner && t.repo === repo);
}
