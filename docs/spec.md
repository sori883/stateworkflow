# stateworkflow 仕様

運用作業の手順を、AIではなく外部のCLI（ランナー）が進める。ランナーはYAMLに並んだ段を上から順に実行し、AIが要る段だけ`claude -p`を呼ぶ。次にどの段へ進むかは、ランナーがコードで決める。

この文書は保守する人向けである。配布するスキルのフォルダ（`skills/stateworkflow/`）には入れない。

## 置き場所

| パス | 中身 |
|---|---|
| `skills/stateworkflow/SKILL.md` | スキルの本文。YAMLを書く・直す、`run.ts`で実行・再開・確認する案内 |
| `skills/stateworkflow/scripts/run.ts` | ランナー。外部依存なしのBunのTypeScript |
| `tests/` | ランナーのテスト。`bun test tests` |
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

各段は`script`・`agent`・`gate`のどれか1つを持つ。

| 段 | 項目 | 意味 |
|---|---|---|
| 共通 | `id` | 必須。英小文字・数字・ハイフン・アンダースコア。重複は不可 |
| 共通 | `when` | 置き換えた結果が`true`なら実行、`false`なら飛ばす。それ以外なら失敗 |
| 共通 | `on_fail` | 失敗したときに戻る段の`id`。その段自身か、前の段に限る |
| 共通 | `max_retries` | `on_fail`で戻る回数の上限。`on_fail`を書くなら必須。1以上の整数 |
| `script`・`agent` | `timeout_minutes` | 段の時間の上限（分）。正の数で10080（7日）以下。省くと60。`setTimeout`が約24.8日を超えるとすぐに発火するので上限を置く |
| `script` | （本体） | シェルのコマンド。`{{...}}`は書けない |
| `script` | `env` | コマンドに渡す環境変数。値に`{{...}}`を書ける。名前は`[A-Za-z_][A-Za-z0-9_]*`。bashや動的リンカが値をコードやコードの在りかとして読む変数（`BASH_ENV`・`ENV`・`SHELLOPTS`・`BASHOPTS`・`PS4`・`PROMPT_COMMAND`・`IFS`・`CDPATH`・`GLOBIGNORE`・`BASH_XTRACEFD`・`PATH`・`LD_*`・`DYLD_*`・`BASH_FUNC_*`）と`STATEWORKFLOW_*`は書けない。`{{...}}`を含む値は、処理系やよく使う道具が起動の設定やコードとして読む変数（`NODE_*`・`PYTHON*`・`GIT_*`などの系統、名前が`OPTIONS`・`OPTS`・`FLAGS`・`PATH`・`LIB`・`PRELOAD`・`RC`などで終わるもの、`EDITOR`・`PAGER`・`HOME`など）に渡せない。固定の値なら書ける |
| `agent` | `prompt` | 必須。`claude -p`に渡す指示。`{{...}}`を書ける |
| `agent` | `allowed_tools` | 使ってよい道具の配列（`Bash(bun test:*)`の形も書ける）。`--allowedTools`に渡し、括弧の前の名前を`--tools`にも渡す。書いていない道具はAIから見えない。`[]`なら道具を使わせない |
| `agent` | `permission_mode` | `--permission-mode`。省くと`dontAsk`（許可していない操作はすべて拒否）。利用者の普段の権限モードは引き継がない |
| `agent` | `model` | `--model` |
| `agent` | `max_budget_usd` | `--max-budget-usd` |
| `agent` | `schema` | `--json-schema`に渡すJSON Schema。出力が合わなければ失敗 |
| `gate` | （本体） | 人に見せる確認の文。`{{...}}`を書ける |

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

## 実行前の検証

実行を始める前にYAML全体を確かめ、誤りがあれば1段も動かさずに終了コード2で終わる。

`run --dry-run`（ドライラン）は同じ検証だけをして、段の並び（種類、条件、AIの道具と予算、時間の上限、戻り先、gateの文）を出す。段を実行せず、実行の記録も作らない。誤りが無ければ終了コード0、あれば2で終わる。YAMLを書く途中で何度でも確かめるために使う。

