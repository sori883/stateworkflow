---
id: runner-control
title: gate、resume、approve、status、logs、中断
status: done
parent: runner
depends_on: [runner-agent]
created: 2026-12-04T11:20:29Z
updated: 2026-12-04T11:25:47Z
---

# gate、resume、approve、status、logs、中断

## 目的
止まった実行を人や無人の仕組みから扱えるようにする。

## 終了条件
- 端末でないとき`gate`が`waiting`で止まり、終了コード3で終わる。`approve`で続きが動く（テストあり）。
- 途中で止めて`resume`すると、完了した段を再実行しない。戻った回数も引き継ぐ（テストあり）。
- `status`が実行の一覧と止まった段を出す。`logs`が出来事と段のログを出す（テストあり）。
- Ctrl-Cで段が`cancelled`になり、`resume`でやり直せる。

## 成果物
- skills/stateworkflow/scripts/run.ts
- tests/

## checkpoint

## 結果
gate（端末でなければwaitingで終了コード3）、approve、resume、status、logs、Ctrl-Cでの中断を実装した。子プロセスは自分のプロセスグループで動かし、Ctrl-Cをグループごと伝える（bashは前面の子が終わるまでSIGINTを後回しにするため）。テスト4件が5回続けて通った。
