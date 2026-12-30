/** A child runner starts its own test protocol; never inherit its parent's IPC marker or preloads. */
export function withoutNodeTestContext(parent: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...parent };
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_OPTIONS;
  return env;
}
