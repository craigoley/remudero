/** W1-T15950: types for scripts/mutation-split.mjs. */
export declare function mutantSpans(fileName: string, source: string, excludedMutations?: readonly string[]): Promise<Array<[number, number]>>;
export declare function chooseSplit(
  spans: ReadonlyArray<readonly [number, number]>,
  lineCount: number,
): { line: number; first: number; second: number; total: number };
export declare function mutatedFiles(config: unknown, cwd?: string): string[];
export interface SplitTarget { file: string; spans: ReadonlyArray<readonly [number, number]>; lineCount: number }
export declare function planSplit(targets: readonly SplitTarget[]): {
  first: string;
  second: string;
  firstCount: number;
  secondCount: number;
  total: number;
  file: string;
  line: number;
};
export declare function parseSpec(spec: string): Record<string, [number, number]>;
interface StrykerMutant { location: { start: { line: number }; end: { line: number } } }
interface StrykerReport { files: Record<string, { mutants: StrykerMutant[] }> }
export declare function mergeHalves<R extends StrykerReport>(
  first: R,
  second: R,
  firstSpec: Readonly<Record<string, readonly [number, number]>>,
  secondSpec: Readonly<Record<string, readonly [number, number]>>,
  total: number,
): { report: R; count: number };
