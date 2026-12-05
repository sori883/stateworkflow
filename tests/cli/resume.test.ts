import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RUNNER, work, runsDir, env, cli, run, start, waitForFile, onlyRunId, state, events, lines, useWorkdir } from "../support/harness.ts";

useWorkdir();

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
