---
type: Constraint
title: kotoへそのまま移せる形で作る
description: SKILL.mdとscripts/run.tsを1フォルダにまとめ、依存なしのBun、日本語の本文、tests/は外、plugin validateが通る形にする
tags: [koto, packaging, runner]
status: stable
generated: { by: claude-code, at: 2026-12-03T00:00:10Z }
verified: [{ by: "human:sori883", at: 2026-12-03T00:00:10Z }]
code_refs: [skills/stateworkflow]
review_when: kotoへ取り込むと決めたとき、または取り込まないと決めたとき
---

# kotoへそのまま移せる形で作る

## 制約

- ランナーと`SKILL.md`を1フォルダにまとめる（`SKILL.md`、`scripts/run.ts`）。kotoの`plugin/skills/<名前>/`にそのままコピーできる形にする。
- スクリプトは外部依存のないBunのTypeScriptで書き、`bun <パス>`だけで動かす。シェルスクリプトは使わない。YAMLは`Bun.YAML`で読む。
- テストは`tests/`に置き、スキルのフォルダには入れない。
- スキルの本文、`description`、エラーメッセージは日本語で書く。ツール名・コマンド・ファイル名は原語のままにする。
- 他のスキルをパスで読まない。呼ぶときは名前だけで呼ぶ。
- 配布するファイルに、保守する人向けの記述（経緯、検証の記録など）を書かない。READMEなど配布物の外に置く。
- リポジトリ自体を`.claude-plugin/plugin.json`でClaude Codeのプラグインとして読み込める形にし、`claude plugin validate .`を通す。
- スキルの本文は、利用者と一緒にYAMLを書く・直すことと、`run.ts`で実行・再開・状態の確認をすることだけを書く。ランナーの代わりにAIが手順を進める書き方はしない（[進行はランナーが決める](/decisions/runner-owns-step-progression.md)）。

## 出所

外から来た制約。この試作は、うまくいけばkoto（`sori883/koto`）に1スキルとして取り込む。上の各項目はkotoのスキルの決まりに合わせたもの。

## 守り方

スキルのフォルダの外（`tests/`、README）にしか置けないものを、フォルダの中に入れない。依存を足したくなったら、Bunの組み込みで済むかを先に確かめる。

依存なしを守るのは配布するスキルのフォルダだけである。開発とテストの道具（型チェックなど）は、リポジトリの直下の`package.json`に開発用の依存として入れてよい（利用者の確認、2026-12-05）。
