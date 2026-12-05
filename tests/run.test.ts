// ランナーの約束（docs/spec.md）を1つずつ確かめる。テストは約束ごとに1つで、describe は仕様の節に合わせる。
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const RUNNER = resolve(import.meta.dir, "../skills/stateworkflow/scripts/run.ts");
const FAKE = resolve(import.meta.dir, "fake-claude.ts");
chmodSync(FAKE, 0o755);

let work: string;
let runsDir: string;

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "stateworkflow-"));
  runsDir = join(work, "runs");
  writeFileSync(join(work, "responses.json"), "[]");
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

function env() {
  return { ...process.env, STATEWORKFLOW_CLAUDE: FAKE, FAKE_CLAUDE_DIR: work };
}

function cli(...args: string[]) {
  const p = Bun.spawnSync(["bun", RUNNER, ...args, "--runs-dir", runsDir], { cwd: work, env: env(), stdin: "ignore" });
  return { code: p.exitCode, stdout: p.stdout.toString(), stderr: p.stderr.toString() };
}

function run(yaml: string) {
  writeFileSync(join(work, "flow.yaml"), yaml);
  return cli("run", "flow.yaml");
}

// 終わるのを待たずに run を始める（中断や同時実行を確かめるため）
function start(yaml: string) {
  writeFileSync(join(work, "flow.yaml"), yaml);
  return Bun.spawn(["bun", RUNNER, "run", "flow.yaml", "--runs-dir", runsDir], { cwd: work, env: env(), stdin: "ignore", stdout: "ignore", stderr: "ignore" });
}

async function waitForFile(name: string) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !existsSync(join(work, name))) await Bun.sleep(50);
  expect(existsSync(join(work, name))).toBe(true);
}

function onlyRunId(): string {
  const ids = readdirSync(runsDir);
  expect(ids).toHaveLength(1);
  return ids[0]!;
}

function state(runId = onlyRunId()) {
  return JSON.parse(readFileSync(join(runsDir, runId, "state.json"), "utf8"));
}

