#!/usr/bin/env bash
# StepLaunch.tla を TLC にかける。今のコードは通り、壊した版はそれぞれ決めた性質が破れる、
# のすべてが期待どおりなら終了コード0。
# 壊した版は、今のコードの設定から定数を1つ変えたものである。設定ファイルは、下の表から作る。
set -euo pipefail
cd "$(dirname "$0")"
jar="$(mise where github:tlaplus/tlaplus)/tla2tools.jar"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# 今のコード。定数の TRUE は、コードにその仕組みがあることを表す
current() {
  cat <<'EOF'
CONSTANTS
  Runners = {r1, r2, r3}
  NMembers = 2
  MaxAttempt = 3
  MaxRetries = 1
  InheritLock = TRUE
  CheckChildLock = TRUE
  CheckPgid = TRUE
  CheckEveryMember = TRUE
  SaveRetryWithFailure = TRUE
  KeepNextUntilWaited = TRUE
  SkipAfterSettled = TRUE
  ScriptMayDropFd = FALSE
SPECIFICATION Spec
INVARIANTS TypeOK NoDoubleRun RetryNotLost WaitNotLost
CHECK_DEADLOCK FALSE
EOF
}

ok=1
# check <名前> <期待> [<変える定数>=<値>]
check() {
  local name=$1 expect=$2 cfg="$work/$1.cfg" out got
  if [[ $# -ge 3 ]]; then
    local key=${3%%=*} value=${3#*=}
    grep -q "^  $key = " <(current) || { echo "NG    $name: 定数 $key がありません"; ok=0; return; }
    current | sed "s/^  $key = .*/  $key = $value/" >"$cfg"
  else
    current >"$cfg"
  fi
  out=$(mise exec -- java -XX:+UseParallelGC -cp "$jar" tlc2.TLC -workers auto -metadir "$work/meta-$name" -config "$cfg" StepLaunch.tla 2>&1 || true)
  if grep -q "Model checking completed. No error has been found." <<<"$out"; then got=pass
  elif grep -qE "Invariant [A-Za-z]+ is violated" <<<"$out"; then got="violated:$(grep -oE "Invariant [A-Za-z]+ is violated" <<<"$out" | head -1 | cut -d" " -f2)"
  else got=error; fi
  if [[ $got == "$expect" ]]; then echo "ok    $name: $got"; else echo "NG    $name: 期待 $expect、結果 $got"; ok=0; fi
  if [[ $got != "$expect" || ${VERBOSE:-} == 1 ]]; then echo "$out"; fi
}

check current             pass
check no-inherit          violated:NoDoubleRun  InheritLock=FALSE
check no-child-lock-check violated:NoDoubleRun  CheckChildLock=FALSE
check first-member-only   violated:NoDoubleRun  CheckEveryMember=FALSE
check retry-after-members violated:RetryNotLost SaveRetryWithFailure=FALSE
check start-after-settled violated:RetryNotLost SkipAfterSettled=FALSE
check wait-in-memory      violated:WaitNotLost  KeepNextUntilWaited=FALSE
check drops-fd            violated:NoDoubleRun  ScriptMayDropFd=TRUE
[[ $ok == 1 ]]
