# stateworkflow 仕様

運用作業の手順を、AIではなく外部のCLI（ランナー）が進める。ランナーはYAMLに並んだ段を上から順に実行し、AIが要る段だけ`claude -p`（または`agent.command`に書いたCLI）を呼ぶ。次にどの段へ進むかは、ランナーがコードで決める。

この文書は保守する人向けである。配布するスキルのフォルダ（`skills/stateworkflow/`）には入れない。

## 置き場所

| パス | 中身 |
|---|---|
| `skills/stateworkflow/SKILL.md` | スキルの本文。YAMLを書く・直す、`run.ts`で実行・再開・確認する案内 |
| `skills/stateworkflow/scripts/run.ts` | ランナー。外部依存なしのBunのTypeScript |
| `tests/` | ランナーのテスト。`bun test tests`。`tests/cli`はランナーを本物のプロセスで動かして仕様の約束を確かめ、`tests/unit`は純粋な関数をランダムな入力で確かめる。`tests/support`は両方の道具 |
| `verification/` | 形式検証。`bun run verify` |
| `package.json`・`tsconfig.json` | 開発用。型チェックの`typescript`と`@types/bun`だけを持つ。配布するスキルは使わない |
| `.claude-plugin/plugin.json` | リポジトリをプラグインとして読み込むための定義 |

## コマンド

```text
bun run.ts run <yaml> [--dry-run] [--runs-dir <dir>]
bun run.ts resume <run-id> [--runs-dir <dir>]
bun run.ts approve <run-id> [--runs-dir <dir>]
bun run.ts status [--runs-dir <dir>]
bun run.ts logs <run-id> [<step-id>] [--runs-dir <dir>]
```

| 終了コード | 意味 |
|---|---|
| 0 | 最後の段まで`success`か`skipped`で終わった |
| 1 | 段が失敗して止まった、または中断された |
| 2 | YAMLの誤り、コマンドの使い方の誤り |
| 3 | `gate`で承認待ちになって止まった |

`--runs-dir`の既定は、`run.ts`を実行したフォルダの`.stateworkflow/runs/`。利用者は`.stateworkflow/`を`.gitignore`に入れる。

## YAML

```yaml
name: weekly-dependency-update   # 必須。英小文字・数字・ハイフン
steps:
  - id: outdated
    script: |
      bun scripts/list-outdated.ts > outdated.txt
      echo "has_any=$([ -s outdated.txt ] && echo true || echo false)" >> "$STATEWORKFLOW_OUTPUT"
  - id: update
    when: "{{outdated.outputs.has_any}}"
    agent:
      prompt: "outdated.txt にある依存を上げ、テストを通す"
      allowed_tools: [Read, Edit, Bash]
      max_budget_usd: 2
  - id: test
    script: bun test
    on_fail: update
    max_retries: 2
  - id: risky
    agent:
      prompt: 差分にメジャーバージョンの更新が含まれるか判定する
      schema: { type: object, properties: { major: { type: boolean } }, required: [major] }
  - id: approve
    when: "{{risky.major}}"
    gate: メジャー更新を含みます。PRを開いてよいですか？
  - id: pr
    script: gh pr create --title "$TITLE" --fill
    env:
      TITLE: "依存の更新（メジャー更新: {{risky.major}}）"
```

### 段

各段は`script`・`agent`・`gate`・`parallel`のどれか1つを持つ。

