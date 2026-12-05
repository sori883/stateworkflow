#!/usr/bin/env bash
# StepLaunch.tla を、今のコードの設定と壊した版の設定で TLC にかける。
# 今のコードは通り、壊した版はそれぞれ決めた性質が破れる、のすべてが期待どおりなら終了コード0。
set -euo pipefail
cd "$(dirname "$0")"
jar="$(mise where github:tlaplus/tlaplus)/tla2tools.jar"
meta="$(mktemp -d)"
trap 'rm -rf "$meta"' EXIT

ok=1
check() {
  local cfg=$1 expect=$2 out
  out=$(mise exec -- java -XX:+UseParallelGC -cp "$jar" tlc2.TLC -workers auto -metadir "$meta/$cfg" -config "$cfg.cfg" StepLaunch.tla 2>&1 || true)
  if grep -q "Model checking completed. No error has been found." <<<"$out"; then got=pass
  elif grep -qE "Invariant [A-Za-z]+ is violated" <<<"$out"; then got="violated:$(grep -oE "Invariant [A-Za-z]+ is violated" <<<"$out" | head -1 | cut -d" " -f2)"
  else got=error; fi
  if [[ $got == "$expect" ]]; then echo "ok    $cfg: $got"; else echo "NG    $cfg: 期待 $expect、結果 $got"; ok=0; fi
  if [[ $got != "$expect" || ${VERBOSE:-} == 1 ]]; then echo "$out"; fi
}

check current pass
check before-child-lock violated:NoDoubleRun
check no-child-lock-check violated:NoDoubleRun
check no-inherit violated:NoDoubleRun
check no-pgid-check violated:NoDoubleRun
check drops-fd violated:NoDoubleRun
check first-member-only violated:NoDoubleRun
check retry-after-members violated:RetryNotLost
check wait-in-memory violated:WaitNotLost
check start-after-settled violated:RetryNotLost
[[ $ok == 1 ]]
