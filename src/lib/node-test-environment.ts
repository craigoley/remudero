/** A native child must start its own test runner, without the parent's recursion guard or loader flags. */
export function withoutNodeTestContext(parent: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const child = { ...parent };
  delete child.NODE_TEST_CONTEXT;
  delete child.NODE_OPTIONS;
  return child;
}
