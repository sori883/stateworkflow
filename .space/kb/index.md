このファイルは knowledge.ts index で作り直す。手で編集しない。

# 判断（Decision）

* [並列は読むだけの段の fail-fast だけにし、サブワークフローとworktree隔離は作らない](decisions/defer-parallel-and-subworkflows.md) - 0.2.0で並列（parallel）とclaude以外のAI（agent.command）を入れた。並列は中にscriptと読むだけのclaudeの段だけを置き、1つ失敗したら全部止める形に限る。サブワークフロー・worktree隔離・needs・Mapは作らない
* [段の進行はランナーがコードで決め、AIは段の中だけで働く](decisions/runner-owns-step-progression.md) - 次の段はYAMLとコードで決め、AIの段は毎回新しいセッション（claude -pかagent.commandのCLI）で動かし、分岐はschemaに合うJSONの出力をコードで判定する

# 制約（Constraint）

* [kotoへそのまま移せる形で作る](constraints/koto-portable-skill-layout.md) - SKILL.mdとscripts/run.tsを1フォルダにまとめ、依存なしのBun、日本語の本文、tests/は外、plugin validateが通る形にする

# 参照（Reference）

* [外部ランナーの参考実装（orc・conductor・takt・agentflow）](documents/prior-art-workflow-runners.md) - 段の切り分けはorc、YAMLの語彙はconductor、段ごとのコンテキストの分け方はtakt、決定論の境界はagentflowを参考にする
