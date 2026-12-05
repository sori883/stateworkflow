import { describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { work, runsDir, run, onlyRunId, state, events, record, responses, calls, file, useWorkdir } from "../support/harness.ts";

useWorkdir();

describe("agent 段", () => {
  test("指示を標準入力で渡し、段の項目をフラグにし、返事と構造化出力を後の段で使う", () => {
    responses([{ result: "要約の文章", tool: "Bash" }, { structured: { major: true, info: { n: 2 } } }]);
    const r = run(`
name: agent
steps:
  - id: summarize
    agent:
      prompt: 要約して
      allowed_tools: [Read, "Bash(bun test:*)"]
      model: haiku
      max_budget_usd: 0.5
      permission_mode: acceptEdits
  - id: judge
    agent:
      prompt: "判定して: {{summarize.output}}"
      schema: { type: object, properties: { major: { type: boolean } }, required: [major] }
  - id: use
    script: printf '%s|%s' "$M" "$N" > used.txt
    env:
      M: "{{judge.major}}"
      N: "{{judge.info.n}}"
`);
    expect(r.code).toBe(0);
    expect(file("used.txt")).toBe("true|2");
    const [c1, c2] = calls();
    expect(c1.stdin).toBe("要約して");
    expect(c1.args).toEqual(expect.arrayContaining(["-p", "--output-format", "stream-json", "--strict-mcp-config", "--setting-sources", "", "--tools", "Read,Bash", "--allowedTools", "Read,Bash(bun test:*)", "--model", "haiku", "--max-budget-usd", "0.5", "--permission-mode", "acceptEdits"]));
    expect(c2.stdin).toBe("判定して: 要約の文章");
    expect(c2.args).toContain("--json-schema");
    expect(c2.args).toEqual(expect.arrayContaining(["--permission-mode", "dontAsk"]));
    expect(c2.args).not.toContain("--tools");
    expect(record("steps/summarize/1/output.log")).toContain("tool_use: Bash");
    expect(existsSync(join(runsDir, onlyRunId(), "steps/summarize/1/stream.jsonl"))).toBe(true);
    expect(events().find((e) => e.event === "step_finished" && e.step === "judge").cost_usd).toBe(0.01);
  });

  test("allowed_tools が空なら道具をすべて外す", () => {
    responses([{ result: "ok" }]);
    const r = run(`name: notools\nsteps:\n  - id: a\n    agent: { prompt: x, allowed_tools: [] }\n`);
    expect(r.code).toBe(0);
    const args = calls()[0].args as string[];
    expect(args[args.indexOf("--tools") + 1]).toBe("");
    expect(args).not.toContain("--allowedTools");
  });

  test.each([
    ["schema に合わない", { structured: { major: "yes" } }, "schema に合いません"],
    ["claude がエラーを返した", { is_error: true, exit: 1 }, "claude がエラーを返しました: error_during_execution"],
    ["result の行が無い", { no_result: true, result: "途中" }, "claude の出力に result の行がありません"],
  ])("%s ときは失敗にし、後の段へ進まない", (_, reply, message) => {
    responses([reply]);
    const r = run(`
name: agentfail
steps:
  - id: a
    agent:
      prompt: p
      schema: { type: object, properties: { major: { type: boolean } }, required: [major] }
  - id: b
    script: touch after.txt
`);
    expect(r.code).toBe(1);
    expect(state().steps.a.error).toContain(message);
    expect(existsSync(join(work, "after.txt"))).toBe(false);
  });
});

describe("agent 段の command", () => {
  test("command を bash で動かし、指示を標準入力で、schema をファイルで渡し、標準出力の JSON を後の段で使う", () => {
    // 本物の CLI の代わりに、受け取ったものを書き残して JSON を返すスクリプトを使う
    writeFileSync(
      join(work, "fake-ai.sh"),
      `cat > got-prompt.txt; cp "$STATEWORKFLOW_SCHEMA_FILE" got-schema.json; echo "$STATEWORKFLOW_SCHEMA_FILE" > got-path.txt; echo '{"risky": true}'\n`,
    );
    const r = run(`
name: other-ai
steps:
  - id: diff
    script: echo "+ rm -rf /"
  - id: second
    agent:
      prompt: "危ないか判定して: {{diff.stdout}}"
      command: bash fake-ai.sh --sandbox read-only
      schema: { type: object, properties: { risky: { type: boolean } }, required: [risky] }
  - id: use
    script: printf '%s' "$R" > used.txt
    env: { R: "{{second.risky}}" }
`);
    expect(r.code).toBe(0);
    expect(file("got-prompt.txt")).toBe("危ないか判定して: + rm -rf /");
    expect(JSON.parse(file("got-schema.json")).required).toEqual(["risky"]);
    expect(existsSync(file("got-path.txt").trim())).toBe(false);
    expect(file("used.txt")).toBe("true");
    expect(state().steps.second.output).toBe('{"risky": true}');
    expect(record("steps/second/1/prompt.txt")).toBe("危ないか判定して: + rm -rf /");
    expect(calls()).toHaveLength(0);
  });

  test.each([
    ["終了コードが 0 でない", "echo oops >&2; exit 3", "command の終了コード 3"],
    ["標準出力が JSON でない", "echo 'はい、危険です'", "command の標準出力が JSON ではありません"],
    ["標準出力が schema に合わない", `echo '{"risky": "yes"}'`, "schema に合いません"],
  ])("%s ときは失敗にし、後の段へ進まない", (_, command, message) => {
    const r = run(`
name: other-ai-fail
steps:
  - id: a
    agent:
      prompt: p
      command: ${JSON.stringify(command)}
      schema: { type: object, properties: { risky: { type: boolean } }, required: [risky] }
  - id: b
    script: touch after.txt
`);
    expect(r.code).toBe(1);
    expect(state().steps.a.error).toContain(message);
    expect(existsSync(join(work, "after.txt"))).toBe(false);
  });
});
