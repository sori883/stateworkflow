import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const RUNNER = resolve(import.meta.dir, "../skills/stateworkflow/scripts/run.ts");
const FAKE = resolve(import.meta.dir, "fake-claude.ts");
const PTY = resolve(import.meta.dir, "pty-run.py");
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

describe("script段と記録", () => {
  test("最後まで進み、前の段の結果を env で渡し、記録を残す", () => {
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
    const id = onlyRunId();
    expect(id).toMatch(/^\d{8}-\d{6}-basic$/);
    expect(state().status).toBe("success");
    for (const f of ["workflow.yaml", "state.json", "events.jsonl", "summary.md", "steps/hello/1/output.log", "steps/hello/1/command.sh"]) {
      expect(existsSync(join(runsDir, id, f))).toBe(true);
    }
    expect(readFileSync(join(runsDir, id, "steps/hello/1/output.log"), "utf8")).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z hello world$/m);
    expect(readFileSync(join(runsDir, id, "summary.md"), "utf8")).toContain("## 要約です");
    expect(events().map((e) => e.event)).toEqual(["run_started", "step_started", "step_finished", "step_started", "step_finished", "run_finished"]);
  });

  test("bash -eo pipefail で動き、パイプの途中の失敗で段が失敗する", () => {
    const r = run(`
name: pipefail
steps:
  - id: bad
    script: |
      false | true
      touch reached.txt
`);
    expect(r.code).toBe(1);
    expect(existsSync(join(work, "reached.txt"))).toBe(false);
    expect(state().steps.bad.status).toBe("failure");
    expect(state().status).toBe("failure");
  });

  test("::add-mask:: と名前に TOKEN を含む env の値をログで伏せる", () => {
    const r = run(`
name: mask
steps:
  - id: secret
    script: |
      echo "::add-mask::hunter2"
      echo "pass is hunter2"
  - id: tok
    script: echo "token=$GH_TOKEN"
    env:
      GH_TOKEN: "abc123"
`);
    expect(r.code).toBe(0);
    const id = onlyRunId();
    const log1 = readFileSync(join(runsDir, id, "steps/secret/1/output.log"), "utf8");
    const log2 = readFileSync(join(runsDir, id, "steps/tok/1/output.log"), "utf8");
    expect(log1).not.toContain("hunter2");
    expect(log1).toContain("pass is ***");
    expect(log2).toContain("token=***");
    expect(state().steps.secret.stdout).toBe("pass is hunter2");
  });

  test.each([
    ["id の重複", `steps:\n  - id: a\n    script: "true"\n  - id: a\n    script: "true"`, "id が重複"],
    ["後の段への参照", `steps:\n  - id: a\n    script: "true"\n    env: { X: "{{b.stdout}}" }\n  - id: b\n    script: "true"`, "前の段"],
    ["script の中の {{}}", `steps:\n  - id: a\n    script: echo "{{x.stdout}}"`, "{{...}} を書けません"],
    ["on_fail に max_retries が無い", `steps:\n  - id: a\n    script: "true"\n    on_fail: a`, "max_retries"],
    ["知らない項目", `steps:\n  - id: a\n    script: "true"\n    retry: 3`, "知らない項目です: retry"],
    ["段の種類が2つ", `steps:\n  - id: a\n    script: "true"\n    gate: ok`, "どれか1つだけ"],
    ["gate 段の参照", `steps:\n  - id: g\n    gate: ok\n  - id: b\n    script: "true"\n    env: { X: "{{g.stdout}}" }`, "gate 段の結果"],
    ["schema の確かめられない書き方", `steps:\n  - id: a\n    agent:\n      prompt: p\n      schema: { type: object, properties: { n: { type: integer, minimum: 1 } } }`, ".properties.n.minimum はランナーが確かめられない書き方です"],
    ["env の BASH_ENV", `steps:\n  - id: a\n    script: "true"\n    env: { BASH_ENV: x }`, "env に BASH_ENV は書けません"],
    ["env の PATH", `steps:\n  - id: a\n    script: "true"\n    env: { PATH: /tmp }`, "env に PATH は書けません"],
    ["env の関数の書き出し", `steps:\n  - id: a\n    script: "true"\n    env: { "BASH_FUNC_echo%%": "() { :; }" }`, "env の名前は英字"],
    ["schema の enum にオブジェクト", `steps:\n  - id: a\n    agent:\n      prompt: p\n      schema: { enum: [{ a: 1 }] }`, ".enum は文字列・数・真偽値・null の配列"],
    ["schema の知らない type", `steps:\n  - id: a\n    agent:\n      prompt: p\n      schema: { type: obj }`, ".type は object"],
  ])("検証で止める: %s", (_, body, message) => {
    const r = run(`name: invalid\n${body}\n`);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain(message);
    expect(existsSync(runsDir)).toBe(false);
  });
});

