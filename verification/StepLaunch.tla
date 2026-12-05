---------------------------- MODULE StepLaunch ----------------------------
(*
  stateworkflow のランナーが、段の子プロセスを起動し、状態を保存し、
  kill -9 で死に、別のランナーが resume する、の順序をすべて調べるモデル。
  段は並列のまとまり（parallel）で、中に NMembers 個の段がある。中の段が1つなら、ふつうの段と同じ。
  まとまりが失敗したら on_fail で前の段（戻り先）へ戻り、待ってから戻り先を動かす。

  守る性質：
    NoDoubleRun    同じ段のプロセスグループが同時に2つ動かない（中の段ごとに）
    RetryNotLost   戻れる失敗が起きたら、落ちても、戻り先を動かす前に失敗した段をやり直さない
    WaitNotLost    戻ると決めたら、落ちても、待ち終える前に戻り先を動かさない

  対応するコードは skills/stateworkflow/scripts/run.ts。保存はすべて run.commit() を通る。
    Acquire      withRun の acquireLock と loadRun（cmdRun も同じロックを取る）
    Check        withRun の段ごとの確認（pgid のグループ、child.lock）。state.steps のすべての段を見る
    Decide       execute のループの頭（戻る予定があるか、どの段か）と、runParallel の todo
    Start        attempt の beginAttempt と run.commit()
    TakeLock     spawnStep の tryLock(child.lock, LOCK_EX)
    Spawn        spawnStep の Bun.spawn（stdio の4番目で子の fd 3 にロックを渡す）
    CloseLock    spawnStep の finally の closeSync(fd)
    SavePgid     supervise の st.pgid = proc.pid と run.commit()
    Finish       supervise の finally で pgid を外し、attempt の settle と run.commit()。
                 戻れる失敗なら、まとまりの settle（失敗・回数・戻る予定 next）も同じ保存で書く
    FailEarly    attempt で、起動の前に失敗する（when の評価の誤り）。Finish と同じ保存をし、
                 runParallel は、まとまりの結果を書いたあとに残りの中の段を始めない
    GroupDone    runParallel が中の段をすべて待ち終える
    Apply        execute の applyRetry と run.commit()（範囲を未実行に戻し、位置を戻り先へ。next は残す）
    WaitDone     execute が wait_until まで待ち、finishRetry（next を消す）と run.commit()
    RunTarget    戻り先の段を動かし、成功を保存して、まとまりへ進む
    Release      withRun の finally の release()
    Crash        ランナーが kill -9 などで、どの手順の間でも死ぬ
    ChildExit    子のプロセスグループが終わる（正常終了、失敗、人が kill した、まとまりの失敗で stopStep が止めた）
    DropFd       段のスクリプトが fd 3 を閉じる・付け替える

  コードの1つの手順はモデルでも1つの手順にした。JS の同期の処理の間でも kill -9 は届くので、
  Start・TakeLock・Spawn・CloseLock・SavePgid は分けてある。中の段はこの順で1つずつ起動する。

  定数の真偽は、コードの仕組みがあるかどうかを表す（すべて TRUE が今のコード）。
  壊した版で性質が破れることを確かめるのに使う。
*)
EXTENDS Naturals, FiniteSets

CONSTANTS
  Runners,               \* ランナーのプロセス（run と、何度かの resume）
  NMembers,              \* まとまりの中の段の数
  MaxAttempt,            \* 中の段ごとの試行回数の上限（状態を有限にするため）
  MaxRetries,            \* まとまりの max_retries
  InheritLock,           \* 子に child.lock の fd を渡す
  CheckChildLock,        \* resume が running の段の child.lock を確かめる
  CheckPgid,             \* resume が保存した pgid のグループを確かめる
  CheckEveryMember,      \* resume がまとまりの中のすべての段を確かめる（FALSE なら最初の段だけ）
  SaveRetryWithFailure,  \* 戻る予定を、失敗した段の結果と同じ保存で書く（FALSE なら中の段を待ち終えてから別に書く）
  KeepNextUntilWaited,   \* 戻る予定（待つ期限）を、待ち終えるまで残す（FALSE なら Apply で消し、メモリの中だけで待つ）
  SkipAfterSettled,      \* まとまりの結果を書いたあとは、残りの中の段を始めない（FALSE なら起動の前の失敗のあとも始める）
  ScriptMayDropFd        \* 段のスクリプトが fd 3 を閉じることがある

