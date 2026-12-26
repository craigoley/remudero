import { createRequire } from "node:module";
import { join } from "node:path";

export interface TestTierManifest {
  thresholdMs?: number;
  files?: Record<string, number>;
}
interface NativeTimeoutPolicy {
  loadManifest(path: string): TestTierManifest;
  derivedNodeTestTimeoutMs(files: readonly string[], manifest?: TestTierManifest | null, root?: string): number;
  boundedNodeTestArgs(args: readonly string[], root?: string, manifest?: TestTierManifest, files?: readonly string[]): string[];
  NODE_EXIT_DEADLOCK_WORKAROUND_ARGS: readonly string[];
}

// Like review.ts's proof judge, load only when a Node proof runs. A src-only sandbox can import us.
function nativeTimeoutPolicy(): NativeTimeoutPolicy {
  return createRequire(import.meta.url)("../../scripts/test-tier-manifest.mjs") as NativeTimeoutPolicy;
}

export function derivedNodeTestTimeoutMs(files: readonly string[], manifest: TestTierManifest | null | undefined): number {
  return nativeTimeoutPolicy().derivedNodeTestTimeoutMs(files, manifest);
}

/** Missing metadata uses the established floor; corrupt or unreadable metadata remains an error. */
export function readTestTierManifest(root: string): TestTierManifest {
  return nativeTimeoutPolicy().loadManifest(join(root, "scripts/test-tier-manifest.json"));
}

const stdoutDrainSetup = 'if (process.env.NODE_TEST_CONTEXT === "child-v8") process.stdout._handle?.setBlocking?.(true);';
const stdoutDrainImport = `--import=data:text/javascript,${encodeURIComponent(stdoutDrainSetup)}`;
function afterReporter(args: readonly string[], testAt: number): number {
  const at = testAt + 1;
  if (args[at] === "--test-reporter") return at + 2;
  return args[at]?.startsWith("--test-reporter=") ? at + 1 : at;
}

/** Bound real targets once, retain explicit positive policy, and let finished summaries drain and exit.
 *  The exit runs without concurrent compilation, as CI's coverage runs do: `--test-force-exit` can
 *  otherwise deadlock in Node's own exit (nodejs/node#64274). The flags go on the command line, because
 *  NODE_OPTIONS refuses them, and the runner passes them to each test file's child. */
export function boundedNodeTestArgs(args: readonly string[], files: readonly string[],
  manifest: TestTierManifest | null | undefined, root = "."): string[] {
  const testAt = args.indexOf("--test");
  if (testAt < 0) return [...args];
  const policy = nativeTimeoutPolicy();
  const timed = policy.boundedNodeTestArgs(args, root, manifest ?? {}, files);
  const additions = [
    ...(!timed.includes("--test-force-exit") ? ["--test-force-exit"] : []),
    ...(!timed.includes(stdoutDrainImport) ? [stdoutDrainImport] : []),
    ...policy.NODE_EXIT_DEADLOCK_WORKAROUND_ARGS.filter((flag) => !timed.includes(flag)),
  ];
  const insertion = afterReporter(timed, timed.indexOf("--test"));
  return [...timed.slice(0, insertion), ...additions, ...timed.slice(insertion)];
}

export function authorTestRunnerArgs(args: readonly string[], files: readonly string[],
  manifest: TestTierManifest | null | undefined): string[] {
  return boundedNodeTestArgs(args, files, manifest);
}

export function proofTestRunnerArgs(args: readonly string[], cwd: string, files: readonly string[]): string[] {
  if (!args.includes("--test")) return [...args];
  return boundedNodeTestArgs(args, files, readTestTierManifest(cwd), cwd);
}
