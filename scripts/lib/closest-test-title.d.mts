export function closestTestTitle(lines: Iterable<string>, wanted: string): string | undefined;
export function withClosestTitle<T extends { why: string; absentTitle?: string }>(refusals: T[], tree: string): T[];
