import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { work, runsDir, cli, run, start, waitForFile, onlyRunId, state, events, responses, file, isRunning, useWorkdir } from "../support/harness.ts";

useWorkdir();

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
