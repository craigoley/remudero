/** W1-T15950: types for scripts/mutation-split.mjs. */
export declare function mutantSpans(fileName: string, source: string): Promise<Array<[number, number]>>;
export declare function chooseSplit(
  spans: ReadonlyArray<readonly [number, number]>,
  lineCount: number,
): { line: number; first: number; second: number; total: number };
