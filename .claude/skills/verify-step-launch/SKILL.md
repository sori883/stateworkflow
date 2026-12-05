---
name: verify-step-launch
description: stateworkflow のランナーが「同じ段のプロセスを同時に2つ動かさない」「戻れる失敗のあと、落ちても戻り先より先に失敗した段をやり直さない」「落ちても待ち終える前に戻り先を動かさない」ことを、TLA+ のモデル検査で確かめる。skills/stateworkflow/scripts/run.ts の withRun・spawnStep・supervise・execute・attempt・settleStep・runParallel・Run.commit・「移り方」の節の関数（beginAttempt・settle・applyRetry・finishRetry・approveGate）・stopStep・onInterrupt・acquireLock・tryLock・isLocked、または state.json・lock・child.lock・pgid・next・parallel・resume・approve・kill -9 の扱いを変えるとき、変えたあと、そのレビューのときに使う。
---

# 段の起動と再開の形式検証

## 何を確かめるか

**性質1**：同じ段のプロセスグループが同時に2つ動かない（`NoDoubleRun`）。`parallel` の中の段どうしは同時に動いてよく、中の段ごとに確かめる。

**破れたときの損害**：ランナーが `kill -9` などで死んだあと `resume` すると、前の子がまだ動いているのに同じ段をもう一度起動する。デプロイやリリースの段が二重に走る。

**性質2**：戻れる失敗（`on_fail` があり、回数が残っている）が起きたら、ランナーがどこで死んでも、戻り先を動かす前に失敗した段をやり直さない（`RetryNotLost`）。

**破れたときの損害**：「直す段に戻ってからデプロイをやり直す」はずが、`resume` で直す段を通らずにデプロイの段だけがもう一度走る。

**性質3**：`on_fail` で戻ると決めたら、ランナーがどこで死んでも、待ち終える前に戻り先を動かさない（`WaitNotLost`）。

**破れたときの損害**：レート制限などで待つはずの再試行が、`resume` で待たずに走る。

性質2と3は、保存の形で守る。失敗した段の結果と戻る予定（`state.next`）を1回の `run.commit()` で書き、戻る予定は待ち終えるまで消さない。

テストでは、ランナーが死ぬ瞬間を選べないので届かない。モデルは、ランナー3つ（`run` と2回の `resume`）、中に2段を持つ `parallel` のまとまり1つと、その `on_fail` の戻り先、中の段ごとに試行3回まで、戻るのは1回まで、で、手順のすべての順序と、どの手順の間でもランナーが死ぬ場合を調べる。中の段が1つなら、ふつうの段と同じである。

## 実行

```bash
bun run verify
```

中身は `verification/check.sh`。`mise.toml` で固定した Java 21 と TLA+ tools 1.7.4 で、`verification/StepLaunch.tla` を8つの場合で TLC にかける。設定ファイルは置かず、`check.sh` が、今のコードの定数（`current`）と、その定数を1つ変えた表から作る。10秒ほどで終わる。

| 場合 | 変える定数 | 表すもの | 期待 |
|---|---|---|---|
| `current` | なし | 今のコード | 通る |
| `no-inherit` | `InheritLock` | 子に child.lock の fd を渡さない | `NoDoubleRun` が破れる |
| `no-child-lock-check` | `CheckChildLock` | resume が child.lock を見ない | `NoDoubleRun` が破れる |
| `first-member-only` | `CheckEveryMember` | resume がまとまりの最初の段しか見ない | `NoDoubleRun` が破れる |
| `retry-after-members` | `SaveRetryWithFailure` | 戻る予定を、失敗と同じ保存でなく、中の段を待ち終えてから書く | `RetryNotLost` が破れる |
| `start-after-settled` | `SkipAfterSettled` | 中の段が起動の前に失敗し、まとまりの結果を書いたあとも、残りの中の段を始める | `RetryNotLost` が破れる |
| `wait-in-memory` | `KeepNextUntilWaited` | 戻る予定を `applyRetry` で消し、待ちをメモリの中だけで行う | `WaitNotLost` が破れる |
| `drops-fd` | `ScriptMayDropFd` | 今のコードで、スクリプトが fd 3 を閉じる | `NoDoubleRun` が破れる（docs/spec.md に書いた限界） |

