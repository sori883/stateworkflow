---
type: Decision
title: 段の起動と再開はTLA+のモデル検査で確かめ、証明は使わない
description: kill -9とresumeの順序の問題はTLA+/TLCで上限つきに全探索する。対象は起動・保存・再開だけで、whenの評価や伏せる値はfast-checkのテストに任せる
tags: [verification, runner, resume]
status: stable
generated: { by: claude-code, at: 2026-12-05T18:15:12Z }
code_refs: [verification, skills/stateworkflow/scripts/run.ts]
review_when: 起動・保存・再開の仕組み（child.lock、pgid、state.next）を作り替えるとき、またはモデルの上限では足りない不具合が出たとき
---

# 段の起動と再開はTLA+のモデル検査で確かめ、証明は使わない

## 結論

- ランナーが`kill -9`などでどこで死んでも、`resume`で同じ段を二重に動かさない・戻る予定と待ちを失わないことは、`verification/StepLaunch.tla`をTLCで上限つきに全探索して確かめる（`bun run verify`）。手順は`verify-step-launch`スキル（`.claude/skills/verify-step-launch/SKILL.md`）にある。モデルはコードを写したものなので、コードの順序を変えたらモデルも合わせる。
- 形式検証の対象は起動・保存・再開の順序だけにする。`when`の評価、伏せる値、状態の移り方の純粋な関数は、`tests/unit/`のfast-checkのテストで確かめる。
- 確認には、仕組みを1つ外した版で性質が破れることを必ず添える（`check.sh`の表）。破れ方の違いが出ない版（`CheckPgid`を外した版）は置かない。

## 理由

- 問いは「出来事がどの順で起き、どこで死ぬと壊れるか」で、テストではランナーが死ぬ瞬間を選べない。モデル検査なら、上限の中のすべての順序と死ぬ位置を10秒ほどで調べられ、変更のたびに回せる。
- 純粋な関数の性質は、実際のコードにランダムな入力を当てるほうが、手で写したモデルよりずれない。

## 見送った案

- Leanなどの証明：上限なしに言えるが、コードが変わるたびに証明を直す手間が大きく、この試作の規模に見合わない。
- 実際のプロセスを止めるテストだけで済ませる：止める位置を数か所しか選べない。死ぬ位置の組み合わせを網羅できない。
