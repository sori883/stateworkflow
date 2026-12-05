---
id: runner-agent-isolation
title: AIの段で利用者のプラグインや設定をどこまで読み込むか決める
status: pending
parent:
depends_on: []
created: 2026-12-04T12:19:08Z
updated: 2026-12-04T12:19:08Z
---

# AIの段で利用者のプラグインや設定をどこまで読み込むか決める

## 目的
AIの段（claude -p）でも、利用者が入れたプラグインのフック（SessionStartなど）、CLAUDE.md、設定が読み込まれる。役に立つこともあるが、利用者ごとに段の結果が変わる原因になる。MCPは--strict-mcp-configで外した。残りをどこまで外すかを決める。

## 終了条件
- 外すもの・残すものと、その理由を決め、docs/spec.mdに書く。
- 決めたとおりに run.ts が claude -p を呼ぶことをテストで確かめる。
- 外す場合は、利用者の認証（OAuthやキーチェーン）が使えなくならないことを本物で確かめる（--bare は認証を読まないので使えない）。

## 成果物

## checkpoint
- 現在地：未着手。利用者の判断で後回し（2026-12-05）。
- 次の操作：Codex（gpt-6.1-sol）のレビューの指摘「利用者の設定の permissions.allow に広い許可（例: Bash）があると、YAMLの allowed_tools: [Bash(bun test:*)] より広く許される」を再現する。プロジェクトの .claude/settings.json に allow: [Bash] を置いて本物の claude（haiku）で touch を頼んだときは拒否され、再現しなかった。~/.claude/settings.json（利用者全体）と settings.local.json ではまだ試していない。
- 注意：試すときは利用者全体の設定を書き換えない。CLAUDE_CONFIG_DIR を一時フォルダに向けるなど、隔離した設定で試す。

## 結果