NONE == 0
Members == 1..NMembers
MaxGroups == NMembers * MaxAttempt
Min(S) == CHOOSE x \in S : \A y \in S : x <= y

VARIABLES
  pc,          \* ランナーごとの、いまいる手順
  cur,         \* ランナーごとの、起動している中の段（NONE なら無い）
  spawned,     \* ランナーごとの、最後に起動した子のグループの番号（まだ pgid に書いていない）
  runLock,     \* 実行のフォルダの lock を持つランナー（NONE なら誰も持たない）
  disk,        \* state.json
  mem,         \* ランナーごとの、読み込んだ状態（メモリ）
  groups,      \* 生きている子のプロセスグループ
  nextId,      \* 次に起動する子のグループの番号
  heldBy,      \* ランナーが開いたままの child.lock（中の段と試行番号。<<0, 0>> なら持たない）
  waitsDone,   \* 待ち終えた回数（性質を書くための記録で、コードには無い。以下も同じ）
  targetRuns,  \* 戻り先を動かした回数
  mustRetry,   \* 戻れる失敗が起き、まだ戻り先を動かしていない
  bypassed     \* mustRetry のあいだに中の段を起動した

vars == <<pc, cur, spawned, runLock, disk, mem, groups, nextId, heldBy, waitsDone, targetRuns, mustRetry, bypassed>>

Phases == {"init", "check", "decide", "start", "lock", "spawn", "close", "savepgid", "wait",
           "apply", "waiting", "target", "release", "done", "dead"}
StepStatus == {"pending", "running", "success", "failure"}
StepState == [status : StepStatus, attempt : 0..MaxAttempt, pgid : 0..MaxGroups]
\* next は戻る予定（state.next）。待つ期限を含む
RunState == [ms : [Members -> StepState], cursor : {"target", "group", "done"},
             retries : 0..MaxRetries, next : BOOLEAN]
Group == [id : 1..MaxGroups, member : Members, attempt : 1..MaxAttempt, fd3 : BOOLEAN]

TypeOK ==
  /\ pc \in [Runners -> Phases]
  /\ cur \in [Runners -> Members \cup {NONE}]
  /\ spawned \in [Runners -> 0..MaxGroups]
  /\ runLock \in Runners \cup {NONE}
  /\ disk \in RunState
  /\ mem \in [Runners -> RunState]
  /\ groups \subseteq Group
  /\ nextId \in 1..(MaxGroups + 1)
  /\ heldBy \in [Runners -> ({NONE} \cup Members) \X (0..MaxAttempt)]
  /\ waitsDone \in Nat
  /\ targetRuns \in Nat
  /\ mustRetry \in BOOLEAN
  /\ bypassed \in BOOLEAN

Init ==
  /\ pc = [r \in Runners |-> "init"]
  /\ cur = [r \in Runners |-> NONE]
  /\ spawned = [r \in Runners |-> NONE]
  /\ runLock = NONE
  /\ disk = [ms |-> [i \in Members |-> [status |-> "pending", attempt |-> 0, pgid |-> NONE]],
             cursor |-> "group", retries |-> 0, next |-> FALSE]
  /\ mem = [r \in Runners |-> disk]
  /\ groups = {}
  /\ nextId = 1
  /\ heldBy = [r \in Runners |-> <<NONE, 0>>]
  /\ waitsDone = 0
  /\ targetRuns = 0
  /\ mustRetry = FALSE
  /\ bypassed = FALSE

Ghosts == <<waitsDone, targetRuns, mustRetry, bypassed>>

\* flock は、ロックを開いたプロセスが1つでも生きていれば外れない（死んだランナーの分は OS が外す）
ChildLockHeld(i, a) ==
  \/ \E g \in groups : g.member = i /\ g.attempt = a /\ g.fd3
  \/ \E q \in Runners : heldBy[q] = <<i, a>> /\ pc[q] /= "dead"

GroupAlive(id) == \E g \in groups : g.id = id

