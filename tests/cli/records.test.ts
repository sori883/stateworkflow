import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { work, runsDir, cli, run, start, waitForFile, onlyRunId, state, events, responses, useWorkdir } from "../support/harness.ts";

useWorkdir();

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