function events(runId = onlyRunId()) {
  return readFileSync(join(runsDir, runId, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
}

function record(path: string) {
  return readFileSync(join(runsDir, onlyRunId(), path), "utf8");
}

function responses(list: unknown[]) {
  writeFileSync(join(work, "responses.json"), JSON.stringify(list));
}

function calls() {
  const path = join(work, "calls.jsonl");
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
}

function file(path: string) {
  return readFileSync(join(work, path), "utf8");
}

function lines(path: string) {
  return file(path).trim().split("\n").length;
}

function isRunning(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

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

describe("script 段", () => {
  test("上から順に動き、結果を env で後の段に渡し、記録を残す", () => {
    const r = run(`
name: basic
steps:
  - id: hello
    script: |
      echo "hello world"
      echo "count=3" >> "$STATEWORKFLOW_OUTPUT"
      printf 'body<<EOF\\nline1\\nline2\\nEOF\\n' >> "$STATEWORKFLOW_OUTPUT"
      echo "## 要約です" >> "$STATEWORKFLOW_STEP_SUMMARY"
  - id: use
    script: printf '%s|%s|%s' "$A" "$B" "$C" > used.txt
    env:
      A: "{{hello.stdout}}"
      B: "{{hello.outputs.count}}"
      C: "{{hello.outputs.body}}"
`);
    expect(r.code).toBe(0);
    expect(file("used.txt")).toBe("hello world|3|line1\nline2");
    expect(onlyRunId()).toMatch(/^\d{8}-\d{6}-basic$/);
    expect(state().status).toBe("success");
    for (const f of ["workflow.yaml", "state.json", "events.jsonl", "summary.md", "steps/hello/1/output.log", "steps/hello/1/command.sh"]) {
      expect(existsSync(join(runsDir, onlyRunId(), f))).toBe(true);
    }
    expect(record("steps/hello/1/output.log")).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z hello world$/m);
    expect(record("summary.md")).toContain("## 要約です");
    expect(events().map((e) => e.event)).toEqual(["run_started", "step_started", "step_finished", "step_started", "step_finished", "run_finished"]);
  });

  test("bash -eo pipefail で動き、パイプの途中の失敗で段が失敗する", () => {
    const r = run(`name: pipefail\nsteps:\n  - id: bad\n    script: |\n      false | true\n      touch reached.txt\n`);
    expect(r.code).toBe(1);
    expect(existsSync(join(work, "reached.txt"))).toBe(false);
    expect(state().steps.bad.status).toBe("failure");
  });

  test("引き継いだ BASH_ENV を bash に読ませない", () => {
    writeFileSync(join(work, "startup.sh"), "touch startup-ran.txt\n");
    writeFileSync(join(work, "flow.yaml"), `name: startup\nsteps:\n  - id: a\n    script: echo ok\n`);
    const p = Bun.spawnSync(["bun", RUNNER, "run", "flow.yaml", "--runs-dir", runsDir], {
      cwd: work,
      env: { ...env(), BASH_ENV: join(work, "startup.sh") },
      stdin: "ignore",
    });
    expect(p.exitCode).toBe(0);
    expect(existsSync(join(work, "startup-ran.txt"))).toBe(false);
  });
});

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

describe("parallel", () => {
  test("中の段を同時に動かし、全部が成功か飛ばしなら進み、後の段は中の段を id で参照する", () => {
    responses([{ structured: { risky: true } }]);
    const r = run(`
name: par
steps:
  - id: checks
    parallel:
      - id: a
        timeout_minutes: 0.1
        script: |
          touch a.started
          while [ ! -f b.started ]; do sleep 0.05; done
          echo "n=1" >> "$STATEWORKFLOW_OUTPUT"
      - id: b
        timeout_minutes: 0.1
        script: |
          touch b.started
          while [ ! -f a.started ]; do sleep 0.05; done
      - id: review
        agent:
          prompt: 判定して
          allowed_tools: [Read, Glob, Grep]
          schema: { type: object, properties: { risky: { type: boolean } }, required: [risky] }
      - id: off
        when: "false"
        script: touch off.txt
  - id: use
    script: printf '%s|%s' "$N" "$R" > used.txt
    env: { N: "{{a.outputs.n}}", R: "{{review.risky}}" }
`);
    expect(r.code).toBe(0);
    expect(file("used.txt")).toBe("1|true");
    expect(existsSync(join(work, "off.txt"))).toBe(false);
    const steps = state().steps;
    expect([steps.checks.status, steps.a.status, steps.b.status, steps.review.status, steps.off.status]).toEqual(["success", "success", "success", "success", "skipped"]);
    expect(calls()[0].args).toEqual(expect.arrayContaining(["--tools", "Read,Glob,Grep"]));
    expect(existsSync(join(runsDir, onlyRunId(), "steps/a/1/output.log"))).toBe(true);
  });

  test("1つ失敗したら、ほかの段を止め、on_fail で戻ると中の段を全部やり直し、失敗した段の出力を渡す", () => {
    const started = Date.now();
    const r = run(`
name: parfail
steps:
  - id: prep
    script: printf '%s\\n' "$WHY" >> prep.txt
    env: { WHY: "{{failure:checks.output}}" }
  - id: checks
    parallel:
      - id: slow
        script: |
          echo x >> slow.txt
          if [ "$(wc -l < prep.txt)" -lt 2 ]; then sleep 30; fi
      - id: ok
        script: echo x >> ok.txt
      - id: bad
        script: |
          if [ "$(wc -l < prep.txt)" -lt 2 ]; then sleep 0.3; echo 壊れている; exit 1; fi
    on_fail: prep
    max_retries: 1
`);
    expect(r.code).toBe(0);
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(file("prep.txt")).toBe("\n壊れている\n");
    expect(lines("slow.txt")).toBe(2);
    expect(lines("ok.txt")).toBe(2);
    const finished = events().filter((e) => e.event === "step_finished" && e.step !== "prep");
    expect(finished.filter((e) => e.step === "slow").map((e) => e.status)).toEqual(["cancelled", "success"]);
    expect(finished.find((e) => e.step === "checks")).toMatchObject({ status: "failure", error: "bad が失敗しました: 終了コード 1" });
  });

  test("中の段が起動する前に失敗したら、まだ始めていない段は始めない", () => {
    const r = run(`
name: parearly
steps:
  - id: prep
    script: echo maybe
  - id: checks
    parallel:
      - id: bad
        when: "{{prep.stdout}}"
        script: touch bad.txt
      - id: later
        script: touch later.txt
`);
    expect(r.code).toBe(1);
    expect(existsSync(join(work, "later.txt"))).toBe(false);
    expect(state().steps.later.status).toBe("pending");
    expect(state().steps.checks.error).toContain("bad が失敗しました: when の結果は true か false");
  });

  test("Ctrl-C ですべての子を止めて cancelled にし、resume は成功した中の段を残して残りだけ動かす", async () => {
    const p = start(`
name: parcancel
steps:
  - id: checks
    parallel:
      - id: quick
        script: echo x >> quick.txt
      - id: s1
        script: |
          touch s1.started
          if [ ! -f go ]; then sleep 30; fi
      - id: s2
        script: |
          touch s2.started
          if [ ! -f go ]; then sleep 30; fi
`);
    await waitForFile("s1.started");
    await waitForFile("s2.started");
    await waitForFile("quick.txt");
    await Bun.sleep(200);
    p.kill("SIGINT");
    expect(await p.exited).toBe(1);
    const steps = state().steps;
    expect([steps.checks.status, steps.quick.status, steps.s1.status, steps.s2.status]).toEqual(["cancelled", "success", "cancelled", "cancelled"]);

    writeFileSync(join(work, "go"), "");
    expect(cli("resume", onlyRunId()).code).toBe(0);
    expect(lines("quick.txt")).toBe(1);
    expect([state().steps.s1.attempt, state().steps.s2.attempt]).toEqual([2, 2]);
  });

  test("中の段の失敗と戻る予定を一緒に保存するので、ほかの段を止めている途中で落ちても、resume は戻り先から動かす", async () => {
    const p = start(`
name: parcrash
steps:
  - id: prep
    script: echo x >> prep.txt
  - id: checks
    parallel:
      - id: bad
        script: '[ "$(wc -l < prep.txt)" -ge 2 ]'
      - id: stubborn
        script: |
          trap '' TERM
          echo $$ > stub.pid
          if [ "$(wc -l < prep.txt)" -lt 2 ]; then sleep 30; fi
    on_fail: prep
    max_retries: 1
`);
    await waitForFile("stub.pid");
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !state().next) await Bun.sleep(20);
    // SIGTERM を無視する段を止めきる前（SIGKILL は3秒後）にランナーを殺す
    p.kill("SIGKILL");
    await p.exited;
    expect(state().next).toMatchObject({ kind: "retry", from: "checks", to: "prep" });

    expect(cli("resume", onlyRunId()).code).toBe(2);
    process.kill(-Number(file("stub.pid")), "SIGKILL");
    await Bun.sleep(200);
    expect(cli("resume", onlyRunId()).code).toBe(0);
    expect(lines("prep.txt")).toBe(2);
    const resumed = events().findIndex((e) => e.event === "run_resumed");
    const afterResume = events().slice(resumed).filter((e) => e.event === "step_started").map((e) => e.step);
    expect(afterResume[0]).toBe("prep");
    expect(state().steps.checks.retries).toBe(1);
  });

  test("ランナーが kill -9 で死んだあと、中の段が1つでも動いていれば resume を断る", async () => {
    const p = start(`
name: parkilled
steps:
  - id: checks
    parallel:
      - id: done1
        script: "true"
      - id: left
        script: |
          echo $$ > left.pid
          if [ ! -f go ]; then sleep 30; fi
`);
    await waitForFile("left.pid");
    await Bun.sleep(200);
    p.kill("SIGKILL");
    await p.exited;

    const refused = cli("resume", onlyRunId());
    expect(refused.code).toBe(2);
    expect(refused.stderr).toContain("段 left のプロセスがまだ動いています");

    process.kill(-Number(file("left.pid")), "SIGKILL");
    await Bun.sleep(200);
    writeFileSync(join(work, "go"), "");
    expect(cli("resume", onlyRunId()).code).toBe(0);
  });
});

describe("gate 段", () => {
  test("端末でなければ承認待ちで止まり、approve で続きが動く", () => {
    const r = run(`
name: gate
steps:
  - id: before
    script: echo x >> before.txt
  - id: ok
    gate: "PRを開いてよいですか"
  - id: after
    script: touch after.txt
`);
    expect(r.code).toBe(3);
    expect(r.stderr).toContain("PRを開いてよいですか");
    expect(state()).toMatchObject({ status: "waiting" });
    expect(existsSync(join(work, "after.txt"))).toBe(false);

    expect(cli("resume", onlyRunId()).code).toBe(3);
    expect(cli("approve", onlyRunId()).code).toBe(0);
    expect(existsSync(join(work, "after.txt"))).toBe(true);
    expect(lines("before.txt")).toBe(1);
    expect(cli("approve", onlyRunId()).code).toBe(2);
  });

  // 疑似端末でランナーを動かし、[y/N] が出たら答える（Ctrl-C は端末に \x03 を書く。端末がSIGINTに変えて送る）
  async function runInTerminal(answer: string): Promise<{ code: number; screen: string }> {
    let screen = "";
    let answered = false;
    const p = Bun.spawn(["bun", RUNNER, "run", "flow.yaml", "--runs-dir", runsDir], {
      cwd: work,
      env: env(),
      terminal: {
        data(terminal, data) {
          screen += new TextDecoder().decode(data);
          if (!answered && screen.includes("[y/N]")) {
            answered = true;
            terminal.write(answer);
          }
        },
      },
    });
    const code = await p.exited;
    p.terminal?.close();
    return { code, screen };
  }

  test.each([
    ["y", "y\r", 0, "success", true],
    ["n", "n\r", 1, "failure", false],
    ["Ctrl-C", "\x03", 1, "cancelled", false],
  ] as const)("端末では y/N を聞く: %s", async (_, answer, code, status, ran) => {
    writeFileSync(join(work, "flow.yaml"), `name: tty\nsteps:\n  - id: ok\n    gate: 進めますか\n  - id: after\n    script: touch after.txt\n`);
    const r = await runInTerminal(answer);
    expect(r.screen).toContain("進めますか [y/N]");
    expect(r.code).toBe(code);
    expect(state().steps.ok.status).toBe(status);
    expect(state().status).toBe(code === 0 ? "success" : status);
    expect(existsSync(join(work, "after.txt"))).toBe(ran);
  });
});

describe("on_fail", () => {
  test("失敗したら戻り先からやり直し、max_retries で止まる", () => {
    const r = run(`
name: retry
steps:
  - id: prep
    script: echo x >> prep.txt
  - id: fix
    script: echo x >> fix.txt
  - id: test
    script: |
      echo x >> test.txt
      exit 1
    on_fail: fix
    max_retries: 2
`);
    expect(r.code).toBe(1);
    expect([lines("prep.txt"), lines("fix.txt"), lines("test.txt")]).toEqual([1, 3, 3]);
    expect(state().steps.test).toMatchObject({ status: "failure", attempt: 3, retries: 2 });
    expect(readdirSync(join(runsDir, onlyRunId(), "steps/test")).sort()).toEqual(["1", "2", "3"]);
  });

  test("retry_wait_seconds だけ待ってから戻り、retry_backoff で毎回伸ばす", () => {
    const r = run(`name: wait\nsteps:\n  - id: a\n    script: exit 1\n    on_fail: a\n    max_retries: 2\n    retry_wait_seconds: 0.3\n    retry_backoff: 2\n`);
    expect(r.code).toBe(1);
    // 戻ると決めた時刻（retry の出来事）から、次に段を始めた時刻までを測る。段を動かしていた時間を含めない
    const time = (name: string) => events().filter((e) => e.event === name).map((e) => Date.parse(e.time));
    const starts = time("step_started");
    const retries = time("retry");
    expect(starts).toHaveLength(3);
    expect(retries).toHaveLength(2);
    expect(starts[1]! - retries[0]!).toBeGreaterThanOrEqual(300);
    expect(starts[1]! - retries[0]!).toBeLessThan(600);
    expect(starts[2]! - retries[1]!).toBeGreaterThanOrEqual(600);
    expect(starts[2]! - retries[1]!).toBeLessThan(1200);
    expect(events().filter((e) => e.event === "retry").map((e) => e.wait_seconds)).toEqual([0.3, 0.6]);
  });

  test("待っている途中の Ctrl-C ですぐに止まり、resume は残りの時間だけ待つ", async () => {
    const p = start(`name: waitcancel\nsteps:\n  - id: a\n    script: |\n      [ -f once ] && exit 0\n      touch once\n      exit 1\n    on_fail: a\n    max_retries: 1\n    retry_wait_seconds: 3\n`);
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !(existsSync(runsDir) && readdirSync(runsDir).length === 1 && existsSync(join(runsDir, onlyRunId(), "state.json")) && state().next?.wait_until)) await Bun.sleep(50);
    const until = Date.parse(state().next.wait_until);
    const sent = Date.now();
    p.kill("SIGINT");
    expect(await p.exited).toBe(1);
    expect(Date.now() - sent).toBeLessThan(1000);
    expect(state()).toMatchObject({ status: "cancelled", next: { kind: "retry", from: "a", to: "a", wait_until: new Date(until).toISOString() } });

    expect(cli("resume", onlyRunId()).code).toBe(0);
    const starts = events().filter((e) => e.event === "step_started").map((e) => Date.parse(e.time));
    expect(starts).toHaveLength(2);
    expect(starts[1]!).toBeGreaterThanOrEqual(until);
    expect(state().next).toBeUndefined();
  });

  test("戻り先の段は {{failure:id.*}} で戻した段の出力・理由・回数を受け取り、その段が成功したあとは空になる", () => {
    const r = run(`
name: why
steps:
  - id: write
    script: printf '[%s|%s|%s]\\n' "$OUT" "$ERR" "$N" >> got.txt
    env: { OUT: "{{failure:judge.output}}", ERR: "{{failure:judge.error}}", N: "{{failure:judge.count}}" }
  - id: judge
    script: |
      echo "1つ目の問題"
      sleep 0.2
      echo "2つ目の問題" >&2
      [ "$(wc -l < got.txt)" -ge 2 ]
    on_fail: write
    max_retries: 2
  - id: final
    script: '[ "$(wc -l < got.txt)" -ge 4 ]'
    on_fail: write
    max_retries: 1
`);
    expect(r.code).toBe(0);
    expect(file("got.txt")).toBe("[||0]\n[1つ目の問題\n2つ目の問題|終了コード 1|1]\n[||0]\n");
    expect(state().steps.judge.failure).toBeUndefined();
  });

  test("戻り先へ渡す失敗の出力は最後の 20,000 文字だけで、時間切れでも残る", () => {
    const r = run(`
name: why-long
steps:
  - id: write
    script: printf '%s' "$OUT" > "got-$N.txt"
    env: { OUT: "{{failure:judge.output}}", N: "{{failure:judge.count}}" }
  - id: judge
    timeout_minutes: 0.005
    script: |
      [ -f got-1.txt ] && exit 0
      head -c 30000 /dev/zero | tr '\\0' a; echo
      echo 最後の行
      sleep 30
    on_fail: write
    max_retries: 1
`);
    expect(r.code).toBe(0);
    const got = file("got-1.txt");
    expect(got).toHaveLength(20_000);
    expect(got.endsWith("aaaa\n最後の行")).toBe(true);
  });

  test("やり直した結果が成功すれば先へ進む", () => {
    const r = run(`
name: retryok
steps:
  - id: fix
    script: echo x >> fix.txt
  - id: test
    script: '[ "$(wc -l < fix.txt)" -ge 2 ]'
    on_fail: fix
    max_retries: 3
  - id: after
    script: touch after.txt
`);
    expect(r.code).toBe(0);
    expect(state().steps.test.retries).toBe(1);
    expect(existsSync(join(work, "after.txt"))).toBe(true);
  });

  test("gate より前に戻ったら、gate はもう一度承認を待つ", () => {
    const r = run(`
name: regate
steps:
  - id: build
    script: echo x >> built.txt
  - id: ok
    gate: 出しますか
  - id: deploy
    script: |
      echo x >> deploy.txt
      [ -f fixed.flag ]
    on_fail: build
    max_retries: 1
`);
    expect(r.code).toBe(3);
    expect(cli("approve", onlyRunId()).code).toBe(3);
    expect(state().steps.ok.status).toBe("waiting");
    expect(lines("built.txt")).toBe(2);

    writeFileSync(join(work, "fixed.flag"), "");
    expect(cli("approve", onlyRunId()).code).toBe(0);
    expect(lines("deploy.txt")).toBe(2);
  });
});