describe("agent段、when、on_fail", () => {
  test("agent の返事と構造化出力を後の段で使い、フラグを渡す", () => {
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
    expect(c1.args).toEqual(expect.arrayContaining(["-p", "--output-format", "stream-json", "--strict-mcp-config", "--tools", "Read,Bash", "--allowedTools", "Read,Bash(bun test:*)", "--model", "haiku", "--max-budget-usd", "0.5", "--permission-mode", "acceptEdits"]));
    expect(c2.stdin).toBe("判定して: 要約の文章");
    expect(c2.args).toContain("--json-schema");
    expect(c2.args).toEqual(expect.arrayContaining(["--permission-mode", "dontAsk"]));
    expect(c2.args).not.toContain("--tools");
    const id = onlyRunId();
    expect(readFileSync(join(runsDir, id, "steps/summarize/1/output.log"), "utf8")).toContain("tool_use: Bash");
    expect(existsSync(join(runsDir, id, "steps/summarize/1/stream.jsonl"))).toBe(true);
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

  test("schema に合わない出力で失敗する", () => {
    responses([{ structured: { major: "yes" } }]);
    const r = run(`
name: schema
steps:
  - id: judge
    agent:
      prompt: 判定して
      schema: { type: object, properties: { major: { type: boolean } }, required: [major] }
`);
    expect(r.code).toBe(1);
    expect(state().steps.judge.error).toContain("schema に合いません");
  });

  test("claude がエラーを返したら、終了コードより先にその理由を出して失敗する", () => {
    responses([{ is_error: true, exit: 1 }]);
    const r = run(`name: err\nsteps:\n  - id: a\n    agent: { prompt: x }\n`);
    expect(r.code).toBe(1);
    expect(state().steps.a.error).toBe("claude がエラーを返しました: error_during_execution");
  });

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

  test("when が true・false 以外なら失敗する", () => {
    const r = run(`
name: whenbad
steps:
  - id: a
    script: echo yes
  - id: b
    when: "{{a.stdout}}"
    script: "true"
`);
    expect(r.code).toBe(1);
    expect(state().steps.b.error).toContain("true か false");
  });

  test("失敗したら on_fail へ戻り、max_retries で止まる", () => {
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
    expect(file("prep.txt").trim().split("\n")).toHaveLength(1);
    expect(file("fix.txt").trim().split("\n")).toHaveLength(3);
    expect(file("test.txt").trim().split("\n")).toHaveLength(3);
    expect(state().steps.test).toMatchObject({ status: "failure", attempt: 3, retries: 2 });
    expect(events().filter((e) => e.event === "retry")).toHaveLength(2);
    expect(readdirSync(join(runsDir, onlyRunId(), "steps/test")).sort()).toEqual(["1", "2", "3"]);
  });

  test("戻ってやり直した結果が成功すれば先へ進む", () => {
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
});

describe("gate、resume、status、logs、中断", () => {
  test("端末でなければ gate で承認待ちになり、approve で続きが動く", () => {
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
    expect(state().steps.ok.status).toBe("waiting");
    expect(existsSync(join(work, "after.txt"))).toBe(false);

    const again = cli("resume", onlyRunId());
    expect(again.code).toBe(3);

    const a = cli("approve", onlyRunId());
    expect(a.code).toBe(0);
    expect(existsSync(join(work, "after.txt"))).toBe(true);
    expect(file("before.txt").trim().split("\n")).toHaveLength(1);
    expect(events().map((e) => e.event)).toContain("approved");
    expect(cli("approve", onlyRunId()).code).toBe(2);
  });

  test.each([
    ["y", 0, "success", true],
    ["n", 1, "failure", false],
    ["ctrl-c", 1, "cancelled", false],
  ] as const)("端末では gate が y/N を聞く: %s", (answer, code, status, ran) => {
    writeFileSync(join(work, "flow.yaml"), `name: tty\nsteps:\n  - id: ok\n    gate: 進めますか\n  - id: after\n    script: touch after.txt\n`);
    const p = Bun.spawnSync(["python3", PTY, answer, "bun", RUNNER, "run", "flow.yaml", "--runs-dir", runsDir], { cwd: work, env: env() });
    expect(p.stdout.toString()).toContain("進めますか [y/N]");
    expect(p.exitCode).toBe(code);
    expect(state().steps.ok.status).toBe(status);
    expect(state().status).toBe(answer === "y" ? "success" : status);
    expect(existsSync(join(work, "after.txt"))).toBe(ran);
  });

  test("止まった段から resume し、完了した段を再実行せず、戻った回数を引き継ぐ", () => {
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

    const stillFailing = cli("resume", onlyRunId());
    expect(stillFailing.code).toBe(1);
    expect(state().steps.flaky).toMatchObject({ attempt: 3, retries: 1 });

    writeFileSync(join(work, "ok.flag"), "");
    const ok = cli("resume", onlyRunId());
    expect(ok.code).toBe(0);
    expect(file("first.txt").trim().split("\n")).toHaveLength(1);
    expect(file("flaky.txt").trim().split("\n")).toHaveLength(4);
    expect(existsSync(join(work, "last.txt"))).toBe(true);
    expect(cli("resume", onlyRunId()).code).toBe(0);
  });

  test("status が実行の一覧と止まった段を出し、logs が出来事と段のログを出す", () => {
    run(`name: st\nsteps:\n  - id: a\n    script: echo hi\n  - id: b\n    script: exit 4\n`);
    const id = onlyRunId();
    const s = cli("status");
    expect(s.code).toBe(0);
    expect(s.stdout).toContain(`${id}\tfailure\tb\t`);
    expect(s.stdout).toContain("終了コード 4");

    const all = cli("logs", id);
    expect(all.stdout).toContain("step_finished step=b attempt=1 status=failure");
    const one = cli("logs", id, "a");
    expect(one.stdout).toContain("== a attempt 1 ==");
    expect(one.stdout).toContain("hi");
  });

  test("Ctrl-C で動いている段を cancelled にし、resume でやり直せる", async () => {
    writeFileSync(join(work, "flow.yaml"), `
name: cancel
steps:
  - id: slow
    script: |
      if [ ! -f fast.flag ]; then sleep 10; fi
      touch slow.txt
`);
    const p = Bun.spawn(["bun", RUNNER, "run", "flow.yaml", "--runs-dir", runsDir], { cwd: work, env: env(), stdin: "ignore", stderr: "pipe" });
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !(existsSync(runsDir) && readdirSync(runsDir).length && state().steps.slow.status === "running")) {
      await Bun.sleep(50);
    }
    await Bun.sleep(200);
    p.kill("SIGINT");
    expect(await p.exited).toBe(1);
    expect(state().status).toBe("cancelled");
    expect(state().steps.slow.status).toBe("cancelled");

    writeFileSync(join(work, "fast.flag"), "");
    expect(cli("resume", onlyRunId()).code).toBe(0);
    expect(existsSync(join(work, "slow.txt"))).toBe(true);
  });
});

describe("レビューで見つかった問題の再発防止", () => {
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

  test("JSONの逃がしを含む値・複数行の値も、記録と status と logs で伏せる", () => {
    const r = run(`
name: masks
steps:
  - id: s
    script: |
      echo '::add-mask::quo"te\\x'
      echo line-one-secret > multi.txt
      echo line-two-secret >> multi.txt
      echo "body<<EOF" >> "$STATEWORKFLOW_OUTPUT"
      cat multi.txt >> "$STATEWORKFLOW_OUTPUT"
      echo "EOF" >> "$STATEWORKFLOW_OUTPUT"
      echo 'quo"te\\x'
  - id: t
    script: cat multi.txt
    env:
      API_TOKEN: "{{s.outputs.body}}"
  - id: u
    when: "{{s.stdout}}"
    script: "true"
`);
    expect(r.code).toBe(1);
    const id = onlyRunId();
    const dir = join(runsDir, id);
    const written = [
      readFileSync(join(dir, "events.jsonl"), "utf8"),
      readFileSync(join(dir, "steps/s/1/output.log"), "utf8"),
      readFileSync(join(dir, "steps/t/1/output.log"), "utf8"),
      r.stderr,
      cli("status").stdout,
      cli("logs", id).stdout,
      cli("logs", id, "t").stdout,
    ];
    for (const text of written) {
      expect(text).not.toContain("quo");
      expect(text).not.toContain("line-one-secret");
      expect(text).not.toContain("line-two-secret");
    }
    // 伏せても events.jsonl は1行ずつJSONとして読める
    expect(events().length).toBeGreaterThan(3);
    expect(state().steps.s.stdout).toBe('quo"te\\x');
  });

  test("段が裏で動かしたプロセスは、段が終わるときに止める", () => {
    const started = Date.now();
    const r = run(`name: bg\nsteps:\n  - id: a\n    script: |\n      sleep 30 &\n      echo started\n  - id: b\n    script: echo next\n`);
    expect(r.code).toBe(0);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  test("裏で動く子がいても Ctrl-C で止まり、cancelled を保存する", async () => {
    writeFileSync(join(work, "flow.yaml"), `name: bgcancel\nsteps:\n  - id: a\n    script: |\n      sleep 30 &\n      wait\n`);
    const p = Bun.spawn(["bun", RUNNER, "run", "flow.yaml", "--runs-dir", runsDir], { cwd: work, env: env(), stdin: "ignore", stderr: "pipe" });
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !(existsSync(runsDir) && readdirSync(runsDir).length && state().steps.a.status === "running")) {
      await Bun.sleep(50);
    }
    await Bun.sleep(200);
    const sent = Date.now();
    p.kill("SIGINT");
    expect(await p.exited).toBe(1);
    expect(Date.now() - sent).toBeLessThan(8000);
    expect(state().steps.a.status).toBe("cancelled");
    expect(state().status).toBe("cancelled");
  });

  test("SIGINT を無視する段も、Ctrl-C のあと SIGTERM で止める", async () => {
    writeFileSync(join(work, "flow.yaml"), `name: ignoreint\nsteps:\n  - id: a\n    script: |\n      trap '' INT\n      touch started.txt\n      sleep 30\n`);
    const p = Bun.spawn(["bun", RUNNER, "run", "flow.yaml", "--runs-dir", runsDir], { cwd: work, env: env(), stdin: "ignore", stderr: "pipe" });
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !existsSync(join(work, "started.txt"))) await Bun.sleep(50);
    const sent = Date.now();
    p.kill("SIGINT");
    expect(await p.exited).toBe(1);
    expect(Date.now() - sent).toBeLessThan(8000);
    expect(state().steps.a.status).toBe("cancelled");
  });

  test("進めている途中の実行は、別のプロセスから resume できない。持ち主のいないロックは取り直す", async () => {
    writeFileSync(join(work, "flow.yaml"), `name: lock\nsteps:\n  - id: a\n    script: |\n      echo x >> ran.txt\n      while [ ! -f go.flag ]; do sleep 0.1; done\n`);
    const p = Bun.spawn(["bun", RUNNER, "run", "flow.yaml", "--runs-dir", runsDir], { cwd: work, env: env(), stdin: "ignore", stderr: "pipe" });
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !existsSync(join(work, "ran.txt"))) await Bun.sleep(50);
    const second = cli("resume", onlyRunId());
    expect(second.code).toBe(2);
    expect(second.stderr).toContain("別のプロセス");
    writeFileSync(join(work, "go.flag"), "");
    expect(await p.exited).toBe(0);
    expect(file("ran.txt").trim().split("\n")).toHaveLength(1);

    // 前の持ち主のpidが残っていても、ロックはOSが外しているので進められる
    writeFileSync(join(runsDir, onlyRunId(), "lock"), "999999");
    expect(cli("resume", onlyRunId()).code).toBe(0);
  });

  test("同時に何本 resume しても、段を進めるのは1本だけ", async () => {
    const r = run(`name: race\nsteps:\n  - id: a\n    script: |\n      echo x >> ran.txt\n      sleep 0.3\n      [ -f ok.flag ]\n`);
    expect(r.code).toBe(1);
    writeFileSync(join(work, "ok.flag"), "");
    const id = onlyRunId();
    const procs = Array.from({ length: 8 }, () =>
      Bun.spawn(["bun", RUNNER, "resume", id, "--runs-dir", runsDir], { cwd: work, env: env(), stdin: "ignore", stdout: "ignore", stderr: "ignore" }),
    );
    const codes = await Promise.all(procs.map((p) => p.exited));
    expect(codes.every((c) => c === 0 || c === 2)).toBe(true);
    expect(file("ran.txt").trim().split("\n")).toHaveLength(2);
    expect(state().status).toBe("success");
  });

  test("ランナーが kill -9 で死んでも、残った段のプロセスと二重に動かさない", async () => {
    writeFileSync(join(work, "flow.yaml"), `name: killed\nsteps:\n  - id: a\n    script: |\n      echo x >> ran.txt\n      if [ ! -f fast.flag ]; then sleep 30; fi\n`);
    const p = Bun.spawn(["bun", RUNNER, "run", "flow.yaml", "--runs-dir", runsDir], { cwd: work, env: env(), stdin: "ignore", stderr: "ignore" });
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !existsSync(join(work, "ran.txt"))) await Bun.sleep(50);
    p.kill("SIGKILL");
    await p.exited;
    const pgid = state().steps.a.pgid as number;
    expect(pgid).toBeGreaterThan(0);
    expect(cli("status").stdout).toContain("止まっています");

    const refused = cli("resume", onlyRunId());
    expect(refused.code).toBe(2);
    expect(refused.stderr).toContain("まだ動いています");
    expect(file("ran.txt").trim().split("\n")).toHaveLength(1);

    process.kill(-pgid, "SIGKILL");
    await Bun.sleep(200);
    writeFileSync(join(work, "fast.flag"), "");
    expect(cli("resume", onlyRunId()).code).toBe(0);
    expect(state().steps.a.pgid).toBeUndefined();
  });

  test("ログの書き込みが例外で止まっても、段の子プロセスを止めてから失敗にする", () => {
    const started = Date.now();
    const r = run(`
name: logfail
steps:
  - id: a
    script: |
      echo $$ > pid.txt
      d=$(dirname "$STATEWORKFLOW_OUTPUT")
      rm "$d/output.log"
      mkdir "$d/output.log"
      echo "この行の書き込みで例外になる"
      sleep 30
`);
    expect(r.code).toBe(1);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(state().steps.a.error).toContain("EISDIR");
    const pid = Number(file("pid.txt"));
    expect(() => process.kill(pid, 0)).toThrow();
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
    expect(state().steps.__proto__.status).toBe("success");
    const a = cli("approve", onlyRunId());
    expect(a.code).toBe(1);
    expect(state().steps.c.error).toContain("の値がありません");
  });

  test("元のYAMLを変えてから resume すると、写しで続けることを知らせる", () => {
    const r = run(`name: changed\nsteps:\n  - id: a\n    script: "false"\n`);
    expect(r.code).toBe(1);
    writeFileSync(join(work, "flow.yaml"), `name: changed\nsteps:\n  - id: a\n    script: "true"\n`);
    const again = cli("resume", onlyRunId());
    expect(again.code).toBe(1);
    expect(again.stderr).toContain("実行を始めたあとに変わっています");
    expect(events().map((e) => e.event)).toContain("workflow_changed");
  });
});