| 段 | 項目 | 意味 |
|---|---|---|
| 共通 | `id` | 必須。英小文字・数字・ハイフン・アンダースコア。`parallel`の中の段も含めて重複は不可 |
| 共通 | `when` | 真なら実行し、偽なら飛ばす。下の「whenの式」 |
| 共通 | `on_fail` | 失敗したときに戻る段の`id`。その段自身か、前の段に限る。`parallel`の中の段は戻り先にできない |
| 共通 | `max_retries` | `on_fail`で戻る回数の上限。`on_fail`を書くなら必須。1以上の整数 |
| 共通 | `retry_wait_seconds` | `on_fail`で戻る前に待つ秒数。正の数で3600以下。`on_fail`と一緒にだけ書ける |
| 共通 | `retry_backoff` | 待つ時間の倍率。1以上10以下、省くと1。`retry_wait_seconds`と一緒にだけ書ける。n回目に戻るときは`retry_wait_seconds × retry_backoff^(n−1)`秒で、3600秒を超えたら3600秒にする |
| `script`・`agent` | `timeout_minutes` | 段の時間の上限（分）。正の数で10080（7日）以下。省くと60。`setTimeout`が約24.8日を超えるとすぐに発火するので上限を置く |
| `script` | （本体） | シェルのコマンド。`{{...}}`は書けない |
| `script` | `env` | コマンドに渡す環境変数。値に`{{...}}`を書ける。名前は`[A-Za-z_][A-Za-z0-9_]*`。bashや動的リンカが値をコードやコードの在りかとして読む変数（`BASH_ENV`・`ENV`・`SHELLOPTS`・`BASHOPTS`・`PS4`・`PROMPT_COMMAND`・`IFS`・`CDPATH`・`GLOBIGNORE`・`BASH_XTRACEFD`・`PATH`・`LD_*`・`DYLD_*`・`BASH_FUNC_*`）と`STATEWORKFLOW_*`は書けない。`{{...}}`を含む値は、処理系やよく使う道具が起動の設定やコードとして読む変数（`NODE_*`・`PYTHON*`・`GIT_*`などの系統、名前が`OPTIONS`・`OPTS`・`FLAGS`・`PATH`・`LIB`・`PRELOAD`・`RC`などで終わるもの、`EDITOR`・`PAGER`・`HOME`など）に渡せない。固定の値なら書ける |
| `agent` | `prompt` | 必須。AIに標準入力で渡す指示。`{{...}}`を書ける |
| `agent` | `command` | claude以外のAIのCLIを呼ぶシェルの文字列。下の「claude以外のAI」 |
| `agent` | `allowed_tools` | 使ってよい道具の配列（`Bash(bun test:*)`の形も書ける）。`--allowedTools`に渡し、括弧の前の名前を`--tools`にも渡す。書いていない道具はAIから見えない。`[]`なら道具を使わせない |
| `agent` | `permission_mode` | `--permission-mode`。省くと`dontAsk`（許可していない操作はすべて拒否）。利用者の普段の権限モードは引き継がない |
| `agent` | `model` | `--model` |
| `agent` | `max_budget_usd` | `--max-budget-usd` |
| `agent` | `schema` | `--json-schema`に渡すJSON Schema。出力が合わなければ失敗 |
| `gate` | （本体） | 人に見せる確認の文。`{{...}}`を書ける |
| `parallel` | （本体） | 同時に動かす段の配列。下の「並列」 |

### whenの式

`when`は、YAMLを読むときに式の木にし、実行のときに参照の値を葉として当てはめる。値を式として読み直さないので、前の段の値（AIの文章を含む）が式の形を変えることはない。`eval`は使わない。

