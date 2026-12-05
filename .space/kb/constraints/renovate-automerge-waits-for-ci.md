---
type: Constraint
title: Renovateの自動マージはRenovate自身がCIを待って行う
description: mainにブランチ保護が無いので、GitHubの自動マージ（platformAutomerge）は使わない。majorの更新は自動マージしない
tags: [dependencies, ci]
status: stable
generated: { by: claude-code, at: 2026-12-05T18:15:12Z }
code_refs: [renovate.json, .github/workflows/ci.yml]
review_when: mainにブランチ保護と必須のステータスチェックを入れたとき
---

# Renovateの自動マージはRenovate自身がCIを待って行う

## 制約

依存の更新はRenovateに任せ、major以外は自動でマージする。マージはRenovateが`.github/workflows/ci.yml`の結果を見て行う（`platformAutomerge: false`）。GitHubの自動マージには任せない。majorの更新はPRのまま残し、人が見てマージする。公開から3日たった版だけを入れる（`minimumReleaseAge`）。

## 出所

内側の事情。`main`にブランチ保護が無い。この状態でGitHubの自動マージを使うと、CIの結果を待たずにマージされる（Renovateの`platformAutomerge`の説明による）。

## 守り方

- CIのジョブを消したり、`continue-on-error`で失敗を隠したりしない。CIが通ることが自動マージの唯一の歯止めになる。
- 配布するスキル（`skills/stateworkflow/`）は依存を持たないので、Renovateが触るのは開発用の依存、`.bun-version`、`mise.toml`の道具、GitHub Actionsだけである。

## 本当はどうしたいか

`main`にブランチ保護と必須のステータスチェック（`check`と`verify`）を入れ、GitHubの自動マージに任せたい。そのときは`platformAutomerge`の行を消す。
