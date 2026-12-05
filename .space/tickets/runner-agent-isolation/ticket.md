---
id: runner-agent-isolation
title: AIの段で利用者のプラグインや設定をどこまで読み込むか決める
status: done
parent:
depends_on: []
created: 2026-12-04T12:19:08Z
updated: 2026-12-05T06:59:55Z
---

# AIの段で利用者のプラグインや設定をどこまで読み込むか決める

## 目的
AIの段（claude -p）でも、利用者が入れたプラグインのフック（SessionStartなど）、CLAUDE.md、設定が読み込まれる。役に立つこともあるが、利用者ごとに段の結果が変わる原因になる。MCPは--strict-mcp-configで外した。残りをどこまで外すかを決める。

## 終了条件
- 外すもの・残すものと、その理由を決め、docs/spec.mdに書く。
- 決めたとおりに run.ts が claude -p を呼ぶことをテストで確かめる。
- 外す場合は、利用者の認証（OAuthやキーチェーン）が使えなくならないことを本物で確かめる（--bare は認証を読まないので使えない）。

## 成果物
- skills/stateworkflow/scripts/run.ts（agent の段に `--setting-sources ""`）
- docs/spec.md「実行」の agent の項
- skills/stateworkflow/SKILL.md の allowed_tools の行

## checkpoint
- 現在地：完了。
- 次の操作：なし。
- 注意：CLAUDE.md、組織の管理設定、Claude Code が読み取りだけと判断するコマンドの自動許可は外せない（spec に記載）。

## 結果
- 指摘を本物の claude（haiku）で再現した。プロジェクトの `.claude/settings.local.json` に `allow: [Bash]` を置くと、`allowed_tools: [Bash(bun test:*)]` の段で `touch` が通った。利用者全体の設定にある `Bash(find:*)` で `find -delete` が通り、ファイルが消えた。前回再現しなかったのは、信頼していないフォルダでは `.claude/settings.json` の allow が無視されるため。
- 外すもの：設定ファイルすべて（`--setting-sources ""`）。許可が YAML だけで決まるようにするため。設定ファイルのフックと enabledPlugins のプラグインも読まれなくなる。
- 残るもの：CLAUDE.md、組織の管理設定・プラグイン。利用者全体の CLAUDE.md が読まれるかは、利用者の設定を書き換えずに確かめる方法が無く、未確認（CLAUDE_CONFIG_DIR を変えるとログインが外れる）。
- 確かめたこと：ランナー経由の本物の claude で、上の2つが拒否されるようになり、YAML で許した `bun --version` は通り、OAuth のログインのまま動いた。テストは agent のフラグの検証に `--setting-sources ""` を足し、フラグを外すと失敗することを確かめた。
