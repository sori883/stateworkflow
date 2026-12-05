---
name: stateworkflow
description: スクリプトを呼ぶ段とAI（claude -p）を呼ぶ段が混ざった運用作業を、YAMLに書いた順に外部のランナーで決定論的に実行する。手作業の運用手順をワークフローにしたいとき、利用者と一緒にYAMLを書く・直すとき、run.tsで実行・再開・承認・状態とログの確認をするときに使う。
---

# stateworkflow

運用作業の手順を、AIではなく`scripts/run.ts`（ランナー）が進める。ランナーはYAMLの段を上から順に実行し、AIが要る段だけ毎回新しいセッションの`claude -p`を呼ぶ。次にどの段へ進むかは、ランナーがコードで決める。

このスキルでやることは2つだけである。

- 利用者と一緒にワークフローのYAMLを書く・直す。
- `run.ts`を実行し、結果・状態・ログを利用者に伝える。

段の中身をAIが代わりに実行したり、ランナーを通さずに手順を進めたりしない。失敗したら、ログを読んで原因を伝え、直してから続ける（下の「失敗したとき」）。

## コマンド

`run.ts`はこのスキルのフォルダの`scripts/run.ts`にある。Bunだけで動き、`bun install`は要らない。対象のプロジェクトのルートで実行する。

| やること | コマンド |
|---|---|
| 実行せずに試す（ドライラン） | `bun <このスキルのフォルダ>/scripts/run.ts run <yaml> --dry-run` |
| 実行を始める | `bun <このスキルのフォルダ>/scripts/run.ts run <yaml>` |
| 止まった段から再開する | `bun <このスキルのフォルダ>/scripts/run.ts resume <run-id>` |
| 承認待ちのgateを承認する | `bun <このスキルのフォルダ>/scripts/run.ts approve <run-id>` |
| 実行の一覧と止まった段を見る | `bun <このスキルのフォルダ>/scripts/run.ts status` |
| 出来事の一覧を見る | `bun <このスキルのフォルダ>/scripts/run.ts logs <run-id>` |
| 段のログを見る | `bun <このスキルのフォルダ>/scripts/run.ts logs <run-id> <step-id>` |

どのコマンドにも`--runs-dir <dir>`を付けられる。既定は、実行したフォルダの`.stateworkflow/runs/`である。`.stateworkflow/`は`.gitignore`に入れるよう利用者に勧める。ログには伏せきれない秘密の値が残ることがあり、`state.json`には元の値が残る。

| 終了コード | 意味 | 次の操作 |
|---|---|---|
| 0 | 最後まで進んだ | 結果を伝える |
| 1 | 段が失敗した、または中断された | `status`と`logs`で原因を確かめ、直してから`resume` |
| 2 | YAMLかコマンドの誤り | 出力された誤りを直す。1段も動いていない |
| 3 | gateで承認待ち | 利用者に確認の文を見せ、承認なら`approve` |

`approve`は、利用者が承認したときだけ実行する。AIが自分で承認しない。

## YAMLの書き方

利用者と新しくワークフローを作るとき、または手順の大きな組み替えをするときは、先にこのスキルのフォルダの`references/authoring.md`を読み、その手順で作る。この節は、項目の意味と書き方の決まりである。

```yaml
name: weekly-dependency-update     # 英小文字・数字・ハイフン
steps:
  - id: outdated
    script: |
      bun scripts/list-outdated.ts > outdated.txt
      echo "has_any=$([ -s outdated.txt ] && echo true || echo false)" >> "$STATEWORKFLOW_OUTPUT"
  - id: update
    when: "{{outdated.outputs.has_any}}"
    agent:
      prompt: outdated.txt にある依存を上げ、テストを通す
      allowed_tools: [Read, Edit, Bash]
      max_budget_usd: 2
  - id: test
    script: bun test
    on_fail: update
    max_retries: 2
  - id: risky
    agent:
      prompt: 差分にメジャーバージョンの更新が含まれるか判定する
      allowed_tools: ["Bash(git diff:*)"]
      max_budget_usd: 0.5
      schema: { type: object, properties: { major: { type: boolean } }, required: [major] }
  - id: approve
    when: "{{risky.major}}"
    gate: メジャー更新を含みます。PRを開いてよいですか？
  - id: pr
    script: gh pr create --title "$TITLE" --fill
    env:
      TITLE: "依存の更新"
```