- `name`と`steps`がある。`steps`が1段以上ある。
- 各段が`script`・`agent`・`gate`のちょうど1つを持つ。知らない項目が無い。
- `id`が重複していない。
- `{{...}}`の参照先が、その段より前の段である。
- `script`のコマンドに`{{...}}`が無い。`env`に、動くコードを変える変数が無く、`{{...}}`の値を処理系が読む変数に渡していない（前の段の値がコードとして動く道を、`script`の本文と環境変数の両方で塞ぐ）。
  - 保証の範囲：bashと動的リンカの起動、よく知られた処理系と道具の設定の変数には、前の段の値が入らない。それ以外の名前の変数を、呼び出したプログラムがコードとして読むかどうかまでは保証しない。どのプログラムがどの変数を読むかは数えきれないためで、`script`の本文で値をどう使うかは書く側の責任である。
- `on_fail`の戻り先がその段自身か前の段で、`max_retries`がある。`timeout_minutes`は`script`と`agent`にだけ書け、正の数で10080以下である。
- `agent.schema`がオブジェクトで、ランナーが確かめられる書き方（`type`・`enum`・`required`・`properties`・`additionalProperties`の真偽値・`items`、説明の`description`・`title`・`$schema`）だけを使っている。`properties`と`items`の中も同じ。`enum`の中身は文字列・有限の数・真偽値・`null`に限り、`===`で比べる（`.nan`などはJSONにするとclaudeへ送るschemaと形が変わるため）。ほかの書き方を黙って無視すると、確かめたつもりになるので誤りにする。外部の検証ライブラリ（ajvなど）は、配布するスキルに依存を持ち込まないために使わない。

## 実行

- 段は上から順に1つずつ実行する。
- `script`は、`run.ts`を実行したフォルダで`bash --noprofile --norc -eo pipefail -c <script>`として動かす。終了コード0で`success`。引き継ぐ環境から、bashが起動の時点でコードとして読む変数（`BASH_ENV`・`ENV`・`SHELLOPTS`・`BASHOPTS`・`BASH_FUNC_*`）を外す。
- 段の子プロセスは自分のプロセスグループで動かす。段が終わるとき（成功・失敗・例外のどれでも）、グループに残ったプロセスにSIGTERMを送り、3秒で終わらなければSIGKILLを送る。裏で動かしたプロセスが出力のパイプを持ったまま残り、段が終わらなくなるのを防ぐ。
- `agent`は`claude -p --output-format stream-json --verbose --no-session-persistence --strict-mcp-config --setting-sources ""`に、段の項目に応じたフラグを足して動かす。指示は標準入力で渡す。`--strict-mcp-config`で利用者のMCPサーバーを読み込まない（AIの段にSlackやメールなどの道具を見せず、道具の説明で毎回のトークンが膨らむのも防ぐ）。
- `--setting-sources ""`で、設定ファイル（`~/.claude/settings*.json`、`.claude/settings.json`、`.claude/settings.local.json`）を読み込まない。設定ファイルの`permissions.allow`はYAMLの`allowed_tools`に足されるので、読み込むと、実行する人の設定しだいでYAMLより広く許される（利用者の設定に`Bash(find:*)`があると、`allowed_tools: [Bash(bun test:*)]`の段で`find . -delete`が通ることを本物で確かめた）。許可はYAMLだけで決める。設定ファイルのフック、`enabledPlugins`で入れたプラグイン、`model`・`env`・`apiKeyHelper`も読み込まれない。ログインはOAuth（キーチェーン）か環境変数`ANTHROPIC_API_KEY`を使う。`apiKeyHelper`だけでログインしている人は、AIの段が動かない。
- 外せないもの：CLAUDE.md（プロジェクトのものは読まれることを確かめた）、組織が管理する設定とプラグイン、Claude Codeが読み取りだけと判断したコマンド（`ls`や`-delete`の無い`find`など）を許可なしで通す振る舞い。毎回新しいセッションである。最後の`result`の行を読み、終了コードが0、`is_error`が偽、`schema`があれば`structured_output`がschemaに合う、のすべてを満たせば`success`。
- 呼ぶ`claude`の実行ファイルは、環境変数`STATEWORKFLOW_CLAUDE`で差し替えられる（テスト用）。
- `gate`は、標準入力と標準エラーが端末ならy/Nを聞いて待つ。yで`success`、それ以外で`failure`。端末でなければ待たずに`waiting`で止まり、終了コード3で終わる。`approve`で`success`にし、続きを実行する。

