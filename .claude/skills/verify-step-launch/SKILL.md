---
name: verify-step-launch
description: stateworkflow のランナーが「同じ段のプロセスを同時に2つ動かさない」ことを、TLA+ のモデル検査で確かめる。skills/stateworkflow/scripts/run.ts の withRun・spawnStep・supervise・execute・acquireLock・tryLock・isLocked、または state.json・lock・child.lock・pgid・resume・approve・kill -9 の扱いを変えるとき、変えたあと、そのレビューのときに使う。
---

# 段の起動と再開の形式検証

## 何を確かめるか

**性質**：同じ段のプロセスグループが同時に2つ動かない（`NoDoubleRun`）。

**破れたときの損害**：ランナーが `kill -9` などで死んだあと `resume` すると、前の子がまだ動いているのに同じ段をもう一度起動する。デプロイやリリースの段が二重に走る。

テストでは、ランナーが死ぬ瞬間を選べないので届かない。モデルは、ランナー3つ（`run` と2回の `resume`）、試行3回までで、手順のすべての順序と、どの手順の間でもランナーが死ぬ場合を調べる。

## 実行

```bash
bun run verify
```

中身は `verification/check.sh`。`mise.toml` で固定した Java 21 と TLA+ tools 1.7.4 で、`verification/StepLaunch.tla` を6つの設定で TLC にかける。数秒で終わる。

| 設定 | 表すもの | 期待 |
|---|---|---|
| `current.cfg` | 今のコード | 通る |
| `before-child-lock.cfg` | child.lock を入れる前のコード（51f12bc） | 破れる |
| `no-child-lock-check.cfg` | resume が child.lock を見ない | 破れる |
| `no-inherit.cfg` | 子に child.lock の fd を渡さない | 破れる |
| `no-pgid-check.cfg` | resume が pgid を見ず、スクリプトが fd 3 を閉じる | 破れる |
| `drops-fd.cfg` | 今のコードで、スクリプトが fd 3 を閉じる | 破れる（docs/spec.md に書いた限界） |

すべて期待どおりなら `ok` が6行出て終了コード0。違えば `NG` の行と TLC の出力が出る。`VERBOSE=1 bun run verify` ですべての出力が出る。

初めて動かすときは、このリポジトリの `mise.toml` を信頼して道具を入れる（`mise trust` は、このファイルだけを信頼する）。信頼していないと `mise where` で落ち、`ok` も `NG` も出ない。

```bash
mise trust mise.toml
```

```bash
mise install
```

同じ場面を実際のプロセスで確かめるテストもある。モデルと合わせて動かす。

```bash
bun test tests -t 再開と同時実行
```

## 結果の読み方

TLC の出力（反例の手順や、通ったときの状態）は、`/koto:statechart` で読む。反例を、最短の手順として平易な言葉で示す。通ったときは状態の移り変わりを図にする。

反例が出たら、本当の不具合かモデルの誤りかを次の順で見分ける。

1. 反例の各手順を、下の対応表でコードの行に置き換える。
2. その順序がコードで起こりうるかを確かめる。JS の同期の処理の間でも `kill -9` は届くので、「同期だから割り込まれない」は理由にならない。
3. 起こりうるなら本当の不具合である。再現できるなら、`tests/run.test.ts` の「再開と同時実行」にテストを足してから直す。モデルや性質を弱めて通さない。
4. 起こりえないなら、モデルがコードとずれている。モデルを直し、なぜずれたかを書く。

## モデルとコードの対応

`verification/StepLaunch.tla` の手順と `skills/stateworkflow/scripts/run.ts` の対応：

| モデルの手順 | コード |
|---|---|
| `Acquire` | `withRun` の `acquireLock` と `loadRun`（`cmdRun` も同じ `acquireLock`） |
| `Check` | `withRun` の段ごとの確認（`signalGroup(st.pgid, 0)` と `isLocked(childLock)`） |
| `Start` | `execute` の `st.attempt++`・`st.status = "running"`・`run.save()` |
| `TakeLock` | `spawnStep` の `tryLock(join(dir, CHILD_LOCK), LOCK_EX)` |
| `Spawn` | `spawnStep` の `Bun.spawn`（`stdio` の4番目が子の fd 3）と `supervise` の `st.pgid = proc.pid` |
| `CloseLock` | `spawnStep` の `finally` の `closeSync(fd)` |
| `SavePgid` | `supervise` の `run.save()` |
| `Finish` | `supervise` の `finally` で `pgid` を外し、`execute` が `success` を保存する |
| `Release` | `withRun` の `finally` の `release()` |
| `Crash` | ランナーが `kill -9` で死ぬ。OS がランナーの持つ `lock` と `child.lock` の fd を閉じる |
| `ChildExit` | 子のプロセスグループが終わる |
| `DropFd` | 段のスクリプトが fd 3 を閉じる・付け替える |

定数 `InheritLock`・`CheckChildLock`・`CheckPgid` は、コードの仕組みがあるかどうかを表す。今のコードはすべて `TRUE`。

## 前提と対象外

- `flock` の排他性と、プロセスが死ぬと OS がその fd を閉じることは、OS を信じる。実際の動きは `tests/run.test.ts` の実プロセスのテストで確かめている。
- 段は1つ。段の中身は「子のグループが生きている・終わる」だけにした。script と agent は区別しない（どちらも `spawnStep` を通る）。
- 電源断（書いた `state.json` が消える）は扱わない。
- 段の状態は `pending`・`running`・`success` だけを扱う。`failure`・`cancelled`・`waiting` と、`on_fail`・`gate`・`approve` の承認・Ctrl-C は扱わない。ランナーが `pgid` を保存する前に死んだ段は、必ず `running` のまま残る。
- 段の中身が外部に何かをする操作が一度だけ起きることは、ランナーの保証の外である（docs/spec.md「再開」）。
- 通ったのは、ランナー3つ・試行3回までのモデルについてであって、run.ts 全体についてではない。

## コードが変わったとき

コミット前の変更をレビューするときは、`git diff -- skills/stateworkflow/scripts/run.ts` を読み、下の1から3を行う。

同期コミットは、このファイルを最後に変えたコミットである。そのあとに対象のコードが変わったかは次で分かる。

```bash
git log --oneline "$(git log -1 --format=%H -- .claude/skills/verify-step-launch/SKILL.md)"..HEAD -- skills/stateworkflow/scripts/run.ts
```

1. 出たコミットの差分のうち、上の対応表の関数に触れるものを読む。
2. 手順の順序、保存の位置、確認の条件が変わったなら、`StepLaunch.tla` の対応する手順を同じように変える。コードで分けられる手順は、モデルでも分ける。`current.cfg` は新しいコードを表す。壊した版の設定は「今のコードから仕組みを1つ外したもの」として保つので、新しいコードに合わせ直す。`before-child-lock.cfg` だけは 51f12bc のコードを表すので変えない。
3. `bun run verify` を実行し、上の「結果の読み方」に従う。
4. 検証やテストで性質が破れ、コードを差し戻すなら、モデルの変更も戻し、「確かめた日」は変えない。
5. モデルがコードを表していると確かめたら、このファイルの下の「確かめた日」を書き換え、コードの変更と同じコミットに入れる。これで同期コミットが進む。確かめていないのに書き換えない。

対応表に無い関数だけが変わったなら、モデルは変えなくてよい。

確かめた日：2026-12-05（child.lock を入れた変更で）