### 段

各段は`script`・`agent`・`gate`のどれか1つを持つ。

| 段 | 項目 | 意味 |
|---|---|---|
| 共通 | `id` | 必須。英小文字・数字・ハイフン・アンダースコア。重複は不可 |
| 共通 | `when` | 置き換えた結果が`true`なら実行、`false`なら飛ばす。それ以外なら失敗。式（`!`や比較）は書けないので、要る向きの真偽値を前の段で出す |
| 共通 | `on_fail` | 失敗したときに戻る段の`id`。その段自身か前の段 |
| 共通 | `max_retries` | `on_fail`で戻る回数の上限。`on_fail`を書くなら必須。戻り先の段は、最初の1回と合わせて最大`1 + max_retries`回動く |
| `script`・`agent` | `timeout_minutes` | この段の時間の上限（分）。省くと60分。超えると段のプロセスを止めて失敗にし、`on_fail`があれば戻る。上限は10080（7日） |
| `script` | （本体） | シェルのコマンド。`bash -eo pipefail`で動く。`{{...}}`は書けない |
| `script` | `env` | コマンドに渡す環境変数。値に`{{...}}`を書ける。名前は英字・数字・アンダースコア。`PATH`・`BASH_ENV`・`LD_*`など、動くコードを変える変数は書けない（`script`の本文で`export`する）。`{{...}}`の値は、`NODE_OPTIONS`・`GIT_*`・`*_PATH`など、プログラムが設定として読む変数には渡せない（`AI_RESULT`のような名前で渡す） |
| `agent` | `prompt` | 必須。`claude -p`に渡す指示 |
| `agent` | `allowed_tools` | 使ってよい道具。`Bash(bun test:*)`のように絞れる。書いていない道具はAIから見えない。`[]`なら道具なし。`.claude/settings*.json`の許可やフックは読まれないので、許可はここだけで決まる |
| `agent` | `permission_mode` | 権限のモード。省くと`dontAsk`で、許可していない操作はすべて拒否される |
| `agent` | `model` | `--model` |
| `agent` | `max_budget_usd` | この段の予算の上限（`--max-budget-usd`） |
| `agent` | `schema` | 返事のJSONの形（JSON Schema）。合わなければ失敗。書けるのは`type`・`enum`（文字列・有限の数・真偽値・`null`）・`required`・`properties`・`additionalProperties`（`true`か`false`）・`items`と、説明の`description`・`title`・`$schema`だけ。ほかの書き方（`minimum`、`pattern`、`oneOf`など）は誤りになる |
| `gate` | （本体） | 人に見せる確認の文 |

### 前の段の結果

| 書き方 | 値 |
|---|---|
| `{{id.stdout}}` | `script`段の標準出力 |
| `{{id.outputs.<key>}}` | `script`段が`$STATEWORKFLOW_OUTPUT`に書いた値 |
| `{{id.output}}` | `agent`段の返事の文章 |
| `{{id.<field>}}` | `schema`のある`agent`段のJSONの項目。`a.b`で入れ子をたどる |

- `{{...}}`は`when`、`env`の値、`agent.prompt`、`gate`の文に書ける。
- `script`のコマンドに値を使うときは、`env`で渡して`"$NAME"`で参照する。値をコマンドに直接埋めると、AIの文章がコマンドとして動くおそれがあるので、ランナーはそれを誤りとして止める。

### YAMLを書くときの決まり

