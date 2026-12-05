---------------------------- MODULE StepLaunch ----------------------------
(*
  stateworkflow のランナーが、1つの段の子プロセスを起動し、状態を保存し、
  kill -9 で死に、別のランナーが resume する、の順序をすべて調べるモデル。

  守る性質（NoDoubleRun）：同じ段のプロセスグループが同時に2つ動かない。

  対応するコードは skills/stateworkflow/scripts/run.ts：
    Acquire      withRun の acquireLock と loadRun（cmdRun も同じロックを取る）
    Check        withRun の段ごとの確認（pgid のグループ、child.lock）
    Start        execute の st.attempt++、st.status = "running"、run.save()
    TakeLock     spawnStep の tryLock(child.lock, LOCK_EX)
    Spawn        spawnStep の Bun.spawn（stdio の4番目で子の fd 3 にロックを渡す）と、supervise の st.pgid = proc.pid
    CloseLock    spawnStep の finally の closeSync(fd)
    SavePgid     supervise の run.save()
    Finish       子の終了のあと、supervise の finally で pgid を外し、execute が success を保存する
    Release      withRun の finally の release()
    Crash        ランナーが kill -9 などで、どの手順の間でも死ぬ
    ChildExit    子のプロセスグループが終わる（正常終了か、人が kill した）
    DropFd       段のスクリプトが fd 3 を閉じる・付け替える

  コードの1つの手順はモデルでも1つの手順にした。JS の同期の処理の間でも kill -9 は届くので、
  TakeLock・Spawn・CloseLock・SavePgid は分けてある。

  定数の真偽は、コードの仕組みがあるかどうかを表す（すべて TRUE が今のコード）。
  壊した版で性質が破れることを確かめるのに使う。
*)
EXTENDS Naturals, FiniteSets

CONSTANTS
  Runners,          \* ランナーのプロセス（run と、何度かの resume）
  MaxAttempt,       \* 段の試行回数の上限（状態を有限にするため）
  InheritLock,      \* 子に child.lock の fd を渡す
  CheckChildLock,   \* resume が running の段の child.lock を確かめる
  CheckPgid,        \* resume が保存した pgid のグループを確かめる
  ScriptMayDropFd   \* 段のスクリプトが fd 3 を閉じることがある

NONE == 0

VARIABLES
  pc,         \* ランナーごとの、いまいる手順
  runLock,    \* 実行のフォルダの lock を持つランナー（NONE なら誰も持たない）
  disk,       \* state.json の段の状態
  mem,        \* ランナーごとの、読み込んだ状態（メモリ）
  groups,     \* 生きている子のプロセスグループ
  nextId,     \* 次に起動する子のグループの番号
  heldBy      \* ランナーが開いたままの child.lock の試行番号（0 なら持たない）

vars == <<pc, runLock, disk, mem, groups, nextId, heldBy>>

Phases == {"init", "check", "decide", "lock", "spawn", "close", "savepgid", "wait", "release", "done", "dead"}
StepStatus == {"pending", "running", "success"}
StepState == [status : StepStatus, attempt : 0..MaxAttempt, pgid : 0..MaxAttempt]
Group == [id : 1..MaxAttempt, attempt : 1..MaxAttempt, fd3 : BOOLEAN]

TypeOK ==
  /\ pc \in [Runners -> Phases]
  /\ runLock \in Runners \cup {NONE}
  /\ disk \in StepState
  /\ mem \in [Runners -> StepState]
  /\ groups \subseteq Group
  /\ nextId \in 1..(MaxAttempt + 1)
  /\ heldBy \in [Runners -> 0..MaxAttempt]

Init ==
  /\ pc = [r \in Runners |-> "init"]
  /\ runLock = NONE
  /\ disk = [status |-> "pending", attempt |-> 0, pgid |-> NONE]
  /\ mem = [r \in Runners |-> disk]
  /\ groups = {}
  /\ nextId = 1
  /\ heldBy = [r \in Runners |-> 0]

\* flock は、ロックを開いたプロセスが1つでも生きていれば外れない（死んだランナーの分は OS が外す）
ChildLockHeld(a) ==
  \/ \E g \in groups : g.attempt = a /\ g.fd3
  \/ \E q \in Runners : heldBy[q] = a /\ pc[q] /= "dead"

GroupAlive(id) == \E g \in groups : g.id = id

Acquire(r) ==
  /\ pc[r] = "init" /\ runLock = NONE
  /\ runLock' = r
  /\ mem' = [mem EXCEPT ![r] = disk]
  /\ pc' = [pc EXCEPT ![r] = "check"]
  /\ UNCHANGED <<disk, groups, nextId, heldBy>>

