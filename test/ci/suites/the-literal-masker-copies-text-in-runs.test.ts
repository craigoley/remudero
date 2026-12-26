import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { test } from "node:test";
import { maskLiterals, stripComments } from "#src/lib/test-impact-map.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

/** Hard cases with the output of the scan that copied one character at a time, recorded from core main e5834794c. */
const RECORDED: { name: string; source: string; comments: string; lines: string; masked: string; conservative: string }[] = [
  {
    name: "code, a string and a comment",
    source: "a = b /* c */ + 'x y' + d // e\nf",
    comments: "a = b   + 'x y' + d \nf",
    lines: "a = b   + 'x y' + d \nf",
    masked: "a = b   + '   ' + d \nf",
    conservative: "a = b   + '   ' + d \nf",
  },
  {
    name: "nested templates",
    source: "const q = `a ${f(`b ${g({ k: `c` })} d`, '}')} e`; // done",
    comments: "const q = `a ${f(`b ${g({ k: `c` })} d`, '}')} e`; ",
    lines: "const q = `a ${f(`b ${g({ k: `c` })} d`, '}')} e`; ",
    masked: "const q = `  ${f(`  ${g({ k: ` ` })}  `, ' ')}  `; ",
    conservative: "const q = `  ${f(`  ${g({ k: ` ` })}  `, ' ')}  `; ",
  },
  {
    name: "escapes and dollars in a template",
    source: "f(`a \\` $b $ $${c} \\${d} {e}`) + k",
    comments: "f(`a \\` $b $ $${c} \\${d} {e}`) + k",
    lines: "f(`a \\` $b $ $${c} \\${d} {e}`) + k",
    masked: "f(`           ${c}          `) + k",
    conservative: "f(`           ${c}          `) + k",
  },
  {
    name: "a multi-line template",
    source: "x = `one\n two ${y\n + 'z'} three\n`;\nw",
    comments: "x = `one\n two ${y\n + 'z'} three\n`;\nw",
    lines: "x = `one\n two ${y\n + 'z'} three\n`;\nw",
    masked: "x = `   \n     ${y\n + ' '}      \n`;\nw",
    conservative: "x = `   \n     ${y\n + ' '}      \n`;\nw",
  },
  {
    name: "a comment, a template and a brace inside a substitution",
    source: "`${a /* } ` */ + { b: '`' }.b} c` + 'd'",
    comments: "`${a   + { b: '`' }.b} c` + 'd'",
    lines: "`${a   + { b: '`' }.b} c` + 'd'",
    masked: "`${a   + { b: ' ' }.b}  ` + ' '",
    conservative: "`${a   + { b: ' ' }.b}  ` + ' '",
  },
  {
    name: "comments inside strings",
    source: "u = 'http://a /* b */'; v = \"// c\"; w = `/* d */ // e`; /* 'f' */ g",
    comments: "u = 'http://a /* b */'; v = \"// c\"; w = `/* d */ // e`;   g",
    lines: "u = 'http://a /* b */'; v = \"// c\"; w = `/* d */ // e`;   g",
    masked: "u = '                '; v = \"    \"; w = `            `;   g",
    conservative: "u = '                '; v = \"    \"; w = `            `;   g",
  },
  {
    name: "strings inside comments",
    source: "a; // it's `here\nb = 'c'; /* \"d ` */ e = 'f'",
    comments: "a; \nb = 'c';   e = 'f'",
    lines: "a; \nb = 'c';   e = 'f'",
    masked: "a; \nb = ' ';   e = ' '",
    conservative: "a; \nb = ' ';   e = ' '",
  },
  {
    name: "a regular expression after blanks",
    source: "a = \t\n /'`\\/[/\"]/.test(b) + 'c'",
    comments: "a = \t\n /'`\\/[/\"]/.test(b) + 'c'",
    lines: "a = \t\n /'`\\/[/\"]/.test(b) + 'c'",
    masked: "a = \t\n /        /.test(b) + ' '",
    conservative: "a = \t\n /        /.test(b) + ' '",
  },
  {
    name: "a division between strings",
    source: "a = b / 'c' / d; e = f() / `g` / 2",
    comments: "a = b / 'c' / d; e = f() / `g` / 2",
    lines: "a = b / 'c' / d; e = f() / `g` / 2",
    masked: "a = b / ' ' / d; e = f() / ` ` / 2",
    conservative: "a = b / ' ' / d; e = f() / ` ` / 2",
  },
  {
    name: "a regular expression after a keyword",
    source: "if (a) return /['\"]/.test(b); return c / 2 / 'd'",
    comments: "if (a) return /['\"]/.test(b); return c / 2 / 'd'",
    lines: "if (a) return /['\"]/.test(b); return c / 2 / 'd'",
    masked: "if (a) return /['                            'd'",
    conservative: "if (a) return /    /.test(b); return c / 2 / ' '",
  },
  {
    name: "CRLF lines",
    source: "a = 'b'; // c\r\nd = `e\r\n f`;\r\n/* g\r\n */ h = 'i'\r\n",
    comments: "a = 'b'; \nd = `e\r\n f`;\r\n  h = 'i'\r\n",
    lines: "a = 'b'; \nd = `e\r\n f`;\r\n\n h = 'i'\r\n",
    masked: "a = ' '; \nd = `  \n  `;\r\n  h = ' '\r\n",
    conservative: "a = ' '; \r\nd = `  \n  `;\r\n  h = ' '\r\n",
  },
  {
    name: "a lone carriage return and wide blanks",
    source: "a \u00a0= 'b'\r + \u2028 /'/ + 'c'",
    comments: "a \u00a0= 'b'\r + \u2028 /'/ + 'c'",
    lines: "a \u00a0= 'b'\r + \u2028 /'/ + 'c'",
    masked: "a \u00a0= ' '\r + \u2028 / / + ' '",
    conservative: "refused: lexical context unknown at line 1 after a",
  },
  {
    name: "letters beyond ASCII",
    source: "\u00e9 = '\u00fc \u00df' + `\u00f1 ${\u00e7} \ud83d\ude00` // \u00f8",
    comments: "\u00e9 = '\u00fc \u00df' + `\u00f1 ${\u00e7} \ud83d\ude00` ",
    lines: "\u00e9 = '\u00fc \u00df' + `\u00f1 ${\u00e7} \ud83d\ude00` ",
    masked: "\u00e9 = '   ' + `  ${\u00e7}   ` ",
    conservative: "refused: lexical context unknown at line 1 after ",
  },
  {
    name: "a string cut at its line's end",
    source: "a = 'b c\nd = 'e'",
    comments: "a = 'b c\nd = 'e'",
    lines: "a = 'b c\nd = 'e'",
    masked: "a = '   \nd = ' '",
    conservative: "a = '   \nd = ' '",
  },
  {
    name: "a generator with a return type",
    source: "function* f(a: string): Generator<{ b: 'c' }> { yield /'d'/; }",
    comments: "function* f(a: string): Generator<{ b: 'c' }> { yield /'d'/; }",
    lines: "function* f(a: string): Generator<{ b: 'c' }> { yield /'d'/; }",
    masked: "function* f(a: string): Generator<{ b: ' ' }> { yield /' '/; }",
    conservative: "function* f(a: string): Generator<{ b: ' ' }> { yield /   /; }",
  },
  {
    name: "arrows, objects and postfix marks",
    source: "const f = (a) => ({ b: a! / 2, c: /`/ }); i++ / 2; g(a) => { /'/ }",
    comments: "const f = (a) => ({ b: a! / 2, c: /`/ }); i++ / 2; g(a) => { /'/ }",
    lines: "const f = (a) => ({ b: a! / 2, c: /`/ }); i++ / 2; g(a) => { /'/ }",
    masked: "const f = (a) => ({ b: a! /       /`                              ",
    conservative: "const f = (a) => ({ b: a! / 2, c: / / }); i++ / 2; g(a) => { / / }",
  },
  {
    name: "a line break before a mark",
    source: "a \n ! / 2",
    comments: "a \n ! / 2",
    lines: "a \n ! / 2",
    masked: "a \n ! / 2",
    conservative: "refused: lexical context unknown at line 2 after a",
  },
  {
    name: "a cut template",
    source: "const q = `a ${f(`b ${g(",
    comments: "const q = `a ${f(`b ${g(",
    lines: "const q = `a ${f(`b ${g(",
    masked: "const q = `  ${f(`  ${g(",
    conservative: "const q = `  ${f(`  ${g(",
  },
  {
    name: "a cut substitution",
    source: "const q = `a ${f(`b ${g({ k: `c` })} d`,",
    comments: "const q = `a ${f(`b ${g({ k: `c` })} d`,",
    lines: "const q = `a ${f(`b ${g({ k: `c` })} d`,",
    masked: "const q = `  ${f(`  ${g({ k: ` ` })}  `,",
    conservative: "const q = `  ${f(`  ${g({ k: ` ` })}  `,",
  },
  {
    name: "a cut start",
    source: "${f(`b ${g({ k: `c` })} d`, '}')} e`; // done",
    comments: "${f(`b ${g({ k: `c` })} d`, '}')} e`; // done",
    lines: "${f(`b ${g({ k: `c` })} d`, '}')} e`; // done",
    masked: "${f(`  ${g({ k: ` ` })}  `, ' ')} e`         ",
    conservative: "${f(`  ${g({ k: ` ` })}  `, ' ')} e`         ",
  },
  {
    name: "a cut comment",
    source: "a /* b 'c'",
    comments: "a  ",
    lines: "a  ",
    masked: "a  ",
    conservative: "a  ",
  },
  {
    name: "a cut escape",
    source: "a = 'b\\",
    comments: "a = 'b\\",
    lines: "a = 'b\\",
    masked: "a = ' \\",
    conservative: "a = ' \\",
  },
  {
    name: "a cut regular expression",
    source: "a = /b",
    comments: "a = /b",
    lines: "a = /b",
    masked: "a = /b",
    conservative: "refused: lexical context unknown at line 1 after =",
  },
  {
    name: "nothing",
    source: "",
    comments: "",
    lines: "",
    masked: "",
    conservative: "",
  },
];

