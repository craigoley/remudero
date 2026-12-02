import { spawnSync } from "node:child_process";

/** Bash versions before 4 cannot run the workflow snippets that use mapfile. */
export function bashWithMapfile(): string | undefined {
  const candidates = ["bash", "/opt/homebrew/opt/bash/bin/bash", "/opt/homebrew/bin/bash", "/usr/local/bin/bash"];
  for (const candidate of candidates) {
    const probe = spawnSync(candidate, ["--noprofile", "--norc", "-c",
      '(( BASH_VERSINFO[0] >= 4 )) && type mapfile >/dev/null && printf "%s" "$BASH"'], {
      encoding: "utf8", timeout: 5_000,
    });
    if (probe.status === 0 && probe.stdout) return probe.stdout;
  }
  return undefined;
}