\* run.commit()：ランナーのメモリの状態をまるごと state.json に書く
Commit(r, m) ==
  /\ mem' = [mem EXCEPT ![r] = m]
  /\ disk' = m

Acquire(r) ==
  /\ pc[r] = "init" /\ runLock = NONE
  /\ runLock' = r
  /\ mem' = [mem EXCEPT ![r] = disk]
  /\ pc' = [pc EXCEPT ![r] = "check"]
  /\ UNCHANGED <<cur, spawned, disk, groups, nextId, heldBy, Ghosts>>

Check(r) ==
  /\ pc[r] = "check"
  /\ LET m == mem[r]
         checked == IF CheckEveryMember THEN Members ELSE {1}
         alive(i) ==
           \/ CheckPgid /\ m.ms[i].pgid /= NONE /\ GroupAlive(m.ms[i].pgid)
           \/ CheckChildLock /\ m.ms[i].status = "running" /\ m.ms[i].attempt > 0
              /\ ChildLockHeld(i, m.ms[i].attempt)
     IN IF \E i \in checked : alive(i)
          THEN /\ runLock' = NONE
               /\ pc' = [pc EXCEPT ![r] = "done"]
               /\ UNCHANGED mem
          ELSE /\ mem' = [mem EXCEPT ![r].ms =
                            [i \in Members |-> IF i \in checked THEN [@[i] EXCEPT !.pgid = NONE] ELSE @[i]]]
               /\ pc' = [pc EXCEPT ![r] = "decide"]
               /\ UNCHANGED runLock
  /\ UNCHANGED <<cur, spawned, disk, groups, nextId, heldBy, Ghosts>>

Decide(r) ==
  /\ pc[r] = "decide"
  /\ LET m == mem[r]
         todo == {i \in Members : m.ms[i].status /= "success"}
     IN CASE m.next /\ m.cursor = "group" ->
               /\ pc' = [pc EXCEPT ![r] = "apply"]
               /\ UNCHANGED <<cur, mem, disk>>
          [] m.next ->
               /\ pc' = [pc EXCEPT ![r] = "waiting"]
               /\ UNCHANGED <<cur, mem, disk>>
          [] m.cursor = "done" ->
               /\ pc' = [pc EXCEPT ![r] = "release"]
               /\ UNCHANGED <<cur, mem, disk>>
          [] m.cursor = "target" ->
               /\ pc' = [pc EXCEPT ![r] = "target"]
               /\ UNCHANGED <<cur, mem, disk>>
          [] todo = {} ->
               /\ Commit(r, [m EXCEPT !.cursor = "done"])
               /\ pc' = [pc EXCEPT ![r] = "release"]
               /\ UNCHANGED cur
          [] \E i \in todo : m.ms[i].attempt = MaxAttempt ->
               /\ pc' = [pc EXCEPT ![r] = "release"]
               /\ UNCHANGED <<cur, mem, disk>>
          [] OTHER ->
               /\ cur' = [cur EXCEPT ![r] = Min(todo)]
               /\ pc' = [pc EXCEPT ![r] = "start"]
               /\ UNCHANGED <<mem, disk>>
  /\ UNCHANGED <<spawned, runLock, groups, nextId, heldBy, Ghosts>>

Start(r) ==
  /\ pc[r] = "start"
  /\ LET i == cur[r]
     IN Commit(r, [mem[r] EXCEPT !.ms[i].status = "running", !.ms[i].attempt = @ + 1])
  /\ bypassed' = (bypassed \/ mustRetry)
  /\ pc' = [pc EXCEPT ![r] = "lock"]
  /\ UNCHANGED <<cur, spawned, runLock, groups, nextId, heldBy, waitsDone, targetRuns, mustRetry>>

TakeLock(r) ==
  /\ pc[r] = "lock"
  /\ heldBy' = [heldBy EXCEPT ![r] = <<cur[r], mem[r].ms[cur[r]].attempt>>]
  /\ pc' = [pc EXCEPT ![r] = "spawn"]
  /\ UNCHANGED <<cur, spawned, runLock, disk, mem, groups, nextId, Ghosts>>