- AIの結果で分岐したいときは、`agent`に`schema`を付けて`boolean`の項目を出させ、次の段の`when`で参照する。AIの文章を`when`に直接使わない。
- AIを呼ぶときは`agent`段を使い、`script`から`claude -p`を呼ばない。`agent`段では、許可していない操作の拒否、利用者のMCPサーバーを読み込まないこと、成功の判定（`result`の行、エラー、schema）をランナーが必ず行う。`script`から呼ぶと、これらが抜ける。
- AIの段には、要る道具だけを`allowed_tools`で許し、`max_budget_usd`を付ける。`allowed_tools`を省くと、AIは既定の道具を使え、読み取りだけの操作は許可なしで通る。書き込みやコマンドを許すときは、`Edit`や`Bash(<コマンド>:*)`を書く。
- AIの段では、利用者のMCPサーバー（Slack、メールなど）の道具は使えない。使えるのはClaude Codeの組み込みの道具だけである。
- 前の段の結果は、`prompt`に`{{...}}`で埋め込んだものだけがAIに渡る。AIは毎回新しいセッションで動き、前の段の会話を知らない。
- 長くかかる段には`timeout_minutes`を書く。省くと60分で止まる。
- `on_fail`で`gate`より前の段に戻ると、その`gate`はもう一度承認を待つ。
- 段が終わると、その段が裏で動かしたプロセス（`&`で起動したもの）も止まる。次の段まで動かし続けるものは置けない。
- 外部に何かをする段（PRを作る、タグを打つ、リリースする）は、もう一度動いても困らないように書く（すでにあれば何もしない、など）。`resume`は止まった段を最初からやり直すので、成功を保存する前に止まると同じ操作がもう一度起きる。
- `script`の中でfd 3を閉じたり付け替えたり（`exec 3>...`）しない。ランナーが段のプロセスを見張るのに使う。
- 人の確認が要る段は`gate`にする。人が見ていない実行（CI、定期実行）では、`gate`は待たずに承認待ちで止まり、終了コード3で終わる。
- 書いたら`--dry-run`で試す。ドライランは段を実行せず、誤りか段の並びを出す。並びを利用者に見せてから`run`する。

### スクリプトから使える仕組み

| 仕組み | 使い方 |
|---|---|
| `$STATEWORKFLOW_OUTPUT` | `key=value`、または`key<<EOF`〜`EOF`の複数行を書くと、後の段から`{{id.outputs.key}}`で読める。複数行の区切りは`EOF`でなくてもよく、その語だけの行で値が終わるので、値に出てこない語にする |
| `$STATEWORKFLOW_STEP_SUMMARY` | Markdownを書くと、実行の`summary.md`にまとまる |
| `::add-mask::<値>` | 標準出力にこの行を出すと、その値を以後のログで`***`にする |

`env`のうち名前に`TOKEN`・`SECRET`・`KEY`・`PASSWORD`を含む値も、ログでは伏せる。複数行の値は行ごとにも伏せる。

## 失敗したとき

1. `status`で、止まった段と理由を確かめる。
2. `logs <run-id> <step-id>`で、その段のログを読む。`agent`段では、渡した指示（`prompt.txt`）と、AIが使った道具の順番が出る。
3. 原因を利用者に伝え、直す。直すのは利用者の承認を得てからにする。
4. 直したものに合わせて続ける。
   - YAMLの外（段が呼ぶスクリプト、リポジトリのファイル、環境）を直したとき：`resume <run-id>`で止まった段から再開する。完了した段は再実行されない。
   - YAMLを直したとき：`run <yaml>`で新しく始める。`resume`と`approve`は実行を始めたときのYAMLの写しで続けるので、YAMLの変更は1文字でも反映されない（食い違うと注意が出る）。

`status`の状態が`running（止まっています。resume で再開）`なら、ランナーが強制終了で止まっている。`resume`で再開する。前の段のプロセスがまだ動いていると`resume`は断り、止め方（`kill -TERM -<pgid>`か`lsof <child.lock>`）を出すので、利用者に確かめてから止める。

`resume`は止まった段を最初からやり直す。外部に何かをした直後に止まった段は、`resume`でもう一度それをする。再開する前に、その段が外部に何をしたかをログで確かめる。ほかのプロセスが進めている最中の実行には、`resume`も`approve`もできない。

Ctrl-Cを1回押すと、動いている段を止めて`cancelled`を保存する。2回押すと、保存を待たずにすぐ終わる。

## 記録

```text
.stateworkflow/runs/<run-id>/
  workflow.yaml   実行を始めたときのYAMLの写し
  state.json      実行と各段の状態
  events.jsonl    出来事を起きた順に1行ずつ
  summary.md      各段の要約
  lock            1つの実行を1つのプロセスだけが進めるためのロック
  steps/<id>/<attempt>/
    command.sh    script段：実行したコマンド
    prompt.txt    agent段：渡した指示
    output.log    各行に時刻を付けた出力
    stream.jsonl  agent段：claude -pの出力の全文
    result.json   agent段：最後の結果
    child.lock    段のプロセスが動いているあいだ持たれるロック
```

段の状態は`pending`・`running`・`success`・`failure`・`skipped`・`waiting`・`cancelled`のどれかである。
