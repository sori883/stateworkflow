import { describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RUNNER, work, runsDir, env, cli, run, onlyRunId, state, lines, useWorkdir } from "../support/harness.ts";

useWorkdir();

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