### 失敗と`on_fail`

- `failure`になった段に`on_fail`があり、戻った回数が`max_retries`未満なら、戻り先から失敗した段までを未実行に戻し、戻り先から実行し直す。戻った回数は段ごとに状態に保存する。
- `on_fail`が無い、または上限に達したら、実行を`failure`で止める。
- 段が`timeout_minutes`（省くと60分）を超えたら、子のグループにSIGTERMを送り、3秒で終わらなければSIGKILLを送る。段は`failure`になり、理由は「N分で時間切れになりました」。`step_finished`に`timed_out: true`を入れる。`on_fail`があれば、ほかの失敗と同じく戻る。
- `on_fail`で戻るとき、戻り先から失敗した段の前までを、`gate`も含めて`pending`に戻す。前の段をやり直したなら、その結果をもう一度人に確かめてもらうため。
- Ctrl-C（SIGINT）を受けたら、動いている子プロセスのグループにSIGINTを送り、3秒後にSIGTERM、6秒後にSIGKILLを送る。bashが先に終わっても、残った子にSIGTERMを送るのは、SIGINTを送ってから3秒後である（子が後始末をする時間を残す）。その段（端末で入力を待っている`gate`も含む）を`cancelled`にし、実行を`cancelled`で保存して終了コード1で終わる。段と段の間で受けたときは、次の段を始めずに止める。2回目のCtrl-Cでは、子のグループにSIGKILLを送ってすぐに終了コード130で終わる。このとき状態は`running`のまま残る。

### 再開

`run`・`resume`・`approve`は、実行のフォルダの`lock`にOSのファイルロック（`flock`の排他ロック。`bun:ffi`でlibcを呼ぶ）をかけてから状態を読み、終わるまで持つ。取れなければ1秒待ち、それでも取れなければ終了コード2で断る。ロックはプロセスが終わるとOSが外すので、強制終了のあとに取り直す処理は無い。子プロセスはロックを引き継がない。`lock`の中身は、最後に持ったプロセスのpid（表示用）。`status`は、`running`なのにロックを誰も持っていない実行を「止まっています」と出す。

段の子プロセスを起動したら、そのプロセスグループを段の状態（`pgid`）に保存し、段が終わってグループが消えたのを確かめてから消す。保存や読み取りが例外で失敗しても、グループを止めてから段を失敗にする。止まらなければ`pgid`を残す。ランナーが`kill -9`などで後始末できずに死ぬと、子は動き続ける。`resume`と`approve`は、`pgid`のグループがまだ動いていれば終了コード2で断り、止め方（`kill -TERM -<pgid>`）を出す。同じ段を二重に動かさないためで、別のプロセスを止めてしまうおそれがあるので、ランナーからは止めない。

`pgid`は子を起動したあとでしか保存できないので、その間にランナーが死ぬと残らない。これを補うため、段の子を起動する前に、試行のフォルダの`child.lock`に`flock`の排他ロックをかけ、子にfd 3として引き継がせる（ランナーの分は起動の直後に閉じる）。ロックは、fd 3を持つプロセスが1つでも生きていれば外れない。`resume`と`approve`は、`running`の段の`child.lock`が持たれていれば、`pgid`が無くても終了コード2で断り、`lsof <child.lock>`で持ち主が分かることを出す。段のスクリプトがfd 3を閉じたり付け替えたりすると、この確かめは`pgid`を保存する前に死んだときだけ効かなくなる。

`resume`は、止まった段を最初からやり直す。段が外部に何かをした（PRを作った、リリースした）あとで、成功を保存する前に止まると、`resume`でもう一度それをする。ランナーは「段の中身が一度だけ起きる」ことは保証しない。二重に動かさないのは、同じ段のプロセスが同時に2つ動くことだけである。外部に何かをする段は、もう一度動いても困らないように書く（すでにあれば何もしない、など）。

`resume <run-id>`は、保存したYAMLの写しを使って、止まった段から実行する。元のYAML（`state.json`の`workflow_path`）の中身が写しと違えば、注意を出し、`workflow_changed`の出来事を記録する。写しで続けるのは、途中で段の並びが変わると、記録と合わなくなるため。`success`と`skipped`の段は実行しない。止まった段（`failure`・`cancelled`）は回数を1つ進めてやり直す。`waiting`の段で`resume`したときは、`gate`をもう一度評価する。

