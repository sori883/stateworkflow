# stateworkflow

運用作業の手順を、AIではなく外部のCLI（ランナー）に進めさせるClaude Codeのスキルの試作。ランナーはYAMLの段を上から順に実行し、AIが要る段だけ`claude -p`を呼ぶ。

- 仕様：[docs/spec.md](docs/spec.md)
- 配布するスキル：[skills/stateworkflow/](skills/stateworkflow/)（`SKILL.md`と`scripts/run.ts`）

## 使う

このリポジトリをClaude Codeのプラグインとして読み込むと、`stateworkflow`スキルが使える。ランナーだけを直接使うこともできる。

```bash
bun skills/stateworkflow/scripts/run.ts run workflow.yaml
```

## 開発

配布するスキル（`skills/stateworkflow/`）は外部の依存を持たず、Bun 1.4以降だけで動く。開発には、型チェックのための`typescript`と`@types/bun`、伏せる値をランダムな入力で確かめるための`fast-check`を使う。これらはリポジトリの直下の`package.json`にあり、配布するスキルには含めない。

```bash
bun install
```

```bash
bun run check
```

`check`は型チェック（`tsc --noEmit`）とテスト（`bun test tests`）を続けて実行する。片方だけなら`bun run typecheck`か`bun run test`。

テストはmacOSかLinuxの`bash`を使う。gateの端末での動きは、Bunの疑似端末（`Bun.spawn`の`terminal`）で確かめる。ランナーは実行のロックに`flock`を使い、`bun:ffi`でlibcを呼ぶ（Bunの組み込みで、外部の依存ではない）。Windowsでは動かない。

```bash
claude plugin validate .
```

段の起動と再開（kill -9 のあとに同じ段を二重に動かさないこと）は、TLA+ のモデル検査でも確かめる。Java と TLA+ tools は`mise.toml`で版を固定してあり、`mise install`で入る。モデルと手順は[.claude/skills/verify-step-launch/SKILL.md](.claude/skills/verify-step-launch/SKILL.md)にある。

```bash
bun run verify
```

CI（`.github/workflows/ci.yml`）は、プッシュとPRごとに`bun run check`と`bun run verify`を実行する。依存の更新はRenovate（`renovate.json`）が出し、CIが通ればmajor以外を自動でマージする。

テストは`claude -p`の代わりに[tests/support/fake-claude.ts](tests/support/fake-claude.ts)を使う。偽の`claude`は、`responses.json`の返事を順に返し、返事より多く呼ばれると終了コード99で失敗する。`result`の行を出さない、出力の前に待つ、も選べる。

`tests/cli`のテストは`docs/spec.md`の約束ごとに1つ置き、ファイルと`describe`は仕様の節に合わせる。作業フォルダとランナーの呼び出しは[tests/support/harness.ts](tests/support/harness.ts)にまとめる。同じ約束を確かめるテストは足さない。ランナーは環境変数`STATEWORKFLOW_CLAUDE`で呼ぶ実行ファイルを差し替えられる。

`skills/stateworkflow/`は、kotoの`plugin/skills/<名前>/`にそのままコピーできる形に保つ。保守する人向けの記述は、このREADMEと`docs/`に置き、スキルのフォルダには入れない。

## 参考にしたもの

コードはコピーしていない。設計を参考にした。

- [jorge-barreto/orc](https://github.com/jorge-barreto/orc)：段の切り分け方
- [microsoft/conductor](https://github.com/microsoft/conductor)：YAMLの語彙
- [nrslib/takt](https://github.com/nrslib/takt)：AIの段に渡すコンテキストの分け方
- [AleSaiani/agentflow](https://github.com/AleSaiani/agentflow)：AIには構造化データを出させ、分岐はコードで判定する境界の引き方
- GitHub Actions：`run`の動かし方、`$GITHUB_OUTPUT`、`$GITHUB_STEP_SUMMARY`、`::add-mask::`

## ライセンス

[MIT](LICENSE)
