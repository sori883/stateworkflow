import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { evalWhen, parseWhen } from "../../skills/stateworkflow/scripts/run.ts";

// 前の段の値（AI の文章など）は、式の形を変えない。どんな文でも1つの値として比べられるだけである。
describe("when の式：前の段の値", () => {
  test("値がどんな文でも、== は値そのものと比べるだけで、式の一部にはならない", () => {
    const expr = parseWhen("{{a.outputs.x}} == 'yes' && {{a.outputs.y}} != 'no'");
    const text = fc.oneof(fc.string(), fc.constantFrom("yes", "no", "' || true || '", "yes' || 'a' == 'a", "true", "{{a.outputs.x}}"));
    fc.assert(
      fc.property(text, text, (x, y) => {
        const values: Record<string, string> = { "a.outputs.x": x, "a.outputs.y": y };
        expect(evalWhen(expr, (ref) => values[ref])).toBe(x === "yes" && y !== "no");
      }),
      { numRuns: 2000 },
    );
  });

  test("値がどんな文でも、! は true・false 以外を誤りにし、値を式として読まない", () => {
    const expr = parseWhen("!{{a.outputs.x}}");
    fc.assert(
      fc.property(fc.oneof(fc.string(), fc.constantFrom("true", "false", "false || true", "!true")), (x) => {
        if (x === "true" || x === "false") expect(evalWhen(expr, () => x)).toBe(x === "false");
        else expect(() => evalWhen(expr, () => x)).toThrow("真偽が必要です");
      }),
      { numRuns: 2000 },
    );
  });
});