`CheckPgid`（resume が保存した pgid のグループを見る）を外した場合は表に無い。スクリプトが fd 3 を保てば child.lock だけで守れて通り、fd 3 を閉じれば pgid を見ても `drops-fd` と同じく破れるので、この性質では違いが出ない。pgid の確認は、fd 3 を閉じたスクリプトについて、pgid を保存したあとの再開で二重起動を防ぎ、破れる場面を起動から保存までの間に狭める。

すべて期待どおりなら `ok` が8行出て終了コード0。違えば `NG` の行と TLC の出力が出る。`VERBOSE=1 bun run verify` ですべての出力が出る。

初めて動かすときは、このリポジトリの `mise.toml` を信頼して道具を入れる（`mise trust` は、このファイルだけを信頼する）。信頼していないと `mise where` で落ち、`ok` も `NG` も出ない。

```bash
mise trust mise.toml
```

```bash
mise install
```

同じ場面を実際のプロセスで確かめるテストもある。モデルと合わせて動かす。

```bash
bun test tests/cli/resume.test.ts tests/cli/parallel.test.ts tests/cli/on-fail.test.ts tests/unit/transitions.test.ts
```

## 結果の読み方

TLC の出力（反例の手順や、通ったときの状態）は、`/koto:statechart` で読む。反例を、最短の手順として平易な言葉で示す。通ったときは状態の移り変わりを図にする。

反例が出たら、本当の不具合かモデルの誤りかを次の順で見分ける。

1. 反例の各手順を、下の対応表でコードの行に置き換える。
2. その順序がコードで起こりうるかを確かめる。JS の同期の処理の間でも `kill -9` は届くので、「同期だから割り込まれない」は理由にならない。
3. 起こりうるなら本当の不具合である。再現できるなら、`tests/cli/resume.test.ts` か `tests/cli/parallel.test.ts` にテストを足してから直す。モデルや性質を弱めて通さない。
4. 起こりえないなら、モデルがコードとずれている。モデルを直し、なぜずれたかを書く。

## モデルとコードの対応

`verification/StepLaunch.tla` の手順と `skills/stateworkflow/scripts/run.ts` の対応：

| モデルの手順 | コード |
|---|---|
| `Acquire` | `withRun` の `acquireLock` と `loadRun`（`cmdRun` も同じ `acquireLock`） |
| `Check` | `withRun` の、`state.steps` のすべての段（中の段を含む）の確認（`signalGroup(st.pgid, 0)` と `isLocked(childLock)`） |
| `Decide` | `execute` のループの頭（`state.next` の有無、`cursor` の段）と、`runParallel` の `todo`（`success`・`skipped` でない中の段） |
| `Start` | `attempt` の `beginAttempt`・`run.commit()` |
| `TakeLock` | `spawnStep` の `tryLock(join(dir, CHILD_LOCK), LOCK_EX)` |
| `Spawn` | `spawnStep` の `Bun.spawn`（`stdio` の4番目が子の fd 3） |
| `CloseLock` | `spawnStep` の `finally` の `closeSync(fd)` |
| `SavePgid` | `supervise` の `st.pgid = proc.pid`・`run.commit()`。中の段は同期の処理だけで起動まで進むので、次の中の段の `Start` はこのあと |
| `FailEarly` | `attempt` で、`beginAttempt` のあと起動の前に失敗する（`whenResult` の誤り）。`settleStep` と `runParallel` の `settleGroup` を1回の `run.commit()` で書き、`runParallel` は `settled` を見て残りの中の段を始めない |
| `Finish` | `supervise` の `finally` で `pgid` を外し、`attempt` の `settleStep` と `run.commit()`。中の段が戻れる失敗なら、`runParallel` の `settleGroup` がまとまりの `settle`（失敗・回数・`state.next`）を同じ `commit` に入れる |
| `GroupDone` | `runParallel` が中の段をすべて待ち終える（`stopStep` で止めた段も） |
| `Apply` | `execute` の `applyRetry`・`run.commit()`。`state.next` は残す |
| `WaitDone` | `execute` が `state.next.wait_until` まで待ち、`finishRetry`・`run.commit()` |
| `RunTarget` | 戻り先の段を動かし、成功を保存して `cursor` を進める |
| `Release` | `withRun` の `finally` の `release()` |
| `Crash` | ランナーが `kill -9` で死ぬ。OS がランナーの持つ `lock` と `child.lock` の fd を閉じる |
| `ChildExit` | 子のプロセスグループが終わる（まとまりの失敗で `stopStep` が止めた場合も含む） |
| `DropFd` | 段のスクリプトが fd 3 を閉じる・付け替える |

