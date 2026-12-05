---
type: Decision
title: 段の進行はランナーがコードで決め、AIは段の中だけで働く
description: 次の段はYAMLとコードで決め、AIの段は毎回新しいセッション（claude -pかagent.commandのCLI）で動かし、分岐はschemaに合うJSONの出力をコードで判定する
tags: [runner, agent, determinism]
status: stable
generated: { by: claude-code, at: 2026-12-03T00:00:10Z }
verified: [{ by: "human:sori883", at: 2026-12-03T00:00:10Z }]
code_refs: [skills/stateworkflow/scripts/run.ts]
review_when: AIに次の段を選ばせたい運用作業が出てきたとき
---

# 段の進行はランナーがコードで決め、AIは段の中だけで働く

## 結論

- 外部のCLI（ランナー）がYAMLの段を上から順に実行する。次にどの段へ進むかはランナーがコードで決め、AIには選ばせない。
- AIの段は毎回新しいセッションの`claude -p`で呼ぶ。前の段の結果は、プロンプトに明示的に埋め込んだものだけを渡す。
- AIの結果で分岐するときは`claude -p --json-schema`で決まった形のJSONを出させ、ランナーがその値で分岐する。AIの自由な文章を読んで判断しない。
- AIの段ごとに`--allowedTools`・`--permission-mode`・`--model`・`--max-budget-usd`で権限と予算を絞る。
- claude以外のAIは`agent.command`で呼ぶ。進行と分岐（標準出力のJSONをschemaで確かめる）は同じくランナーが持つが、権限はそのCLIの設定とフラグに任せ、`script`と同じだけ信頼するものとして扱う。並列と範囲は[並列の判断](/decisions/defer-parallel-and-subworkflows.md)にまとめた。

## 理由

スキルでAIに手順を進めさせると、手順を飛ばしたり、コンテキストに押されて脱線したりする。進行をコードに持たせれば、どの段を通ったかが毎回同じになり、ログから確かめられる。

## 見送った案

- スキルの本文だけでAIに手順を進めさせる：上の問題そのもの。
- 会話の中で動き、AIに構造化データを出させる型（agentflow）：境界の引き方は参考にするが、進行が会話の中にある限り脱線を防げない。参考実装は[参考実装](/documents/prior-art-workflow-runners.md)にまとめた。
