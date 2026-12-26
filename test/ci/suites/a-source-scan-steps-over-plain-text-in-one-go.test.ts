/**
 * The test selector reads every source and test file with one scanner (stripComments, maskLiterals). It took a step per
 * character, and V8 coverage counts each step, so one selection took 64 s under coverage and one suite that makes two held
 * its CI shard for 288 s (run 51897186151). The scanner now takes one step for a run of text no rule looks at.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { maskLiterals, scanSteps, stripComments } from "#src/lib/test-impact-map.js";

const stepsOf = (text: string): number => {
  const before = scanSteps();
  stripComments(text);
  maskLiterals(text);
  return scanSteps() - before;
};

test("a run of plain text costs the source scan the same steps however long it is", () => {
  const shapes: Record<string, (fill: string) => string> = {
    code: (fill) => `const a = 1;${fill}\nconst b = "s";\n`,
    "a line comment": (fill) => `const a = 1; // ${fill}\nconst b = 2;\n`,
    "a string": (fill) => `const a = "${fill}";\n`,
    "a template's text": (fill) => `const a = \`${fill}\`;\n`,
    "a template's substitution": (fill) => `const a = \`\${${fill}}\`;\n`,
  };
  for (const [name, shape] of Object.entries(shapes)) {
    assert.equal(stepsOf(shape("word ".repeat(2_000))), stepsOf(shape("word ")), name);
  }
});

test("stepping over plain text changes no scan", () => {
  // [source, stripComments, maskLiterals]
  const cases: Array<[string, string, string]> = [
    ["a = b / c; // d\ne", "a = b / c; \ne", "a = b / c; \ne"],
    ["return x   /y/ 2", "return x   /y/ 2", "return x   /y/ 2"],
    ["f(  /[/]'/ , 'q' ) // t", "f(  /[/]'/ , 'q' ) ", "f(  /    / , ' ' ) "],
    ["x = {}  /2/ 3 'a", "x = {}  /2/ 3 'a", "x = {}  / / 3 'a"],
    ["'a\\'b' + \"c\\\\\" // z", "'a\\'b' + \"c\\\\\" ", "'    ' + \"   \" "],
    ["'open\nnext // gone\n", "'open\nnext \n", "'    \nnext \n"],
    ["`a $ \\` ${ {b: \"}\"}.b /* c */ } d`", "`a $ \\` ${ {b: \"}\"}.b   } d`", "`       ${ {b: \" \"}.b   }  `"],
    ["`${`${a}{`}` // tail", "`${`${a}{`}` ", "`${`${a} `}` "],
    ["`${ /}/ }`;// x", "`${ /}/ }`;", "`${ / / }`;"],
    ["a /* b\nc */ d", "a   d", "a   d"],
    ["// only", "", ""],
    ["'end\\", "'end\\", "'   \\"],
    ["", "", ""],
  ];
  for (const [source, stripped, masked] of cases) {
    assert.equal(stripComments(source), stripped, JSON.stringify(source));
    assert.equal(maskLiterals(source), masked, JSON.stringify(source));
  }
  assert.equal(stripComments("a /* b\nc */ d // e\nf", { keepLines: true }), "a \n d \nf");
});
