#!/usr/bin/env bun
// テスト用の偽の claude。FAKE_CLAUDE_DIR/responses.json の配列から、呼ばれた順に1つずつ返事を選ぶ。
// 返事より多く呼ばれたら、テストが想定していない呼び出しなので、終了コード99で失敗する。
// 受け取った引数と標準入力は FAKE_CLAUDE_DIR/calls.jsonl に残す。
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

type Reply = {
  result?: string;
  structured?: unknown;
  is_error?: boolean;
  exit?: number;
  tool?: string;
  // result の行を出さない（claude が途中で落ちたとき）
  no_result?: boolean;
  // 出力の前に待つ秒数（固まったとき）
  sleep?: number;
};

const dir = process.env.FAKE_CLAUDE_DIR!;
const counterPath = join(dir, "counter");
const n = existsSync(counterPath) ? Number(readFileSync(counterPath, "utf8")) : 0;
writeFileSync(counterPath, String(n + 1));
const stdin = await new Response(Bun.stdin.stream()).text();
appendFileSync(join(dir, "calls.jsonl"), `${JSON.stringify({ args: Bun.argv.slice(2), stdin })}\n`);
const responses = JSON.parse(readFileSync(join(dir, "responses.json"), "utf8")) as Reply[];
const r = responses[n];
if (!r) {
  process.stderr.write(`偽の claude: 想定より多く呼ばれました（${n + 1}回目、返事は${responses.length}個）\n`);
  process.exit(99);
}

const out = (event: unknown) => process.stdout.write(`${JSON.stringify(event)}\n`);
out({ type: "system", subtype: "init" });
if (r.sleep) await Bun.sleep(r.sleep * 1000);
if (r.tool) {
  out({ type: "assistant", message: { content: [{ type: "tool_use", name: r.tool, input: { command: "ls" } }] } });
  out({ type: "user", message: { content: [{ type: "tool_result", content: "ok" }] } });
}
out({ type: "assistant", message: { content: [{ type: "text", text: r.result ?? "" }] } });
if (!r.no_result) {
  out({
    type: "result",
    subtype: r.is_error ? "error_during_execution" : "success",
    is_error: r.is_error ?? false,
    result: r.result ?? "",
    ...(r.structured !== undefined ? { structured_output: r.structured } : {}),
    total_cost_usd: 0.01,
  });
}
process.exit(r.exit ?? 0);
