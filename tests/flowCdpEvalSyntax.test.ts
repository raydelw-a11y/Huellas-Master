import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const DRIVER_PATH = path.resolve(process.cwd(), 'server/flowCdpDriver.ts');

/**
 * Reconstructs the runtime JS string produced by a TS string literal or
 * template expression passed to `evalJson(...)`, substituting every `${...}`
 * interpolation with a safe JS literal (`"__EXPR__"` or `0` inside numeric contexts).
 * Using the real TS AST guarantees escape sequences (`\\/` vs `\/`) are evaluated
 * identically to how Node evaluates the template literal at runtime before sending
 * it to Chrome `Runtime.evaluate`.
 */
function materializeEvalSnippet(node: ts.Expression): string | null {
  if (ts.isNoSubstitutionTemplateLiteral(node) || ts.isStringLiteral(node)) {
    return node.text;
  }
  if (ts.isTemplateExpression(node)) {
    let out = node.head.text;
    for (const span of node.templateSpans) {
      const exprText = span.expression.getText();
      // JSON.stringify(...) interpolations are always valid JS expressions; replace with `"__JSON__"`
      // Numeric interpolations (timeouts, indexes, counts) work with `0` or `"__EXPR__"`; `0` is valid
      // both as a standalone expression, in arithmetic, in comparisons, and as a JSON-like value.
      const replacement = /JSON\.stringify/i.test(exprText) ? '"__JSON__"' : '0';
      out += replacement + span.literal.text;
    }
    return out;
  }
  return null;
}

test('all evalJson JS snippets in server/flowCdpDriver.ts parse cleanly with zero SyntaxError', () => {
  const src = fs.readFileSync(DRIVER_PATH, 'utf8');
  const sf = ts.createSourceFile(DRIVER_PATH, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

  const checked: Array<{ line: number; preview: string }> = [];
  const failures: Array<{ line: number; error: string; preview: string }> = [];

  function visit(node: ts.Node) {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const isEvalJson =
        (ts.isPropertyAccessExpression(callee) && callee.name.text === 'evalJson') ||
        (ts.isIdentifier(callee) && callee.text === 'evalJson');
      if (isEvalJson && node.arguments.length >= 1) {
        const arg0 = node.arguments[0];
        const snippet = materializeEvalSnippet(arg0);
        if (snippet !== null) {
          const { line } = sf.getLineAndCharacterOfPosition(arg0.getStart(sf));
          const line1 = line + 1;
          const preview = snippet.replace(/\s+/g, ' ').slice(0, 120);
          checked.push({ line: line1, preview });
          try {
            // Compile as an expression/statement body exactly as Chrome Runtime.evaluate parses it.
            // Wrapping in `return (${snippet});` validates that it is a syntactically valid JS expression.
            // eslint-disable-next-line no-new-func
            new Function(`return (\n${snippet}\n);`);
          } catch (err: any) {
            failures.push({
              line: line1,
              error: String(err?.message || err),
              preview,
            });
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);

  assert.ok(
    checked.length >= 40,
    `Expected to syntax-check at least 40 evalJson snippets in flowCdpDriver.ts, found ${checked.length}`
  );
  assert.deepEqual(
    failures,
    [],
    `Found evalJson JS snippet(s) with SyntaxError in server/flowCdpDriver.ts:\n${failures
      .map((f) => `  line ${f.line}: ${f.error}\n    ${f.preview}`)
      .join('\n')}`
  );
});