Spawn(r) ==
  /\ pc[r] = "spawn"
  /\ groups' = groups \cup {[id |-> nextId, member |-> cur[r], attempt |-> mem[r].ms[cur[r]].attempt, fd3 |-> InheritLock]}
  /\ spawned' = [spawned EXCEPT ![r] = nextId]
  /\ nextId' = nextId + 1
  /\ pc' = [pc EXCEPT ![r] = "close"]
  /\ UNCHANGED <<cur, runLock, disk, mem, heldBy, Ghosts>>

CloseLock(r) ==
  /\ pc[r] = "close"
  /\ heldBy' = [heldBy EXCEPT ![r] = <<NONE, 0>>]
  /\ pc' = [pc EXCEPT ![r] = "savepgid"]
  /\ UNCHANGED <<cur, spawned, runLock, disk, mem, groups, nextId, Ghosts>>

\* 保存したら、次の中の段を起動する。残りが無ければ、中の段が終わるのを待つ
SavePgid(r) ==
  /\ pc[r] = "savepgid"
  /\ Commit(r, [mem[r] EXCEPT !.ms[cur[r]].pgid = spawned[r]])
  /\ LET rest == {j \in Members : j > cur[r] /\ mem[r].ms[j].status /= "success"}
     IN IF rest = {}
          THEN /\ cur' = [cur EXCEPT ![r] = NONE]
               /\ pc' = [pc EXCEPT ![r] = "wait"]
          ELSE /\ cur' = [cur EXCEPT ![r] = Min(rest)]
               /\ pc' = [pc EXCEPT ![r] = "start"]
  /\ UNCHANGED <<spawned, runLock, groups, nextId, heldBy, Ghosts>>

\* 起動の前に失敗する。まとまりの失敗と戻る予定を同じ保存で書き、残りの中の段は始めない
FailEarly(r) ==
  /\ pc[r] = "lock"
  /\ LET m == mem[r]
         i == cur[r]
         retry == ~m.next /\ m.retries < MaxRetries
         done == [m EXCEPT !.ms[i].status = "failure"]
         rest == {j \in Members : j > i /\ m.ms[j].status /= "success"}
     IN /\ Commit(r, IF retry /\ SaveRetryWithFailure THEN [done EXCEPT !.retries = @ + 1, !.next = TRUE] ELSE done)
        /\ mustRetry' = (mustRetry \/ retry)
        /\ IF SkipAfterSettled \/ rest = {}
             THEN /\ cur' = [cur EXCEPT ![r] = NONE]
                  /\ pc' = [pc EXCEPT ![r] = "wait"]
             ELSE /\ cur' = [cur EXCEPT ![r] = Min(rest)]
                  /\ pc' = [pc EXCEPT ![r] = "start"]
  /\ UNCHANGED <<spawned, runLock, groups, nextId, heldBy, waitsDone, targetRuns, bypassed>>

\* 中の段が終わる。戻れる失敗なら、まとまりの失敗と戻る予定を同じ保存で書く（settle）
Finish(r, i) ==
  /\ pc[r] = "wait"
  /\ mem[r].ms[i].status = "running"
  /\ ~GroupAlive(mem[r].ms[i].pgid)
  /\ \E s \in {"success", "failure"} :
       LET m == mem[r]
           retry == s = "failure" /\ ~m.next /\ m.retries < MaxRetries
           done == [m EXCEPT !.ms[i].status = s, !.ms[i].pgid = NONE]
       IN /\ Commit(r, IF retry /\ SaveRetryWithFailure THEN [done EXCEPT !.retries = @ + 1, !.next = TRUE] ELSE done)
          /\ mustRetry' = (mustRetry \/ retry)
  /\ UNCHANGED <<pc, cur, spawned, runLock, groups, nextId, heldBy, waitsDone, targetRuns, bypassed>>

GroupDone(r) ==
  /\ pc[r] = "wait"
  /\ \A i \in Members : mem[r].ms[i].status /= "running"
  /\ LET m == mem[r]
     IN CASE m.next ->
               /\ pc' = [pc EXCEPT ![r] = "decide"]
               /\ UNCHANGED <<mem, disk>>
          [] \A i \in Members : m.ms[i].status = "success" ->
               /\ Commit(r, [m EXCEPT !.cursor = "done"])
               /\ pc' = [pc EXCEPT ![r] = "release"]
          [] ~SaveRetryWithFailure /\ m.retries < MaxRetries ->
               \* 壊した版：中の段を待ち終えてから、戻る予定を別の保存で書く
               /\ Commit(r, [m EXCEPT !.retries = @ + 1, !.next = TRUE])
               /\ pc' = [pc EXCEPT ![r] = "decide"]
          [] OTHER ->
               /\ pc' = [pc EXCEPT ![r] = "release"]
               /\ UNCHANGED <<mem, disk>>
  /\ UNCHANGED <<cur, spawned, runLock, groups, nextId, heldBy, Ghosts>>

