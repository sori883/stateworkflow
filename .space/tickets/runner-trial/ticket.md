---
id: runner-trial
title: 試験用リポジトリで本物のclaude -pを使って通す
status: done
parent: runner
depends_on: [runner-skill]
created: 2026-12-04T11:20:29Z
updated: 2026-12-04T12:19:08Z
---

# 試験用リポジトリで本物のclaude -pを使って通す

## 目的
本物の`claude -p`で、実際の運用作業を1つ最後まで通し、仕様の足りないところを見つける。

## 終了条件
- 運用作業を1つYAMLにし、本物の`claude -p`で最後まで通る。場所は手元の使い捨てリポジトリに変えた（`sori883/test`は無く、GitHubは要らないと利用者と確認した）。
- 見つかった問題を記録し、直すか次のチケットにする。

## 成果物

## checkpoint
- 現在地：GitHubは使わず、手元の使い捨てリポジトリ（scratchpadのpractice・practice2）で「リリース」のワークフロー（変更の取得→AIがテストを直す→テスト（失敗ならAIへ戻す）→AIが上げる桁を判定→版を上げる→AIがCHANGELOGを書く→承認→コミットとタグ）を本物のclaude -p（haiku）で通した。両方とも承認待ちで止まっている。
- 見つけて直したこと：
  - 利用者の権限モード（auto）を引き継ぎ、allowed_toolsで絞ったつもりでも許可外のコマンドが通った。permission_modeの既定をdontAskにし、allowed_toolsから--toolsも渡すようにした。
  - --toolsで道具を絞ると、MCPの道具の説明がすべて最初から読み込まれ、1回の呼び出しが約12万トークン・0.35ドルに膨らみ予算超過で失敗した。--strict-mcp-configを常に付け、0.0006ドルに下がった。
  - 予算超過のエラーが「終了コード 1」としか出なかった。claudeが返した理由を優先して出すようにした。
- 未対応の気づき：AIの段でも利用者のプラグインのフック（SessionStart）が動き、kotoのKnowledgeの目次などがAIに渡る。判定の段で、最初の返事まで約70秒かかった回が1度あった（2回目は6秒）。
- 次の操作：なし（完了）。
## 結果
手元の使い捨てリポジトリで、リリースのワークフロー8段を本物のclaude -p（haiku）で最後まで通した。AIがテストの失敗を直し、minorと判定し、CHANGELOGを書き、gateで止まり、利用者の承認のあとコミットとタグ v0.2.0 まで進んだ（run 20261204-204003-release、status success）。途中で失敗した段を resume でやり直し、完了した段が再実行されないことも本物で確かめた。見つけた3件（権限の既定、MCPによる費用の膨張、エラーの理由）は直し、テスト22件と claude plugin validate が通る。AIの段で利用者のプラグインのフックが動く件は runner-agent-isolation に分けた。
