---
type: Decision
title: 並列は読むだけの段の fail-fast だけにし、サブワークフローとworktree隔離は作らない
description: 0.2.0で並列（parallel）とclaude以外のAI（agent.command）を入れた。並列は中にscriptと読むだけのclaudeの段だけを置き、1つ失敗したら全部止める形に限る。サブワークフロー・worktree隔離・needs・Mapは作らない
tags: [runner, scope, parallel]
status: stable
generated: { by: claude-code, at: 2026-12-06T01:40:00Z }
verified: [{ by: "human:sori883", at: 2026-12-03T00:00:10Z }, { by: "human:sori883", at: 2026-12-06T00:00:00Z }]
code_refs: [skills/stateworkflow/scripts/run.ts]
review_when: ファイルを直すAIを並列に動かしたい、または段どうしの依存で並べたい運用作業が出てきたとき
---

# 並列は読むだけの段の fail-fast だけにし、サブワークフローとworktree隔離は作らない

## 結論

- 並列は`parallel`のまとまりとして入れる。中に置けるのは`script`と、`allowed_tools`が`Read`・`Glob`・`Grep`だけのclaudeの`agent`。`gate`・入れ子・`command`の`agent`は置けない。
- 失敗の扱いは「1つ失敗したら、まとまりを失敗として保存してから、ほかの段を止める」だけ。まだ始めていない段（`when`の評価に失敗した段のあとの段など）は始めない。`on_fail`と`max_retries`はまとまりにだけ付ける。
- claude以外のAIは`agent.command`（1行のシェル）で呼び、権限はそのCLIの設定とフラグに任せる。claudeの`agent`は今のままYAMLの`allowed_tools`で絞る。
- 作らないもの：サブワークフロー、ファイルを直すAIの段の並列とworktreeでの隔離、段どうしの依存で並べる形（`needs:`）、要素ごとのくり返し（Map・for_each）、並列の中の`gate`、「1つでも成功すれば続ける」などの失敗の扱いの選択。

## 理由

- 2つのAIが同じファイルを同時に直すとぶつかる。読むだけに限れば、YAMLを読むだけで安全を確かめられ、worktreeの隔離が要らない。
- 中の1段だけが前に戻ると、ほかの段とずれる。AWS Step Functionsでも、枝の外へ戻れるのはまとまり全体に付けたCatchだけである。
- `command`の段は読むだけかどうかをランナーが確かめられないので、並列には置かない。

## 見送った案

- 参考実装（orcの`branch`やサブワークフロー、conductorのfor_each）に合わせて揃える：使わない機能を抱え、止まり方と再開が複雑になる。
- claudeの段も`command`にしてCLIの設定に任せる：YAMLだけで権限が決まる約束（`--setting-sources ""`）が失われる。
- 並列の失敗の途中に「止めている」状態を足す：失敗を先に保存してから止めれば、再開は中の段の`pgid`と`child.lock`で足りる。起動の前に失敗した場合も含めて、TLA+で確かめた（`verification/`）。