\* applyRetry：中の段を未実行に戻し、位置を戻り先へ移す。何度行っても同じ結果になる
Apply(r) ==
  /\ pc[r] = "apply"
  /\ Commit(r, [mem[r] EXCEPT !.ms = [i \in Members |-> [@[i] EXCEPT !.status = "pending"]],
                              !.cursor = "target", !.next = KeepNextUntilWaited])
  /\ pc' = [pc EXCEPT ![r] = IF KeepNextUntilWaited THEN "decide" ELSE "waiting"]
  /\ UNCHANGED <<cur, spawned, runLock, groups, nextId, heldBy, Ghosts>>

WaitDone(r) ==
  /\ pc[r] = "waiting"
  /\ Commit(r, [mem[r] EXCEPT !.next = FALSE])
  /\ waitsDone' = waitsDone + 1
  /\ pc' = [pc EXCEPT ![r] = "decide"]
  /\ UNCHANGED <<cur, spawned, runLock, groups, nextId, heldBy, targetRuns, mustRetry, bypassed>>

RunTarget(r) ==
  /\ pc[r] = "target"
  /\ Commit(r, [mem[r] EXCEPT !.cursor = "group"])
  /\ targetRuns' = targetRuns + 1
  /\ mustRetry' = FALSE
  /\ pc' = [pc EXCEPT ![r] = "decide"]
  /\ UNCHANGED <<cur, spawned, runLock, groups, nextId, heldBy, waitsDone, bypassed>>

Release(r) ==
  /\ pc[r] = "release"
  /\ runLock' = NONE
  /\ pc' = [pc EXCEPT ![r] = "done"]
  /\ UNCHANGED <<cur, spawned, disk, mem, groups, nextId, heldBy, Ghosts>>

Crash(r) ==
  /\ pc[r] \notin {"init", "done", "dead"}
  /\ pc' = [pc EXCEPT ![r] = "dead"]
  /\ runLock' = IF runLock = r THEN NONE ELSE runLock
  /\ UNCHANGED <<cur, spawned, disk, mem, groups, nextId, heldBy, Ghosts>>

ChildExit(g) ==
  /\ groups' = groups \ {g}
  /\ UNCHANGED <<pc, cur, spawned, runLock, disk, mem, nextId, heldBy, Ghosts>>

DropFd(g) ==
  /\ ScriptMayDropFd /\ g.fd3
  /\ groups' = (groups \ {g}) \cup {[g EXCEPT !.fd3 = FALSE]}
  /\ UNCHANGED <<pc, cur, spawned, runLock, disk, mem, nextId, heldBy, Ghosts>>

Next ==
  \/ \E r \in Runners :
       \/ Acquire(r) \/ Check(r) \/ Decide(r) \/ Start(r) \/ TakeLock(r) \/ Spawn(r)
       \/ CloseLock(r) \/ SavePgid(r) \/ GroupDone(r) \/ Apply(r) \/ WaitDone(r)
       \/ RunTarget(r) \/ Release(r) \/ Crash(r) \/ FailEarly(r)
       \/ \E i \in Members : Finish(r, i)
  \/ \E g \in groups : ChildExit(g) \/ DropFd(g)

Spec == Init /\ [][Next]_vars

\* 同じ段のプロセスグループが同時に2つ動かない（中の段どうしは同時に動いてよい）
NoDoubleRun == \A i \in Members : Cardinality({g \in groups : g.member = i}) <= 1

\* 戻れる失敗のあと、戻り先を動かす前に中の段をやり直さない
RetryNotLost == ~bypassed

\* 戻り先を動かしたのは、待ち終えた回数まで
WaitNotLost == targetRuns <= waitsDone
=============================================================================