describe("子プロセスの止め方", () => {
  test("段が裏で動かしたプロセスは、段が終わるときに止める", () => {
    const r = run(`name: bg\nsteps:\n  - id: a\n    script: |\n      sleep 30 &\n      echo $! > bg.txt\n  - id: b\n    script: echo next\n`);
    expect(r.code).toBe(0);
    expect(isRunning(Number(file("bg.txt")))).toBe(false);
  });

  test("timeout_minutes を超えた script 段は、プロセスグループごと止めて失敗にする", () => {
    const r = run(`name: to\nsteps:\n  - id: a\n    timeout_minutes: 0.005\n    script: |\n      sleep 30 &\n      echo $! > bg.txt\n      sleep 30\n`);
    expect(r.code).toBe(1);
    expect(state().steps.a).toMatchObject({ status: "failure", error: "0.005分で時間切れになりました" });
    expect(events().find((e) => e.event === "step_finished")).toMatchObject({ timed_out: true });
    expect(isRunning(Number(file("bg.txt")))).toBe(false);
  });

  test("timeout_minutes を超えた agent 段は、claude を止めて失敗にする", () => {
    responses([{ sleep: 30, result: "遅い" }]);
    const started = Date.now();
    const r = run(`name: toagent\nsteps:\n  - id: a\n    timeout_minutes: 0.005\n    agent:\n      prompt: p\n`);
    expect(r.code).toBe(1);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(state().steps.a.error).toBe("0.005分で時間切れになりました");
  });

  test("ログを書けずに段が失敗しても、段の子プロセスを止める", async () => {
    const p = start(`name: logfail\nsteps:\n  - id: a\n    script: |\n      echo $$ > pid.txt\n      while [ ! -f go.flag ]; do sleep 0.05; done\n      echo "この行の書き込みで例外になる"\n      sleep 30\n`);
    await waitForFile("pid.txt");
    const log = join(runsDir, onlyRunId(), "steps/a/1/output.log");
    rmSync(log);
    mkdirSync(log);
    writeFileSync(join(work, "go.flag"), "");
    expect(await p.exited).toBe(1);
    expect(state().steps.a.error).toContain("EISDIR");
    expect(isRunning(Number(file("pid.txt")))).toBe(false);
  });

  test("Ctrl-C で段を cancelled にして保存し、resume でやり直せる", async () => {
    const p = start(`name: cancel\nsteps:\n  - id: slow\n    script: |\n      touch started.txt\n      if [ ! -f fast.flag ]; then sleep 10; fi\n      touch slow.txt\n`);
    await waitForFile("started.txt");
    p.kill("SIGINT");
    expect(await p.exited).toBe(1);
    expect(state().status).toBe("cancelled");
    expect(state().steps.slow.status).toBe("cancelled");

    writeFileSync(join(work, "fast.flag"), "");
    expect(cli("resume", onlyRunId()).code).toBe(0);
    expect(existsSync(join(work, "slow.txt"))).toBe(true);
  });

  test("Ctrl-C のあと、段のプロセスが後始末する時間を待ってから SIGTERM を送る", async () => {
    const worker = `process.on("SIGINT", () => setTimeout(() => { require("fs").writeFileSync("cleaned.txt", ""); process.exit(0); }, 1000)); setInterval(() => {}, 1000);`;
    writeFileSync(join(work, "worker.js"), worker);
    const p = start(`name: grace\nsteps:\n  - id: a\n    script: |\n      bun worker.js &\n      sleep 0.5\n      touch started.txt\n      wait\n`);
    await waitForFile("started.txt");
    p.kill("SIGINT");
    expect(await p.exited).toBe(1);
    expect(existsSync(join(work, "cleaned.txt"))).toBe(true);
  });

  test("SIGINT を無視する段も、Ctrl-C のあと SIGTERM で止める", async () => {
    const p = start(`name: ignoreint\nsteps:\n  - id: a\n    script: |\n      trap '' INT\n      touch started.txt\n      sleep 30\n`);
    await waitForFile("started.txt");
    const sent = Date.now();
    p.kill("SIGINT");
    expect(await p.exited).toBe(1);
    expect(Date.now() - sent).toBeLessThan(8000);
    expect(state().steps.a.status).toBe("cancelled");
  });
});

