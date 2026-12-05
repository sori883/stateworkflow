---
id: runner-skill
title: SKILL.mdとプラグインの形
status: done
parent: runner
depends_on: [runner-control]
created: 2026-12-04T11:20:29Z
updated: 2026-12-04T11:25:47Z
---

# SKILL.mdとプラグインの形

## 目的
kotoへそのまま移せるスキルの形に整える。

## 終了条件
- `skills/stateworkflow/SKILL.md`が、YAMLを書く・直す、`run.ts`で実行・再開・確認する案内だけを日本語で書いている。
- `.claude-plugin/plugin.json`があり、`claude plugin validate .`が通る。
- 保守する人向けの記述が配布するフォルダに無い。READMEにある。

## 成果物
- skills/stateworkflow/SKILL.md
- .claude-plugin/plugin.json
- README.md

## checkpoint

## 結果
SKILL.md、.claude-plugin/plugin.json、README.md、docs/spec.md を書いた。claude plugin validate . が通った（公開一覧向けの注意としてアイコンが無いことが出る）。
