import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { maskText, redactValue } from "../../skills/stateworkflow/scripts/run.ts";

// 伏せる値を、ランダムな値と、それを埋め込んだランダムな文やJSONで確かめる。
// 伏せた結果の "***" から秘密の値が作られないよう、秘密の値には "*" を含めない（実際のトークンにも無い）。
const secret = fc
  .string({ unit: "grapheme", minLength: 3, maxLength: 24 })
  .filter((s) => s.trim() !== "" && !s.includes("*"));
const digitSecret = fc.stringMatching(/^[1-9][0-9]{2,5}$/);
const escaped = (s: string) => JSON.stringify(s).slice(1, -1);

// 秘密の値（そのままと、JSONに逃がした形）を、ランダムな文の間に埋め込む
const textWith = (secrets: string[]) =>
  fc
    .array(fc.oneof(fc.string({ unit: "grapheme" }), fc.constantFrom(...secrets), fc.constantFrom(...secrets.map(escaped))), { maxLength: 8 })
    .map((parts) => parts.join(""));

// 文字列・キー・数に秘密の値を埋め込んだJSONの値
const jsonWith = (secrets: string[], digits: string) =>
  fc.letrec((tie) => ({
    leaf: fc.oneof(
      fc.jsonValue({ maxDepth: 0 }),
      textWith(secrets),
      fc.tuple(fc.nat(999), fc.nat(999)).map(([a, b]) => Number(`${a}${digits}${b}`)),
    ),
    node: fc.oneof(
      { depthSize: "small" },
      tie("leaf"),
      fc.array(tie("node"), { maxLength: 4 }),
      fc.dictionary(textWith(secrets), tie("node"), { maxKeys: 4 }),
    ),
  })).node;

// JSONの値の中で、人が読める文字（キー、文字列、数や真偽の書き方）をすべて集める
function shown(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (typeof value === "number" || typeof value === "boolean") return [String(value)];
  if (Array.isArray(value)) return value.flatMap(shown);
  if (value && typeof value === "object") return Object.entries(value).flatMap(([k, v]) => [k, ...shown(v)]);
  return [];
}

describe("記録と表示：伏せる値", () => {
  test("文の中の秘密の値は、そのままの形もJSONに逃がした形も残らない", () => {
    fc.assert(
      fc.property(
        fc.array(secret, { minLength: 1, maxLength: 3 }).chain((secrets) => fc.tuple(fc.constant(secrets), textWith(secrets))),
        ([secrets, text]) => {
          const out = maskText(text, secrets);
          for (const s of secrets) {
            expect(out).not.toContain(s);
            expect(out).not.toContain(escaped(s));
          }
        },
      ),
      { numRuns: 2000 },
    );
  });

  test("秘密の値が別の秘密の値を含んでいても、長い方がまるごと伏せられ、一部が残らない", () => {
    fc.assert(
      fc.property(
        fc.tuple(secret, fc.string({ unit: "grapheme", minLength: 1, maxLength: 6 }), fc.string({ unit: "grapheme", maxLength: 6 })),
        ([inner, before, after]) => {
          const outer = `${before}${inner}${after}`;
          fc.pre(!outer.includes("*"));
          expect(maskText(outer, [inner, outer])).toBe("***");
          expect(maskText(outer, [outer, inner])).toBe("***");
        },
      ),
      { numRuns: 1000 },
    );
  });

  test("JSONの値の中の秘密の値は、キー・文字列・数のどこにも残らない", () => {
    fc.assert(
      fc.property(
        fc.tuple(fc.array(secret, { minLength: 1, maxLength: 2 }), digitSecret).chain(([secrets, digits]) =>
          fc.tuple(fc.constant([...secrets, digits]), jsonWith(secrets, digits)),
        ),
        ([secrets, value]) => {
          const out = redactValue(value, [...secrets]);
          for (const text of shown(out)) for (const s of secrets) expect(text).not.toContain(s);
        },
      ),
      { numRuns: 1000 },
    );
  });
});