describe("再開と同時実行", () => {
  test("同じワークフローを同時に何本 run しても、実行ごとに別のフォルダを持つ", async () => {
    writeFileSync(join(work, "flow.yaml"), `name: same\nsteps:\n  - id: a\n    script: "true"\n`);
    const procs = Array.from({ length: 12 }, () =>
      Bun.spawn(["bun", RUNNER, "run", "flow.yaml", "--runs-dir", runsDir], { cwd: work, env: env(), stdin: "ignore", stdout: "ignore", stderr: "ignore" }),
    );
    expect(await Promise.all(procs.map((p) => p.exited))).toEqual(Array(12).fill(0));
    const ids = readdirSync(runsDir);
    expect(ids).toHaveLength(12);
    for (const id of ids) expect(events(id).map((e) => e.event)).toEqual(["run_started", "step_started", "step_finished", "run_finished"]);
  });

  test("止まった段から再開し、完了した段を再実行せず、戻った回数を引き継ぐ", () => {
    const r = run(`
name: resume
steps:
  - id: first
    script: echo x >> first.txt
  - id: flaky
    script: |
      echo x >> flaky.txt
      [ -f ok.flag ]
    on_fail: flaky
    max_retries: 1
  - id: last
    script: touch last.txt
`);
    expect(r.code).toBe(1);
    expect(state().steps.flaky).toMatchObject({ status: "failure", attempt: 2, retries: 1 });

    expect(cli("resume", onlyRunId()).code).toBe(1);
    expect(state().steps.flaky).toMatchObject({ attempt: 3, retries: 1 });

    writeFileSync(join(work, "ok.flag"), "");
    expect(cli("resume", onlyRunId()).code).toBe(0);
    expect([lines("first.txt"), lines("flaky.txt")]).toEqual([1, 4]);
    expect(existsSync(join(work, "last.txt"))).toBe(true);
    expect(cli("resume", onlyRunId()).code).toBe(0);
  });

  test("元のYAMLが変わっていたら、写しで続けることを知らせる", () => {
    expect(run(`name: changed\nsteps:\n  - id: a\n    script: "false"\n`).code).toBe(1);
    writeFileSync(join(work, "flow.yaml"), `name: changed\nsteps:\n  - id: a\n    script: "true"\n`);
    const again = cli("resume", onlyRunId());
    expect(again.code).toBe(1);
    expect(again.stderr).toContain("実行を始めたあとに変わっています");
    expect(events().map((e) => e.event)).toContain("workflow_changed");
  });

  test("同時に何本 resume しても、段を進めるのは1本だけ", async () => {
    expect(run(`name: race\nsteps:\n  - id: a\n    script: |\n      echo x >> ran.txt\n      sleep 0.3\n      [ -f ok.flag ]\n`).code).toBe(1);
    writeFileSync(join(work, "ok.flag"), "");
    const procs = Array.from({ length: 8 }, () =>
      Bun.spawn(["bun", RUNNER, "resume", onlyRunId(), "--runs-dir", runsDir], { cwd: work, env: env(), stdin: "ignore", stdout: "ignore", stderr: "ignore" }),
    );
    const codes = await Promise.all(procs.map((p) => p.exited));
    expect(codes.every((c) => c === 0 || c === 2)).toBe(true);
    expect(lines("ran.txt")).toBe(2);
    expect(state().status).toBe("success");
  });

  test("ランナーが kill -9 で死んだあと、残った段のプロセスと二重に動かさない", async () => {
    const p = start(`name: killed\nsteps:\n  - id: a\n    script: |\n      echo x >> ran.txt\n      if [ ! -f fast.flag ]; then sleep 30; fi\n`);
    await waitForFile("ran.txt");
    p.kill("SIGKILL");
    await p.exited;
    const pgid = state().steps.a.pgid as number;
    expect(cli("status").stdout).toContain("止まっています");

    const refused = cli("resume", onlyRunId());
    expect(refused.code).toBe(2);
    expect(refused.stderr).toContain("まだ動いています");
    expect(lines("ran.txt")).toBe(1);

    process.kill(-pgid, "SIGKILL");
    await Bun.sleep(200);
    writeFileSync(join(work, "fast.flag"), "");
    expect(cli("resume", onlyRunId()).code).toBe(0);
  });
  test("段の子を起動して pgid を保存する前にランナーが死んでも、残った子と二重に動かさない", async () => {
    const p = start(`name: early\nsteps:\n  - id: a\n    script: |\n      echo x >> ran.txt\n      if [ ! -f fast.flag ]; then sleep 30; fi\n`);
    await waitForFile("ran.txt");
    p.kill("SIGKILL");
    await p.exited;
    // pgid を保存する前に死んだときと同じ状態にする（段は running、pgid は無く、子は生きている）
    const pgid = state().steps.a.pgid as number;
    const path = join(runsDir, onlyRunId(), "state.json");
    const saved = JSON.parse(readFileSync(path, "utf8"));
    delete saved.steps.a.pgid;
    writeFileSync(path, JSON.stringify(saved));

    const refused = cli("resume", onlyRunId());
    expect(refused.code).toBe(2);
    expect(refused.stderr).toContain("まだ動いています");
    expect(lines("ran.txt")).toBe(1);

    process.kill(-pgid, "SIGKILL");
    await Bun.sleep(200);
    writeFileSync(join(work, "fast.flag"), "");
    expect(cli("resume", onlyRunId()).code).toBe(0);
    expect(lines("ran.txt")).toBe(2);
  });
});

