/** A native child must start its own test runner, without the parent's recursion guard or loader flags. */
export function withoutNodeTestContext(parent: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const child = { ...parent };
  delete child.NODE_TEST_CONTEXT;
  delete child.NODE_OPTIONS;
  return child;
}

/** Keep inherited runtime options while removing the parent's test guard and loaders. */
export function withoutTestRunnerGuard(parent: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const child = { ...parent };
  delete child.NODE_TEST_CONTEXT;
  const tokens = (child.NODE_OPTIONS ?? "").split(/\s+/).filter(Boolean);
  const kept: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    if (/^(?:--require|-r|--loader|--experimental-loader)$/.test(tokens[i])) {
      i++;
    } else if (!/^(?:--require|-r|--loader|--experimental-loader)=/.test(tokens[i])) {
      kept.push(tokens[i]);
    }
  }
  if (kept.length) child.NODE_OPTIONS = kept.join(" ");
  else delete child.NODE_OPTIONS;
  return child;
}
