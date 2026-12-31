import { join } from "node:path";
import { daemonCommand as runDaemonCommand, type DaemonCommandHost } from "./cli/commands/daemon.js";
import { loadConfig } from "./lib/config.js";
import { daemonBoot } from "./lib/daemon.js";
import { withDaemonGhTransportFloor } from "./lib/github-transport.js";
import { settleRunChildBacklog } from "./lib/run-child.js";

/** Share boot and backlog settlement with direct callers of the daemon command. */
export function daemonCommand(
  argv: string[],
  deps: NonNullable<Parameters<typeof runDaemonCommand>[1]>,
  host: DaemonCommandHost,
): Promise<number> {
  const boot = deps.daemonBoot ?? daemonBoot;
  return runDaemonCommand(argv, {
    ...deps,
    daemonBoot: (...args) => {
      settleRunChildBacklog(join((deps.config ?? loadConfig()).root, "state"), args[0]);
      return boot(...args);
    },
  }, host);
}

export function daemonMain(argv: string[], createHost: () => DaemonCommandHost): Promise<number> {
  return withDaemonGhTransportFloor(() => daemonCommand(argv, {}, createHost()));
}