定数 `InheritLock`・`CheckChildLock`・`CheckPgid`・`CheckEveryMember`・`SaveRetryWithFailure`・`KeepNextUntilWaited`・`SkipAfterSettled` は、コードの仕組みがあるかどうかを表す。今のコードはすべて `TRUE`。

## 前提と対象外

- `flock` の排他性と、プロセスが死ぬと OS がその fd を閉じることは、OS を信じる。実際の動きは `tests/cli/resume.test.ts` と `tests/cli/parallel.test.ts` の実プロセスのテストで確かめている。
- 段の中身は「子のグループが生きている・終わる」だけにした。script と agent は区別しない（どちらも `spawnStep` を通る）。戻り先の段は、動かすことと成功の保存を1つの手順にした（中の起動は上の性質1と同じ作りなので、性質2・3には要らない）。そのため、戻り先の段の二重起動は性質1の対象外である。
- 待ちは「待ち終えた」という1つの出来事にした。指定の秒数を実際に待つことと、Ctrl-C のあとに残りの時間だけ待つことは、`tests/cli/on-fail.test.ts` で確かめる。待つ期限は時計の時刻（`wait_until`）で持つので、待っている間に時計を変えると待つ長さも変わる。これは確かめていない。
- 状態を変える関数（「移り方」の節）がどう状態を変えるかは、モデルでは抽象した。中身は `tests/unit/transitions.test.ts` が、ランダムなワークフローと成功・失敗の並びで確かめる（終わること、回数の上限、戻る範囲、gate の再承認、失敗の記録）。
- `approve` は扱わない。承認は `approveGate` と `run.commit()` の1回で書き、出来事は `commit` が保存のあとに書く。
- 電源断（書いた `state.json` が消える）は扱わない。
- 段の状態は `pending`・`running`・`success`・`failure` だけを扱う。`cancelled`・`waiting` と、`gate`・Ctrl-C は扱わない（1回目の Ctrl-C は保存してから止まるので、再開の側からは強制終了と同じに見える）。まとまりの失敗で止めた中の段は、`ChildExit` で終わり `Finish` で結果が付く。
- 段の中身が外部に何かをする操作が一度だけ起きることは、ランナーの保証の外である（docs/spec.md「再開」）。
- 通ったのは、上の大きさのモデルについてであって、run.ts 全体についてではない。

## コードが変わったとき

コミット前の変更をレビューするときは、`git diff -- skills/stateworkflow/scripts/run.ts` を読み、下の1から3を行う。

同期コミットは、このファイルを最後に変えたコミットである。そのあとに対象のコードが変わったかは次で分かる。

```bash
git log --oneline "$(git log -1 --format=%H -- .claude/skills/verify-step-launch/SKILL.md)"..HEAD -- skills/stateworkflow/scripts/run.ts
```

1. 出たコミットの差分のうち、上の対応表の関数に触れるものを読む。
2. 手順の順序、保存の位置、確認の条件が変わったなら、`StepLaunch.tla` の対応する手順を同じように変える。コードで分けられる手順は、モデルでも分ける。`check.sh` の `current` は新しいコードを表す。壊した版は「今のコードから仕組みを1つ外したもの」なので、仕組みを足したら、定数を `StepLaunch.tla` と `current` に足し、それを外す行を表に足す。
3. `bun run verify` を実行し、上の「結果の読み方」に従う。
4. 検証やテストで性質が破れ、コードを差し戻すなら、モデルの変更も戻し、「確かめた日」は変えない。
5. モデルがコードを表していると確かめたら、このファイルの下の「確かめた日」を書き換え、コードの変更と同じコミットに入れる。これで同期コミットが進む。確かめていないのに書き換えない。

対応表に無い関数だけが変わったなら、モデルは変えなくてよい。

確かめた日：2026-12-06（保存を run.commit に集め、戻る予定を state.next にし、起動の前の失敗のあとに中の段を始めない変更で）
