/** W1-T15950: types for scripts/mutation-split.mjs. */
export declare function mutantSpans(fileName: string, source: string, excludedMutations?: readonly string[]): Promise<Array<[number, number]>>;
export declare function chooseSplit(
  spans: ReadonlyArray<readonly [number, number]>,
  lineCount: number,
): { line: number; first: number; second: number; total: number };
export declare function parseRange(range: string): [number, number];
interface StrykerMutant { location: { start: { line: number }; end: { line: number } } }
interface StrykerReport { files: Record<string, { mutants: StrykerMutant[] }> }
export declare function mergeHalves<R extends StrykerReport>(
  first: R,
  second: R,
  firstRange: readonly [number, number],
  secondRange: readonly [number, number],
  total: number,
): { report: R; count: number };
export declare function mutatedFile(config: unknown): string;
