import { describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { work, runsDir, cli, run, start, waitForFile, onlyRunId, state, events, responses, calls, file, lines, useWorkdir } from "../support/harness.ts";

useWorkdir();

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