describe("記録と表示", () => {
  test("status が実行の一覧と止まった段を出し、logs が出来事と段のログを出す", () => {
    run(`name: st\nsteps:\n  - id: a\n    script: echo hi\n  - id: b\n    script: exit 4\n`);
    const id = onlyRunId();
    const s = cli("status");
    expect(s.stdout).toContain(`${id}\tfailure\tb\t`);
    expect(s.stdout).toContain("終了コード 4");
    expect(cli("logs", id).stdout).toContain("step_finished step=b attempt=1 status=failure");
    const one = cli("logs", id, "a").stdout;
    expect(one).toContain("== a attempt 1 ==");
    expect(one).toContain("hi");
  });

  test("伏せる値は、記録のフォルダ・端末・status・logs のどこにも出さず、state.json にだけ残す", () => {
    responses([{ result: "ok", structured: { keysecret77: 735918246 } }]);
    const r = run(`
name: masks
steps:
  - id: s
    script: |
      echo '::add-mask::quo"te\\x'
      echo 'quo"te\\x'
      echo "body<<EOF" >> "$STATEWORKFLOW_OUTPUT"
      echo line-one-secret >> "$STATEWORKFLOW_OUTPUT"
      echo line-two-secret >> "$STATEWORKFLOW_OUTPUT"
      echo "EOF" >> "$STATEWORKFLOW_OUTPUT"
      echo "$PASSWORD" >> "$STATEWORKFLOW_STEP_SUMMARY"
    env: { API_KEY: keysecret77, PASSWORD: "735918246" }
  - id: t
    script: printf '%s\\n' "$API_TOKEN"
    env:
      API_TOKEN: "{{s.outputs.body}}"
  - id: ai
    agent: { prompt: p, schema: { type: object } }
  - id: u
    when: "{{s.stdout}}"
    script: "true"
`);
    expect(r.code).toBe(1);
    const id = onlyRunId();
    const dir = join(runsDir, id);
    // state.json は後の段で使うために元の値を持つ。workflow.yaml と command.sh は書いた人の YAML の写しなので除く
    const recorded = readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((d) => d.isFile() && !["state.json", "workflow.yaml", "command.sh", "lock"].includes(d.name))
      .map((d) => readFileSync(join(d.parentPath, d.name), "utf8"));
    expect(recorded.length).toBeGreaterThanOrEqual(8);
    const shown = [...recorded, r.stderr, cli("status").stdout, cli("logs", id).stdout, cli("logs", id, "t").stdout, cli("logs", id, "ai").stdout];
    for (const text of shown) {
      for (const secret of ["quo", "line-one-secret", "line-two-secret", "keysecret77", "735918246"]) expect(text).not.toContain(secret);
    }
    expect(events().length).toBeGreaterThan(3);
    expect(state().steps.s.stdout).toBe('quo"te\\x');
  });

  test("段の途中で伏せた値も、その段が動いているうちから logs で伏せる", async () => {
    const p = start(`name: live\nsteps:\n  - id: a\n    script: |\n      echo livesecret55\n      echo "::add-mask::livesecret55"\n      touch masked.txt\n      while [ ! -f go.flag ]; do sleep 0.05; done\n`);
    await waitForFile("masked.txt");
    await Bun.sleep(200);
    const shown = cli("logs", onlyRunId(), "a").stdout;
    writeFileSync(join(work, "go.flag"), "");
    expect(await p.exited).toBe(0);
    expect(shown).toContain("***");
    expect(shown).not.toContain("livesecret55");
  });
});
