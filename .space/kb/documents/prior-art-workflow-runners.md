---
type: Reference
title: 外部ランナーの参考実装（orc・conductor・takt・agentflow）
description: 段の切り分けはorc、YAMLの語彙はconductor、段ごとのコンテキストの分け方はtakt、決定論の境界はagentflowを参考にする
tags: [runner, prior-art]
status: stable
generated: { by: claude-code, at: 2026-12-03T00:00:10Z }
verified: [{ by: "human:sori883", at: 2026-12-03T00:00:10Z }]
resource: "https://github.com/jorge-barreto/orc"
---

# 外部ランナーの参考実装（orc・conductor・takt・agentflow）

## 要点

| リポジトリ | 言語・ライセンス | 何を参考にするか |
|---|---|---|
| [jorge-barreto/orc](https://github.com/jorge-barreto/orc) | Go、MIT | いちばん近い。外部CLIのステートマシンで、段は`script`・`agent`（`claude -p`）・`gate`・`branch`・サブワークフロー。段の切り分け方。スターが少ないので、設計を読む対象として扱う |
| [microsoft/conductor](https://github.com/microsoft/conductor) | Python、MIT | YAMLの語彙。script段の終了コードやJSON出力での分岐、反復の上限、タイムアウト、終了の段 |
| [nrslib/takt](https://github.com/nrslib/takt) | TypeScript、MIT | AIの段ごとに渡すコンテキスト（役割、方針、知識、出力の形式）を分ける考え方 |
| [AleSaiani/agentflow](https://github.com/AleSaiani/agentflow) | TypeScript、Apache-2.0 | 「LLMには構造化データを出させ、分岐は必ずコードで判定する」境界の引き方。会話の中で動く型なので、仕組みそのものは参考にしない |

コードをコピーする場合は、それぞれのライセンスの表示を付ける。

## 読む場面

段の種類やYAMLの項目を足す・決めるとき。設計の判断は[進行はランナーが決める](/decisions/runner-owns-step-progression.md)を先に読む。

## 開き方

どれも公開リポジトリ。アカウントは要らない。

## 目次

写しは置いていない。上の表のリンクから開く。
