// tests/cli のテストが使う道具。テストごとに空の作業フォルダを作り、偽の claude を使ってランナーを本物のプロセスで動かす。
// tests/cli は、ランナーの約束（docs/spec.md）を1つずつ確かめる。テストは約束ごとに1つで、ファイルと describe は仕様の節に合わせる。
import { afterEach, beforeEach, expect } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const RUNNER = resolve(import.meta.dir, "../../skills/stateworkflow/scripts/run.ts");
const FAKE = resolve(import.meta.dir, "fake-claude.ts");
chmodSync(FAKE, 0o755);

export let work: string;
export let runsDir: string;

// テストのファイルの頭で呼ぶ
export function useWorkdir() {
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), "stateworkflow-"));
    runsDir = join(work, "runs");
    writeFileSync(join(work, "responses.json"), "[]");
  });
  afterEach(() => rmSync(work, { recursive: true, force: true }));
}

export function env() {
  return { ...process.env, STATEWORKFLOW_CLAUDE: FAKE, FAKE_CLAUDE_DIR: work };
}

export function cli(...args: string[]) {
  const p = Bun.spawnSync(["bun", RUNNER, ...args, "--runs-dir", runsDir], { cwd: work, env: env(), stdin: "ignore" });
  return { code: p.exitCode, stdout: p.stdout.toString(), stderr: p.stderr.toString() };
}

export function run(yaml: string) {
  writeFileSync(join(work, "flow.yaml"), yaml);
  return cli("run", "flow.yaml");
}

// 終わるのを待たずに run を始める（中断や同時実行を確かめるため）
export function start(yaml: string) {
  writeFileSync(join(work, "flow.yaml"), yaml);
  return Bun.spawn(["bun", RUNNER, "run", "flow.yaml", "--runs-dir", runsDir], { cwd: work, env: env(), stdin: "ignore", stdout: "ignore", stderr: "ignore" });
}

export async function waitForFile(name: string) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !existsSync(join(work, name))) await Bun.sleep(50);
  expect(existsSync(join(work, name))).toBe(true);
}

export function onlyRunId(): string {
  const ids = readdirSync(runsDir);
  expect(ids).toHaveLength(1);
  return ids[0]!;
}

export function state(runId = onlyRunId()) {
  return JSON.parse(readFileSync(join(runsDir, runId, "state.json"), "utf8"));
}

export function events(runId = onlyRunId()) {
  return readFileSync(join(runsDir, runId, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
}

export function record(path: string) {
  return readFileSync(join(runsDir, onlyRunId(), path), "utf8");
}

export function responses(list: unknown[]) {
  writeFileSync(join(work, "responses.json"), JSON.stringify(list));
}

export function calls() {
  const path = join(work, "calls.jsonl");
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
}

export function file(path: string) {
  return readFileSync(join(work, path), "utf8");
}

export function lines(path: string) {
  return file(path).trim().split("\n").length;
}

export function isRunning(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