- 値：`{{参照}}`、`'文字列'`（`\`で逃がす）、数（`-?\d+(\.\d+)?`）、`true`・`false`・`null`。
- 演算子：強い順に`!`、`<`・`<=`・`>`・`>=`、`==`・`!=`、`&&`、`||`。かっこで変えられる。
- `==`・`!=`は型が同じときだけ比べ、型が違えば段を失敗にする（`true`と`'true'`も）。配列とオブジェクトは比べられない。
- `<`などは数どうしで比べる。文字の値は`-?\d+(\.\d+)?`の形なら数として読み、ほかは失敗。
- `!`・`&&`・`||`は真偽値か、文字の`'true'`・`'false'`を受け取る。ほかは失敗。`&&`と`||`は左だけで決まれば右を評価しない（右の参照の値が無くても失敗しない）。
- 参照1つだけの`when`（`"{{x}}"`）は、値の前後の空白を除いて`true`か`false`でなければ失敗する。
- 式の書き方と参照先の誤りは実行前の検証で、型の誤りは実行のときに分かる。

### claude以外のAI

`agent.command`は、`script`と同じく`bash --noprofile --norc -eo pipefail -c <command>`で動かす。

- `{{...}}`は書けない。前の段の値は`prompt`（標準入力）だけに入る。
- 標準出力が`{{id.output}}`になる。終了コード0で`success`。
- `schema`があれば、一時フォルダに`schema.json`として書き、パスを`STATEWORKFLOW_SCHEMA_FILE`で渡す。段が終わったら消す。標準出力をJSONとして読み、schemaに合わなければ`failure`。
- `allowed_tools`・`permission_mode`・`model`・`max_budget_usd`は誤りにする。権限・モデル・予算はそのCLIの設定と`command`のフラグで決まり、claudeの段の約束（`--strict-mcp-config`、`--setting-sources ""`、`dontAsk`、予算の上限）は効かない。`script`と同じだけ信頼して動かすものである。
- 最初の語（先頭の`VAR=値`を飛ばし、パスは名前だけ）が`claude`なら誤りにする。書き間違いを防ぐためのもので、すり抜け（`env claude`など）は防がない。
- Codexでは`codex exec --ignore-user-config --ephemeral --sandbox read-only --output-schema "$STATEWORKFLOW_SCHEMA_FILE" -`で、標準出力に最後の返事のJSONだけが出ることを本物で確かめた。`--ignore-user-config`を付けないと、利用者の設定にあるモデルが使えず失敗した。

### 並列

`parallel`のまとまりは、中の段を同時に動かす。

- 中に置けるのは`script`と、`command`の無い`agent`だけ。`gate`・入れ子の`parallel`・`command`の`agent`は誤り。
- 中の`agent`は`allowed_tools`を`Read`・`Glob`・`Grep`だけで書く（省くのも誤り）。2つのAIが同じファイルを同時に直すとぶつかるため。YAMLを読むだけで確かめられる。
- 中の段に書けるのは`id`・`when`・本体・`env`・`timeout_minutes`。`on_fail`・`max_retries`・`retry_wait_seconds`・`retry_backoff`はまとまりにだけ書ける。まとまりには`timeout_minutes`を書けない。
- 中の段どうしは参照できない。後の段は中の段を`id`で参照できる。まとまりの`id`は参照できない。


### 前の段の結果の参照

| 書き方 | 値 |
|---|---|
| `{{id.stdout}}` | `script`段の標準出力。末尾の改行は除く |
| `{{id.outputs.<key>}}` | `script`段が`$STATEWORKFLOW_OUTPUT`に書いた値 |
| `{{id.output}}` | `agent`段の返事の文章（`claude -p`の`result`） |
| `{{id.<field>}}` | `schema`のある`agent`段のJSONの項目。`a.b`で入れ子をたどる |

- 書ける場所は、`when`、`env`の値、`agent.prompt`、`gate`の文。
- 値が文字列でなければJSONにして埋め込む（`true`、`3`、`{"a":1}`）。
- 実行の前に、参照先の段がその段より前にあるかを確かめる。
- 実行の時点で値が無ければ（段が飛ばされた、項目が無い）、その段を実行せずに失敗にする。

### 戻した理由の参照

| 書き方 | 値 |
|---|---|
| `{{failure:id.output}}` | `id`が`on_fail`で戻したときの出力の最後の20,000文字。`script`は標準出力と標準エラーの行をランナーが読んだ順に（`::add-mask::`の行は除く）、`agent`は`structured_output`のJSON、無ければ`result`、`result`の行が無ければ途中の発言。時間切れでも残す。`parallel`は失敗した中の段の出力 |
| `{{failure:id.error}}` | 戻した理由（段の`error`） |
| `{{failure:id.count}}` | `id`が戻した回数（数） |

- `id`の`on_fail`で戻る範囲（戻り先から`id`の前まで）の段にだけ書ける。実行前の検証で確かめる。`failure:`は`id`に使えない文字を含むので、段の`id`とぶつからない。
- 戻すときに、戻す段の状態の`failure`に保存する（戻る予定と同じ保存）。その段が`success`になったら消す。まだ戻していないときと消したあとは、`output`と`error`は空の文字、`count`は0。
- `state.json`には元の値で残り、ログ（`prompt.txt`など）には伏せて書く。

## 実行前の検証

実行を始める前にYAML全体を確かめ、誤りがあれば1段も動かさずに終了コード2で終わる。

`run --dry-run`（ドライラン）は同じ検証だけをして、段の並び（種類、条件、AIの道具と予算、`command`なら「権限はそのCLIの設定に従う」、時間の上限、戻り先と待ち方、gateの文、`parallel`の中の段）を出す。段を実行せず、実行の記録も作らない。誤りが無ければ終了コード0、あれば2で終わる。YAMLを書く途中で何度でも確かめるために使う。

- `name`と`steps`がある。`steps`が1段以上ある。
- 各段が`script`・`agent`・`gate`のちょうど1つを持つ。知らない項目が無い。
- `id`が重複していない。
- `{{...}}`の参照先が、その段より前の段である。`{{failure:id.*}}`は、`id`の`on_fail`で戻る範囲の段にある。
- `when`の式が読める。
- `agent.command`に`{{...}}`が無く、最初の語が`claude`でなく、claudeの段の項目と一緒に書かれていない。
- `parallel`の中の段が、上の「並列」の決まりを守る。
- `script`のコマンドに`{{...}}`が無い。`env`に、動くコードを変える変数が無く、`{{...}}`の値を処理系が読む変数に渡していない（前の段の値がコードとして動く道を、`script`の本文と環境変数の両方で塞ぐ）。
  - 保証の範囲：bashと動的リンカの起動、よく知られた処理系と道具の設定の変数には、前の段の値が入らない。それ以外の名前の変数を、呼び出したプログラムがコードとして読むかどうかまでは保証しない。どのプログラムがどの変数を読むかは数えきれないためで、`script`の本文で値をどう使うかは書く側の責任である。
- `on_fail`の戻り先がその段自身か前の段で、`max_retries`がある。`retry_wait_seconds`と`retry_backoff`が範囲の中で、それぞれ`on_fail`・`retry_wait_seconds`と一緒に書かれている。`timeout_minutes`は`script`と`agent`にだけ書け、正の数で10080以下である。
- `agent.schema`がオブジェクトで、ランナーが確かめられる書き方（`type`・`enum`・`required`・`properties`・`additionalProperties`の真偽値・`items`、説明の`description`・`title`・`$schema`）だけを使っている。`properties`と`items`の中も同じ。`enum`の中身は文字列・有限の数・真偽値・`null`に限り、`===`で比べる（`.nan`などはJSONにするとclaudeへ送るschemaと形が変わるため）。ほかの書き方を黙って無視すると、確かめたつもりになるので誤りにする。外部の検証ライブラリ（ajvなど）は、配布するスキルに依存を持ち込まないために使わない。

## 実行

- 段は上から順に1つずつ実行する。段の状態の移り方は、`run.ts`の「移り方」の節の純粋な関数（`beginAttempt`・`skipStep`・`decide`・`settle`・`applyRetry`・`finishRetry`・`approveGate`・`retryWaitMs`）にまとめる。保存・子プロセス・待ち時間は`execute`・`attempt`・`runParallel`が受け持つ。
- 状態の保存は`Run.commit()`だけを通る。1つの移り変わりにつき1回呼び、出来事（`events.jsonl`）は保存のあとに書く。保存する場面は、段を始めたとき、`pgid`を書いたとき、段の結果と次にすること（進む位置、戻る予定）を書くとき、戻る予定を行ったとき、待ち終えたとき、承認したとき、実行を終えたとき、伏せる値を足したとき。段を動かす関数は段の状態に直接書かず、結果（`stdout`・`outputs`・`output`・`structured`）を返し、`settle`が書く。
- `script`は、`run.ts`を実行したフォルダで`bash --noprofile --norc -eo pipefail -c <script>`として動かす。終了コード0で`success`。引き継ぐ環境から、bashが起動の時点でコードとして読む変数（`BASH_ENV`・`ENV`・`SHELLOPTS`・`BASHOPTS`・`BASH_FUNC_*`）を外す。
- 段の子プロセスは自分のプロセスグループで動かす。段が終わるとき（成功・失敗・例外のどれでも）、グループに残ったプロセスにSIGTERMを送り、3秒で終わらなければSIGKILLを送る。裏で動かしたプロセスが出力のパイプを持ったまま残り、段が終わらなくなるのを防ぐ。
- `agent`は`claude -p --output-format stream-json --verbose --no-session-persistence --strict-mcp-config --setting-sources ""`に、段の項目に応じたフラグを足して動かす。指示は標準入力で渡す。`--strict-mcp-config`で利用者のMCPサーバーを読み込まない（AIの段にSlackやメールなどの道具を見せず、道具の説明で毎回のトークンが膨らむのも防ぐ）。
- `--setting-sources ""`で、設定ファイル（`~/.claude/settings*.json`、`.claude/settings.json`、`.claude/settings.local.json`）を読み込まない。設定ファイルの`permissions.allow`はYAMLの`allowed_tools`に足されるので、読み込むと、実行する人の設定しだいでYAMLより広く許される（利用者の設定に`Bash(find:*)`があると、`allowed_tools: [Bash(bun test:*)]`の段で`find . -delete`が通ることを本物で確かめた）。許可はYAMLだけで決める。設定ファイルのフック、`enabledPlugins`で入れたプラグイン、`model`・`env`・`apiKeyHelper`も読み込まれない。ログインはOAuth（キーチェーン）か環境変数`ANTHROPIC_API_KEY`を使う。`apiKeyHelper`だけでログインしている人は、AIの段が動かない。
- 外せないもの：CLAUDE.md（プロジェクトのものは読まれることを確かめた）、組織が管理する設定とプラグイン、Claude Codeが読み取りだけと判断したコマンド（`ls`や`-delete`の無い`find`など）を許可なしで通す振る舞い。毎回新しいセッションである。最後の`result`の行を読み、終了コードが0、`is_error`が偽、`schema`があれば`structured_output`がschemaに合う、のすべてを満たせば`success`。
- 呼ぶ`claude`の実行ファイルは、環境変数`STATEWORKFLOW_CLAUDE`で差し替えられる（テスト用）。
- `parallel`は、`success`・`skipped`でない中の段を一斉に始める（どれも同期の処理だけで起動まで進むので、ふつうは1つ目が終わる前に全部が起動する）。全部が`success`か`skipped`なら`success`。1つが`failure`になったら、まとまりを`failure`として保存してから、ほかの中の段を止める（グループにSIGTERM、3秒後にSIGKILL）。止めた段は`cancelled`になる。`when`の評価の誤りのように起動の前に失敗した段があれば、それより後の中の段は始めず、`pending`のまま残す（戻ると決めたあとに中の段を動かさないため）。まとまりの`error`は「<id> が失敗しました: <理由>」。
- 動いている子は段の`id`ごとに覚え、中の段ごとに`child.lock`と`pgid`を持つ。
- 端末の行（`[start] <id>`など）とログのフォルダは、中の段ごとに出る。
- 中の段が`::add-mask::`で伏せた値は、ランナーがその行を読んだあとに書く、すべての段のログで伏せる。それより前にほかの段が書いた行は伏せられない（`logs`で出すときには伏せる）。
- `gate`は、標準入力と標準エラーが端末ならy/Nを聞いて待つ。yで`success`、それ以外で`failure`。端末でなければ待たずに`waiting`で止まり、終了コード3で終わる。`approve`で`success`にして保存し、`approved`を記録してから、続きを実行する。

### 失敗と`on_fail`

- `failure`になった段に`on_fail`があり、戻った回数が`max_retries`未満なら、戻り先から失敗した段までを未実行に戻し、戻り先から実行し直す。
- 戻ると決めたら、失敗した段の結果と同じ保存で、戻った回数、戻した理由（`failure`）、戻る予定（`state.next`。`from`・`to`と、待つなら`wait_until`）を書く。`parallel`では、中の段が失敗した時点で、その段の結果とまとまりの失敗・戻る予定を同じ保存で書き、それからほかの中の段を止める。
- `execute`は、ループの頭で`state.next`があれば、戻り先から`from`までを未実行に戻して位置を`to`へ移し（`applyRetry`）、保存する。`wait_until`まで待ち、待ち終えたら`state.next`を消して保存する。`applyRetry`は何度行っても同じ結果になるので、どこで落ちても`resume`は同じ順に行う。ほかの中の段がまだ動いていれば、`resume`は断る（下の「再開」）。
- 待っている途中のCtrl-Cではすぐに`cancelled`で止まり、`state.next`を残す。`resume`は残りの時間だけ待つ。`retry`の出来事に`wait_seconds`を入れる。
- 戻る範囲に`parallel`があれば、中の段の前の回の結果（`stdout`・`outputs`・`output`・`structured`・`error`）を消し、`pending`に戻す。試行の回数は残す（ログのフォルダが重ならないように）。
- `on_fail`が無い、または上限に達したら、実行を`failure`で止める。
- 段が`timeout_minutes`（省くと60分）を超えたら、子のグループにSIGTERMを送り、3秒で終わらなければSIGKILLを送る。段は`failure`になり、理由は「N分で時間切れになりました」。`step_finished`に`timed_out: true`を入れる。`on_fail`があれば、ほかの失敗と同じく戻る。
- `on_fail`で戻るとき、戻り先から失敗した段の前までを、`gate`も含めて`pending`に戻す。前の段をやり直したなら、その結果をもう一度人に確かめてもらうため。
- Ctrl-C（SIGINT）を受けたら、動いているすべての子プロセスのグループにSIGINTを送り、3秒後にSIGTERM、6秒後にSIGKILLを送る。bashが先に終わっても、残った子にSIGTERMを送るのは、SIGINTを送ってから3秒後である（子が後始末をする時間を残す）。その段（端末で入力を待っている`gate`も含む）を`cancelled`にし、実行を`cancelled`で保存して終了コード1で終わる。段と段の間で受けたときは、次の段を始めずに止める。2回目のCtrl-Cでは、子のグループにSIGKILLを送ってすぐに終了コード130で終わる。このとき状態は`running`のまま残る。

### 再開

`run`・`resume`・`approve`は、実行のフォルダの`lock`にOSのファイルロック（`flock`の排他ロック。`bun:ffi`でlibcを呼ぶ）をかけてから状態を読み、終わるまで持つ。取れなければ1秒待ち、それでも取れなければ終了コード2で断る。ロックはプロセスが終わるとOSが外すので、強制終了のあとに取り直す処理は無い。子プロセスはロックを引き継がない。`lock`の中身は、最後に持ったプロセスのpid（表示用）。`status`は、`running`なのにロックを誰も持っていない実行を「止まっています」と出す。

段の子プロセスを起動したら、そのプロセスグループを段の状態（`pgid`）に保存し、段が終わってグループが消えたのを確かめてから消す。保存や読み取りが例外で失敗しても、グループを止めてから段を失敗にする。止まらなければ`pgid`を残す。ランナーが`kill -9`などで後始末できずに死ぬと、子は動き続ける。`resume`と`approve`は、`pgid`のグループがまだ動いていれば終了コード2で断り、止め方（`kill -TERM -<pgid>`）を出す。同じ段を二重に動かさないためで、別のプロセスを止めてしまうおそれがあるので、ランナーからは止めない。

`pgid`は子を起動したあとでしか保存できないので、その間にランナーが死ぬと残らない。これを補うため、段の子を起動する前に、試行のフォルダの`child.lock`に`flock`の排他ロックをかけ、子にfd 3として引き継がせる（ランナーの分は起動の直後に閉じる）。ロックは、fd 3を持つプロセスが1つでも生きていれば外れない。`resume`と`approve`は、`running`の段の`child.lock`が持たれていれば、`pgid`が無くても終了コード2で断り、`lsof <child.lock>`で持ち主が分かることを出す。段のスクリプトがfd 3を閉じたり付け替えたりすると、この確かめは`pgid`を保存する前に死んだときだけ効かなくなる。

`resume`は、止まった段を最初からやり直す。段が外部に何かをした（PRを作った、リリースした）あとで、成功を保存する前に止まると、`resume`でもう一度それをする。ランナーは「段の中身が一度だけ起きる」ことは保証しない。二重に動かさないのは、同じ段のプロセスが同時に2つ動くことだけである。外部に何かをする段は、もう一度動いても困らないように書く（すでにあれば何もしない、など）。

`resume`と`approve`の確かめ（`pgid`と`child.lock`）は、`parallel`の中の段を含むすべての段について行う。中の段が1つでも動いていれば断る。

`resume <run-id>`は、保存したYAMLの写しを使って、止まった段から実行する。元のYAML（`state.json`の`workflow_path`）の中身が写しと違えば、注意を出し、`workflow_changed`の出来事を記録する。写しで続けるのは、途中で段の並びが変わると、記録と合わなくなるため。`success`と`skipped`の段は実行しない。止まった段（`failure`・`cancelled`）は回数を1つ進めてやり直す。`waiting`の段で`resume`したときは、`gate`をもう一度評価する。`state.next`があれば、止まった段からではなく、戻る予定から続ける。`parallel`のまとまりでは、`success`と`skipped`の中の段を残し、それ以外だけを動かす。

形式検証：`verification/StepLaunch.tla`は、`parallel`の中の段を2つ持つまとまりと`on_fail`の戻り先で、起動・保存・強制終了・再開のすべての順序を調べ、「同じ段のプロセスが同時に2つ動かない」「戻れる失敗のあと、戻り先より先に失敗した段をやり直さない」「戻ると決めたら、待ち終える前に戻り先を動かさない」を確かめる（`bun run verify`）。移り方の関数は`tests/unit/transitions.test.ts`が、ランダムなワークフローと成功・失敗の並びで確かめる。

## 記録

```text
.stateworkflow/runs/<run-id>/
  workflow.yaml        実行を始めたときのYAMLの写し
  state.json           実行と各段の状態
  lock                 flockをかけるファイル。中身は最後に持ったプロセスのpid
  events.jsonl         出来事を起きた順に1行ずつ
  summary.md           各段が$STATEWORKFLOW_STEP_SUMMARYに書いたMarkdownをまとめたもの
  steps/<id>/<attempt>/
    command.sh         script段とcommandのagent段：実行したコマンド
    prompt.txt         agent段：渡した指示（置き換え後）
    output.log         各行に時刻を付けた出力（stdoutとstderr）
    stream.jsonl       agent段：claude -pの出力の全文（道具の呼び出しを含む）
    result.json        agent段：最後のresultの行
    child.lock         段の子に引き継がせるflockのファイル（中身は空）
