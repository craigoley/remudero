/** W1-T20369: types for scripts/stream-error-listener-census.mjs. */
export interface UnheardStream { file: string; place: string; makes: string }
export declare function unheardStreams(source: string, file: string): UnheardStream[];
export declare function streamErrorListenerCensus(root: string): { read: number; parsed: number; findings: UnheardStream[] };
