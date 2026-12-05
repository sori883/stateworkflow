---
type: Decision
title: 並列・サブワークフロー・worktree隔離・claude以外のAIは最初は作らない
description: 最小形はscript・agent・gateとwhen・on_failだけにし、残りは2〜3回運用してから判断する
tags: [runner, scope]
status: stable
generated: { by: claude-code, at: 2026-12-03T00:00:10Z }
verified: [{ by: "human:sori883", at: 2026-12-03T00:00:10Z }]
review_when: 実際の運用作業で2〜3回回したとき
---

# 並列・サブワークフロー・worktree隔離・claude以外のAIは最初は作らない

## 結論

最小形は、段の種類`script`・`agent`・`gate`と、共通の項目`when`・`on_fail`（上限つき）だけにする。並列実行、サブワークフロー、worktreeでの隔離、`claude -p`以外のAIへの対応は作らない。

## 理由

実際の運用作業で何が要るかが、まだ分からない。2〜3回運用して、足りないものが具体的に見えてから足す。

## 見送った案

- 参考実装（orcの`branch`やサブワークフローなど）に合わせて最初から揃える：使わない機能を抱えることになる。