```

- `run-id`は`YYYYMMDD-HHMMSS-<name>`。同じ秒に同じ名前の実行があれば`-2`、`-3`…を付ける。実行のフォルダは、作るのに成功したプロセスだけが持つ（同時の`run`が同じフォルダを使わない）。ロックを取ってから中のファイルを作る。
- 実行の状態は`running`・`success`・`failure`・`waiting`・`cancelled`。段の状態は`pending`・`running`・`success`・`failure`・`skipped`・`waiting`・`cancelled`。
- `events.jsonl`の各行は`{ "time", "event", "step", "attempt", ... }`。`event`は`run_started`・`step_started`・`step_finished`・`step_skipped`・`retry`・`waiting`・`approved`・`run_resumed`・`workflow_changed`・`run_finished`。`parallel`の中の段も、それぞれ`step_started`と`step_finished`を出す。`step_finished`には`status`、`duration_ms`、`exit_code`、agent段なら`cost_usd`、時間切れなら`timed_out`を入れる。
- 段には環境変数`STATEWORKFLOW_OUTPUT`と`STATEWORKFLOW_STEP_SUMMARY`でファイルのパスを渡す。`OUTPUT`は`key=value`の行と、GitHub Actionsと同じ`key<<EOF`〜`EOF`の複数行の形を読む。
- 標準出力に`::add-mask::<値>`の行が出たら、その値を以後のログで`***`にする。`env`のうち名前に`TOKEN`・`SECRET`・`KEY`・`PASSWORD`を含むものの値も伏せる。複数行の値は、値全体と各行を伏せる。値がJSONの形で埋め込まれたもの（`"`などに逃がしたもの）も伏せる。
- 秘密の値は、登録した時点で`state.json`に保存する（段の途中でも`logs`が伏せられ、ランナーが強制終了しても残る）。
- 段が`$STATEWORKFLOW_OUTPUT`と`$STATEWORKFLOW_STEP_SUMMARY`に書くファイルは、伏せる前の値を含むので、実行の記録のフォルダではなく一時フォルダに置き、段が終わったら消す。
- 伏せるのは、記録と端末に出すものすべて（`output.log`・`stream.jsonl`・`result.json`・`events.jsonl`・`summary.md`・`command.sh`・`prompt.txt`・端末への出力・`status`・`logs`）。JSONの記録は、文字列にする前に、中の文字列の値、キー、文字列にすると秘密の値を含む数と真偽値（秘密の値が`1234`なら`51234`も）を伏せる。伏せた数と真偽値は、`"5***"`のような文字列になる（文字列にしてから伏せると、逃がした値を見落とし、短い値がJSONの記号を潰す）。`status`と`logs`は、出すときに、その時点のすべての伏せる値でもう一度伏せる。`state.json`には後の段で使うために元の値が残る。`workflow.yaml`と`command.sh`は書いた人のYAMLの写しなので、YAMLに直接書いた値はそのまま残る。登録より前に出力した行は伏せずに書くが、`logs`で出すときには伏せる。
- 端末には、段の開始と結果を1行ずつ標準エラーに出す。

## 最初は作らないもの

サブワークフロー、ファイルを直すAIの段の並列とworktreeでの隔離、段どうしの依存で並べる形（`needs:`）、リストの要素ごとに段をくり返す形（Step FunctionsのMap）、`parallel`の中の`gate`、人が理由を書き込める`gate`、「1つでも成功すれば続ける」などの並列の失敗の扱いの選択、`::group::`や`::error::`などの注釈、ログの自動削除、外部への通知。
