import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { work, runsDir, cli, run, start, onlyRunId, state, events, file, lines, useWorkdir } from "../support/harness.ts";

useWorkdir();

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
