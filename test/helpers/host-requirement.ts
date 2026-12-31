/** Host declarations never hide a missing capability on the required platform. */
export function requiresLinux(reason: string, { platform = process.platform }: { platform?: NodeJS.Platform } = {}): false | string {
  return platform === "linux" ? false : `Linux-only: ${reason}`;
}

/** Permission-bit assertions run on every POSIX host, even when its permissions are broken. */
export function requiresPosix(reason: string, { platform = process.platform }: { platform?: NodeJS.Platform } = {}): false | string {
  return platform === "win32" ? `POSIX-only: ${reason}` : false;
}
