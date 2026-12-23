export function traceSuiteReads(repoRoot: string, seen: Set<string>, api?: object): void;
export function traceThisProcess(env: Record<string, string | undefined>, entry: string | undefined, api?: object, onExit?: (done: () => void) => void): void;
