import { describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { work, runsDir, cli, run, calls, useWorkdir } from "../support/harness.ts";

useWorkdir();

describe("実行前の検証", () => {
  test.each([
    ["id の重複", `steps:\n  - id: a\n    script: "true"\n  - id: a\n    script: "true"`, "id が重複"],
    ["段の種類が2つ", `steps:\n  - id: a\n    script: "true"\n    gate: ok`, "どれか1つだけ"],
    ["段の種類に無い項目", `steps:\n  - id: g\n    gate: ok\n    timeout_minutes: 1`, "知らない項目です: timeout_minutes"],
    ["後の段への参照", `steps:\n  - id: a\n    script: "true"\n    env: { X: "{{b.stdout}}" }\n  - id: b\n    script: "true"`, "前の段"],
    ["gate 段の参照", `steps:\n  - id: g\n    gate: ok\n  - id: b\n    script: "true"\n    env: { X: "{{g.stdout}}" }`, "gate 段の結果"],
    ["script の中の {{}}", `steps:\n  - id: a\n    script: echo "{{x.stdout}}"`, "{{...}} を書けません"],
    ["動くコードを変える env", `steps:\n  - id: a\n    script: "true"\n    env: { BASH_ENV: x }`, "env に BASH_ENV は書けません"],
    ["処理系が読む env に {{...}} の値", `steps:\n  - id: a\n    script: echo x\n  - id: b\n    script: node -e 1\n    env: { NODE_OPTIONS: "{{a.stdout}}" }`, "env の NODE_OPTIONS に {{...}} の値は渡せません"],
    ["env の名前の形", `steps:\n  - id: a\n    script: "true"\n    env: { "BASH_FUNC_echo%%": "() { :; }" }`, "env の名前は英字"],
    ["on_fail に max_retries が無い", `steps:\n  - id: a\n    script: "true"\n    on_fail: a`, "max_retries"],
    ["when の式の誤り", `steps:\n  - id: a\n    when: "true &&"\n    script: "true"`, "when の式が読めません: 式が途中で終わっています"],
    ["on_fail の無い retry_wait_seconds", `steps:\n  - id: a\n    script: "true"\n    retry_wait_seconds: 1`, "retry_wait_seconds は on_fail と一緒に"],
    ["retry_backoff の範囲", `steps:\n  - id: a\n    script: "true"\n    on_fail: a\n    max_retries: 1\n    retry_wait_seconds: 1\n    retry_backoff: 20`, "retry_backoff は 1 以上 10 以下"],
    ["command と claude の段の項目", `steps:\n  - id: a\n    agent: { prompt: p, command: codex exec -, allowed_tools: [Read] }`, "agent.allowed_tools は command と一緒に書けません"],
    ["command に claude", `steps:\n  - id: a\n    agent: { prompt: p, command: "FOO=1 /usr/local/bin/claude -p" }`, "agent.command に claude は書けません"],
    ["command の中の {{}}", `steps:\n  - id: a\n    script: echo x\n  - id: b\n    agent: { prompt: p, command: "codex exec {{a.stdout}}" }`, "agent.command には {{...}} を書けません"],
    ["戻る範囲の外の {{failure:...}}", `steps:\n  - id: a\n    script: "true"\n    env: { X: "{{failure:c.output}}" }\n  - id: b\n    script: "true"\n  - id: c\n    script: "true"\n    on_fail: b\n    max_retries: 1`, "c の on_fail で戻る範囲（b から c の前まで）の段にだけ書けます"],
    ["{{failure:...}} の項目", `steps:\n  - id: b\n    script: "true"\n    env: { X: "{{failure:c.stdout}}" }\n  - id: c\n    script: "true"\n    on_fail: b\n    max_retries: 1`, "の項目は output・error・count のどれか"],
    ["parallel の中の gate", `steps:\n  - id: g\n    parallel:\n      - id: a\n        script: "true"\n      - id: b\n        gate: ok`, "parallel の中に gate は置けません"],
    ["parallel の中の command", `steps:\n  - id: g\n    parallel:\n      - id: a\n        agent: { prompt: p, command: codex exec - }`, "parallel の中に command の agent は置けません"],
    ["parallel の中の書く AI", `steps:\n  - id: g\n    parallel:\n      - id: a\n        agent: { prompt: p, allowed_tools: [Read, Edit] }`, "allowed_tools を読むだけの道具（Read・Glob・Grep）で書いてください"],
    ["parallel の中の on_fail", `steps:\n  - id: g\n    parallel:\n      - id: a\n        script: "true"\n        on_fail: a\n        max_retries: 1`, "on_fail は parallel の中の段には書けません"],
    ["parallel の中の段への on_fail", `steps:\n  - id: g\n    parallel:\n      - id: a\n        script: "true"\n  - id: b\n    script: "true"\n    on_fail: a\n    max_retries: 1`, "on_fail の戻り先は"],
    ["同じ parallel の中の参照", `steps:\n  - id: g\n    parallel:\n      - id: a\n        script: "true"\n      - id: b\n        script: "true"\n        env: { X: "{{a.stdout}}" }`, "同じ parallel の中の段にはできません"],
    ["parallel のまとまりの参照", `steps:\n  - id: g\n    parallel:\n      - id: a\n        script: "true"\n  - id: b\n    script: "true"\n    env: { X: "{{g.stdout}}" }`, "parallel のまとまりの結果は参照できません"],
    ["parallel の中と外で同じ id", `steps:\n  - id: g\n    parallel:\n      - id: a\n        script: "true"\n  - id: a\n    script: "true"`, "id が重複"],
    ["timeout_minutes の上限", `steps:\n  - id: a\n    script: "true"\n    timeout_minutes: 40000`, "timeout_minutes は 10080 以下の正の数"],
    ["schema の確かめられない書き方", `steps:\n  - id: a\n    agent:\n      prompt: p\n      schema: { type: object, properties: { n: { type: integer, minimum: 1 } } }`, ".properties.n.minimum はランナーが確かめられない書き方です"],
    ["schema の知らない type", `steps:\n  - id: a\n    agent:\n      prompt: p\n      schema: { type: obj }`, ".type は object"],
    ["schema の enum にオブジェクト", `steps:\n  - id: a\n    agent:\n      prompt: p\n      schema: { enum: [{ a: 1 }] }`, ".enum は文字列・有限の数・真偽値・null の配列"],
    ["schema の enum に有限でない数", `steps:\n  - id: a\n    agent:\n      prompt: p\n      schema: { enum: [.nan] }`, ".enum は文字列・有限の数・真偽値・null の配列"],
  ])("%s は run でも run --dry-run でも誤りにし、1段も動かさない", (_, body, message) => {
    const r = run(`name: invalid\n${body}\n`);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain(message);
    const c = cli("run", "flow.yaml", "--dry-run");
    expect(c.code).toBe(2);
    expect(c.stderr).toContain(message);
    expect(existsSync(runsDir)).toBe(false);
  });

  test("run --dry-run は誤りが無ければ段の並びを出し、何も実行せず記録も作らない", () => {
    writeFileSync(
      join(work, "flow.yaml"),
      `name: dry
steps:
  - id: a
    script: touch ran.txt
  - id: b
    when: "{{a.outputs.go}}"
    agent:
      prompt: p
      allowed_tools: [Read]
      max_budget_usd: 1
    on_fail: a
    max_retries: 2
    retry_wait_seconds: 5
    retry_backoff: 2
  - id: c
    gate: よいですか？
  - id: d
    agent:
      prompt: p
      command: codex exec -
  - id: e
    parallel:
      - id: e1
        script: "true"
      - id: e2
        agent: { prompt: p, allowed_tools: [Read, Grep] }
    on_fail: a
    max_retries: 1
`,
    );
    const r = cli("run", "flow.yaml", "--dry-run");
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("段は5つ");
    expect(r.stdout).toContain("2. b  agent  条件 {{a.outputs.go}}  道具 Read  予算 $1");
    expect(r.stdout).toContain("失敗したら a へ戻る（2回まで、5秒から2倍ずつ待つ）");
    expect(r.stdout).toContain("3. c  gate");
    expect(r.stdout).toContain("4. d  agent  command（権限はその CLI の設定に従う）");
    expect(r.stdout).toContain("5. e  parallel  中の段 e1, e2 を同時に動かし、1つでも失敗したら全部止める");
    expect(r.stdout).toContain("- e2  agent  道具 Read, Grep");
    expect(existsSync(join(work, "ran.txt"))).toBe(false);
    expect(calls()).toHaveLength(0);
    expect(existsSync(runsDir)).toBe(false);
  });
});
