---
id: runner-agent
title: agent段、when、on_fail
status: done
parent: runner
depends_on: [runner-core]
created: 2026-12-04T11:20:29Z
updated: 2026-12-04T11:25:47Z
---

# agent段、when、on_fail

## 目的
AIの段を足し、AIの結果とスクリプトの結果で進み方を変えられるようにする。

## 終了条件
- agent段が偽のclaudeで動き、`{{id.output}}`と`{{id.<field>}}`が後の段で読める（テストあり）。
- schemaに合わない出力で失敗する（テストあり）。
- `when`が偽の段を飛ばし、`true`・`false`以外なら失敗する（テストあり）。
- 失敗した段が`on_fail`へ戻り、`max_retries`で止まる（テストあり）。

## 成果物
- skills/stateworkflow/scripts/run.ts
- tests/

## checkpoint

## 結果
agent段（標準入力で指示を渡し、stream-jsonの最後のresultを読む）、when、on_failを実装した。テストは偽のclaude（tests/fake-claude.ts）で、構造化出力の受け渡し、schema不一致、claudeのエラー、whenの真偽と誤り、on_failの上限と成功を確かめた。本物のclaude -p（haiku）でも、Readを使った段の構造化出力が次の段のwhenとenvに渡ることを確かめた。
