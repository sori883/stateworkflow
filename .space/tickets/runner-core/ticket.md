---
id: runner-core
title: YAMLの読み込みと検証、script段、状態と記録
status: done
parent: runner
depends_on: []
created: 2026-12-04T11:20:29Z
updated: 2026-12-04T11:25:47Z
---

# YAMLの読み込みと検証、script段、状態と記録

## 目的
ランナーの土台を作る。YAMLを読んで検証し、script段を順に実行し、状態と記録を残す。

## 終了条件
- `run.ts run <yaml>`でscript段だけのYAMLが最後まで進み、終了コード0で終わる。
- 仕様の「実行前の検証」の誤りを、1段も動かさずに終了コード2で止める（テストあり）。
- `bash -eo pipefail`で動き、途中のコマンドの失敗で段が失敗する（テストあり）。
- `env`の`{{...}}`、`$STATEWORKFLOW_OUTPUT`、`$STATEWORKFLOW_STEP_SUMMARY`、`::add-mask::`が仕様どおりに働く（テストあり）。
- `.stateworkflow/runs/<run-id>/`に仕様の記録が残る（テストあり）。

## 成果物
- skills/stateworkflow/scripts/run.ts
- tests/

## checkpoint

## 結果
skills/stateworkflow/scripts/run.ts に読み込み・検証・script段・記録を実装した。tests/run.test.ts の「script段と記録」（正常に最後まで進む、pipefail、マスク、検証の誤り7種）が通る。