## 記録

```text
.stateworkflow/runs/<run-id>/
  workflow.yaml        実行を始めたときのYAMLの写し
  state.json           実行と各段の状態
  lock                 flockをかけるファイル。中身は最後に持ったプロセスのpid
  events.jsonl         出来事を起きた順に1行ずつ
  summary.md           各段が$STATEWORKFLOW_STEP_SUMMARYに書いたMarkdownをまとめたもの
  steps/<id>/<attempt>/
    command.sh         script段：実行したコマンド
    prompt.txt         agent段：渡した指示（置き換え後）
    output.log         各行に時刻を付けた出力（stdoutとstderr）
    stream.jsonl       agent段：claude -pの出力の全文（道具の呼び出しを含む）
    result.json        agent段：最後のresultの行
    child.lock         段の子に引き継がせるflockのファイル（中身は空）
```

- `run-id`は`YYYYMMDD-HHMMSS-<name>`。同じ秒に同じ名前の実行があれば`-2`、`-3`…を付ける。実行のフォルダは、作るのに成功したプロセスだけが持つ（同時の`run`が同じフォルダを使わない）。ロックを取ってから中のファイルを作る。
- 実行の状態は`running`・`success`・`failure`・`waiting`・`cancelled`。段の状態は`pending`・`running`・`success`・`failure`・`skipped`・`waiting`・`cancelled`。
- `events.jsonl`の各行は`{ "time", "event", "step", "attempt", ... }`。`event`は`run_started`・`step_started`・`step_finished`・`step_skipped`・`retry`・`waiting`・`approved`・`run_resumed`・`workflow_changed`・`run_finished`。`step_finished`には`status`、`duration_ms`、`exit_code`、agent段なら`cost_usd`、時間切れなら`timed_out`を入れる。
- 段には環境変数`STATEWORKFLOW_OUTPUT`と`STATEWORKFLOW_STEP_SUMMARY`でファイルのパスを渡す。`OUTPUT`は`key=value`の行と、GitHub Actionsと同じ`key<<EOF`〜`EOF`の複数行の形を読む。
- 標準出力に`::add-mask::<値>`の行が出たら、その値を以後のログで`***`にする。`env`のうち名前に`TOKEN`・`SECRET`・`KEY`・`PASSWORD`を含むものの値も伏せる。複数行の値は、値全体と各行を伏せる。値がJSONの形で埋め込まれたもの（`"`などに逃がしたもの）も伏せる。
- 秘密の値は、登録した時点で`state.json`に保存する（段の途中でも`logs`が伏せられ、ランナーが強制終了しても残る）。
- 段が`$STATEWORKFLOW_OUTPUT`と`$STATEWORKFLOW_STEP_SUMMARY`に書くファイルは、伏せる前の値を含むので、実行の記録のフォルダではなく一時フォルダに置き、段が終わったら消す。
- 伏せるのは、記録と端末に出すものすべて（`output.log`・`stream.jsonl`・`result.json`・`events.jsonl`・`summary.md`・`command.sh`・`prompt.txt`・端末への出力・`status`・`logs`）。JSONの記録は、文字列にする前に、中の文字列の値、キー、文字列にすると秘密の値を含む数と真偽値（秘密の値が`1234`なら`51234`も）を伏せる。伏せた数と真偽値は、`"5***"`のような文字列になる（文字列にしてから伏せると、逃がした値を見落とし、短い値がJSONの記号を潰す）。`status`と`logs`は、出すときに、その時点のすべての伏せる値でもう一度伏せる。`state.json`には後の段で使うために元の値が残る。`workflow.yaml`と`command.sh`は書いた人のYAMLの写しなので、YAMLに直接書いた値はそのまま残る。登録より前に出力した行は伏せずに書くが、`logs`で出すときには伏せる。
- 端末には、段の開始と結果を1行ずつ標準エラーに出す。

## 最初は作らないもの

並列実行、サブワークフロー、worktreeでの隔離、`claude -p`以外のAI、`when`の比較の式、`::group::`や`::error::`などの注釈、ログの自動削除、外部への通知。2〜3回運用してから判断する。
