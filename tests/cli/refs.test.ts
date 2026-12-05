import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { work, cli, run, onlyRunId, state, responses, useWorkdir } from "../support/harness.ts";

useWorkdir();

describe("前の段の結果の参照", () => {
  test("when が false の段を飛ばし、true の段を実行する", () => {
    responses([{ structured: { major: false } }]);
    const r = run(`
name: when
steps:
  - id: judge
    agent:
      prompt: 判定して
      schema: { type: object, properties: { major: { type: boolean } }, required: [major] }
  - id: approve
    when: "{{judge.major}}"
    gate: 承認しますか
  - id: always
    when: true
    script: touch always.txt
`);
    expect(r.code).toBe(0);
    expect(state().steps.approve.status).toBe("skipped");
    expect(existsSync(join(work, "always.txt"))).toBe(true);
  });

  test("when の式で、否定・比較・かつ・または を使って分岐し、左だけで決まれば右を見ない", () => {
    const r = run(`name: expr
steps:
  - id: a
    script: |
      echo "n=3" >> "$STATEWORKFLOW_OUTPUT"
      echo "flag=false" >> "$STATEWORKFLOW_OUTPUT"
  - id: b
    when: "!{{a.outputs.flag}}"
    script: "true"
  - id: c
    when: "{{a.outputs.n}} > 5 || false"
    script: "true"
  - id: d
    when: "({{a.outputs.n}} == '3' || {{a.outputs.n}} == '4') && {{a.outputs.flag}} != 'true'"
    script: "true"
  - id: e
    when: "false && {{c.stdout}}"
    script: "true"
`);
    expect(r.code).toBe(0);
    const st = state().steps;
    expect([st.b.status, st.c.status, st.d.status, st.e.status]).toEqual(["success", "skipped", "success", "skipped"]);
  });

  test("when の式で型が違う値を比べたら、偽にせずその段を失敗にする", () => {
    const r = run(`name: exprtype\nsteps:\n  - id: a\n    script: echo "n=3" >> "$STATEWORKFLOW_OUTPUT"\n  - id: b\n    when: "{{a.outputs.n}} == 3"\n    script: "true"\n`);
    expect(r.code).toBe(1);
    expect(state().steps.b.error).toBe('型が違うので比べられません: "3"（string） と 3（number）');
  });

  test("when が true・false 以外なら失敗する", () => {
    const r = run(`name: whenbad\nsteps:\n  - id: a\n    script: echo yes\n  - id: b\n    when: "{{a.stdout}}"\n    script: "true"\n`);
    expect(r.code).toBe(1);
    expect(state().steps.b.error).toContain("true か false");
  });

  test("id や出力の名前が __proto__・constructor でも、自分の値だけを読む", () => {
    const r = run(`
name: proto
steps:
  - id: __proto__
    script: echo "__proto__=own" >> "$STATEWORKFLOW_OUTPUT"
  - id: g
    gate: "{{__proto__.outputs.__proto__}}"
  - id: c
    script: "true"
    env:
      X: "{{__proto__.outputs.constructor}}"
`);
    expect(r.code).toBe(3);
    expect(r.stderr).toContain("[waiting] g: own");
    expect(cli("approve", onlyRunId()).code).toBe(1);
    expect(state().steps.c.error).toContain("の値がありません");
  });
});
