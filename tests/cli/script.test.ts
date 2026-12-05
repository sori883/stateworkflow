import { describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RUNNER, work, runsDir, env, run, onlyRunId, state, events, record, file, useWorkdir } from "../support/harness.ts";

useWorkdir();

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