function conservativeMask(source: string): string {
  try {
    return maskLiterals(source, { conservative: true });
  } catch (error) {
    return `refused: ${(error as Error).message}`;
  }
}

test("each hard case gives exactly the output recorded from the scan that copied one character at a time", () => {
  for (const { name, source, comments, lines, masked, conservative } of RECORDED) {
    assert.equal(stripComments(source), comments, `${name}: comments`);
    assert.equal(stripComments(source, { keepLines: true }), lines, `${name}: comments with lines kept`);
    assert.equal(maskLiterals(source), masked, `${name}: mask`);
    assert.equal(conservativeMask(source), conservative, `${name}: conservative mask`);
  }
});

/** One string node of 32 bytes for each of these characters needs three times the heap that the child gets. */
const CHARACTERS = 6_000_000;

/** Scan `source`, repeated to 6 million characters, in a child with a heap of 64 MiB, and count the repeats whose output is `expected`. */
function repeatsRight(source: string, expected: string, options: { conservative?: boolean }): { repeats: number; right: number } {
  const repeats = Math.ceil(CHARACTERS / source.length);
  const program = `
    const { maskLiterals } = await import(${JSON.stringify(`${REPO_ROOT}/src/lib/test-impact-map.ts`)});
    const masked = maskLiterals(${JSON.stringify(source)}.repeat(${repeats}), ${JSON.stringify(options)});
    const expected = ${JSON.stringify(expected)};
    let right = 0;
    while (masked.startsWith(expected, right * expected.length)) right += 1;
    console.log(right * expected.length === masked.length ? right : -1);`;
  const out = execFileSync(process.execPath,
    ["--max-old-space-size=64", "--import", "tsx", "--input-type=module", "-e", program],
    { cwd: REPO_ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  return { repeats, right: Number(out) };
}

/** The recorded cases that end where they began, so their output repeats with them. */
const WHOLE = ["code, a string and a comment", "nested templates", "a multi-line template", "comments inside strings",
  "strings inside comments", "a division between strings", "CRLF lines"].map((name) => RECORDED.find((row) => row.name === name)!);
/** Indented code with template text between the cases, as in a real file. Neither scan changes the code; both blank the text. */
const between = (text: string) => `${" ".repeat(600)}const describedTotal = describeTotalOfValues\n;\nreport = \`${text}\`\n;\n`;
const joined = (field: "source" | "masked" | "conservative") => WHOLE.map((row) =>
  `${row[field]}\n;\n${between(field === "source" ? "the sum of the values ".repeat(60) : " ".repeat(1320))}`).join("");

test("W1-T19090 criterion 1: the recorded output of the hard cases holds over 6 million characters in a heap of 64 MiB", () => {
  const { repeats, right } = repeatsRight(joined("source"), joined("masked"), {});
  assert.equal(right, repeats);
});

test("W1-T19090 criterion 2: the conservative scan gives its recorded output over 6 million characters in the same heap", () => {
  const { repeats, right } = repeatsRight(joined("source"), joined("conservative"), { conservative: true });
  assert.equal(right, repeats);
});