Check(r) ==
  /\ pc[r] = "check"
  /\ LET m == mem[r]
         refuse == \/ CheckPgid /\ m.pgid /= NONE /\ GroupAlive(m.pgid)
                   \/ CheckChildLock /\ m.status = "running" /\ m.attempt > 0 /\ ChildLockHeld(m.attempt)
     IN IF refuse
          THEN /\ runLock' = NONE
               /\ pc' = [pc EXCEPT ![r] = "done"]
               /\ UNCHANGED mem
          ELSE /\ mem' = [mem EXCEPT ![r].pgid = NONE]
               /\ pc' = [pc EXCEPT ![r] = "decide"]
               /\ UNCHANGED runLock
  /\ UNCHANGED <<disk, groups, nextId, heldBy>>

Start(r) ==
  /\ pc[r] = "decide"
  /\ IF mem[r].status = "success" \/ mem[r].attempt = MaxAttempt
       THEN /\ pc' = [pc EXCEPT ![r] = "release"]
            /\ UNCHANGED <<mem, disk>>
       ELSE LET m == [mem[r] EXCEPT !.status = "running", !.attempt = @ + 1]
            IN /\ mem' = [mem EXCEPT ![r] = m]
               /\ disk' = m
               /\ pc' = [pc EXCEPT ![r] = "lock"]
  /\ UNCHANGED <<runLock, groups, nextId, heldBy>>

TakeLock(r) ==
  /\ pc[r] = "lock"
  /\ heldBy' = [heldBy EXCEPT ![r] = mem[r].attempt]
  /\ pc' = [pc EXCEPT ![r] = "spawn"]
  /\ UNCHANGED <<runLock, disk, mem, groups, nextId>>

Spawn(r) ==
  /\ pc[r] = "spawn"
  /\ groups' = groups \cup {[id |-> nextId, attempt |-> mem[r].attempt, fd3 |-> InheritLock]}
  /\ mem' = [mem EXCEPT ![r].pgid = nextId]
  /\ nextId' = nextId + 1
  /\ pc' = [pc EXCEPT ![r] = "close"]
  /\ UNCHANGED <<runLock, disk, heldBy>>

CloseLock(r) ==
  /\ pc[r] = "close"
  /\ heldBy' = [heldBy EXCEPT ![r] = 0]
  /\ pc' = [pc EXCEPT ![r] = "savepgid"]
  /\ UNCHANGED <<runLock, disk, mem, groups, nextId>>

SavePgid(r) ==
  /\ pc[r] = "savepgid"
  /\ disk' = mem[r]
  /\ pc' = [pc EXCEPT ![r] = "wait"]
  /\ UNCHANGED <<runLock, mem, groups, nextId, heldBy>>

Finish(r) ==
  /\ pc[r] = "wait"
  /\ ~GroupAlive(mem[r].pgid)
  /\ LET m == [mem[r] EXCEPT !.status = "success", !.pgid = NONE]
     IN /\ mem' = [mem EXCEPT ![r] = m]
        /\ disk' = m
  /\ pc' = [pc EXCEPT ![r] = "release"]
  /\ UNCHANGED <<runLock, groups, nextId, heldBy>>

Release(r) ==
  /\ pc[r] = "release"
  /\ runLock' = NONE
  /\ pc' = [pc EXCEPT ![r] = "done"]
  /\ UNCHANGED <<disk, mem, groups, nextId, heldBy>>

Crash(r) ==
  /\ pc[r] \notin {"init", "done", "dead"}
  /\ pc' = [pc EXCEPT ![r] = "dead"]
  /\ runLock' = IF runLock = r THEN NONE ELSE runLock
  /\ UNCHANGED <<disk, mem, groups, nextId, heldBy>>

ChildExit(g) ==
  /\ groups' = groups \ {g}
  /\ UNCHANGED <<pc, runLock, disk, mem, nextId, heldBy>>

DropFd(g) ==
  /\ ScriptMayDropFd /\ g.fd3
  /\ groups' = (groups \ {g}) \cup {[g EXCEPT !.fd3 = FALSE]}
  /\ UNCHANGED <<pc, runLock, disk, mem, nextId, heldBy>>

Next ==
  \/ \E r \in Runners :
       Acquire(r) \/ Check(r) \/ Start(r) \/ TakeLock(r) \/ Spawn(r)
       \/ CloseLock(r) \/ SavePgid(r) \/ Finish(r) \/ Release(r) \/ Crash(r)
  \/ \E g \in groups : ChildExit(g) \/ DropFd(g)

Spec == Init /\ [][Next]_vars

\* 同じ段のプロセスグループが同時に2つ動かない
NoDoubleRun == Cardinality(groups) <= 1
=============================================================================
