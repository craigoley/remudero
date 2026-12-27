/**
 * W1-T10279 — the narrow entry a synchronous transport read spawns in place of `gh`, through the live
 * read broker. It answers exactly as `gh` would: gh's stdout, gh's stderr, gh's exit code. It imports
 * only the client module, so a synchronous read never loads the CLI.
 *   argv: <socket path> <class> <gh args...>
 * If the broker cannot be reached it runs `gh` itself, so a read is never lost to a broker restart.
 * W1-T11741: it runs under plain Node too (no tsx): the spawn selector gives such a child a resolve-hook preload.
 */
import { spawn } from "node:child_process";

// W1-T11741: loaded dynamically so a child that cannot start (the client or one of its imports will not
// load) is REPORTED on stderr with its own prefix and a non-zero exit, never left as a bare stack trace a
// caller reads as an ordinary failed read. It does not fall back to the direct path: a read that skipped
// the broker would spend the shared slot the broker exists to protect.
// diff-cov: process-boundary — an import-startup failure can only be proven in a forked child; this tiny helper reports it and exits.
function reportClientStartupFailure(err: unknown): never {
  process.stderr.write(`gh-broker: client failed to start (${String((err as Error)?.message ?? err)})\n`);
  process.exit(1);
}

const client = await import("./lib/gh-read-broker-client.js").catch(reportClientStartupFailure);
const { brokerGhRead, isGhBrokerClass, GH_BROKER_FRESH_FLAG } = client;

const [socketPath, cls, ...rest] = process.argv.slice(2);
// W1-T15876: a leading marker asks the broker to revalidate instead of serving a cached read.
const fresh = rest[0] === GH_BROKER_FRESH_FLAG;
const args = fresh ? rest.slice(1) : rest;
try {
  const result = await brokerGhRead(socketPath ?? "", args, { class: isGhBrokerClass(cls) ? cls : "background", ...(fresh ? { fresh: true } : {}) });
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.exitCode;
} catch (err) {
  // The broker went away after the caller saw its heartbeat: the read goes to gh directly instead.
  process.stderr.write(`gh-broker: unreachable (${String((err as Error)?.message ?? err)}); running gh directly\n`);
  process.exitCode = await runGhDirectly(args);
}

/**
 * W1-T12075: the direct read takes its credential from the one resolver, as every other `gh` spawn does.
 * The broker module is loaded only here, on the fallback path, so a brokered read still loads the client
 * alone. A missing credential, or a resolver that will not load, is reported on stderr and exits 1.
 */
async function runGhDirectly(ghArgs: string[]): Promise<number> {
  let env: NodeJS.ProcessEnv | undefined;
  try {
    const { ghCredentialChildEnv } = await import("./lib/gh-read-broker.js");
    env = ghCredentialChildEnv(ghArgs, undefined);
  } catch (err) {
    process.stderr.write(`gh-broker: ${String((err as Error)?.message ?? err)}\n`);
    return 1;
  }
  return new Promise<number>((resolve) => {
    const child = spawn("gh", ghArgs, { stdio: "inherit", env });
    child.on("error", () => resolve(1));
    child.on("close", (code) => resolve(code ?? 1));
  });
}
