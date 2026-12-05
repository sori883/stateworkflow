---
id: runner
title: 外部ランナーstateworkflowの最小形を作る
status: done
parent:
depends_on: []
created: 2026-12-04T11:20:29Z
updated: 2026-12-04T12:19:08Z
---

# 外部ランナーstateworkflowの最小形を作る

## 目的
スキルで運用作業を自動化すると、AIが手順を飛ばしたり脱線したりする。手順の進行を外部のCLIに持たせ、AIは段の中だけで働かせる。仕様はdocs/spec.md。

## 終了条件
- 子チケットがすべてdone。
- `bun test tests`が通る。
- `claude plugin validate .`が通る。

## 成果物
- docs/spec.md
- skills/stateworkflow/
- tests/

## checkpoint

## 結果
子チケット5枚がすべてdone。bun test tests（22件）と claude plugin validate . が通る。本物の claude -p で、手元の使い捨てリポジトリのリリース作業を最後まで通した。
