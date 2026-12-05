#!/usr/bin/env bash
# StepLaunch.tla を、今のコードの設定と壊した版の設定で TLC にかける。
# 今のコードは通り、壊した版は NoDoubleRun が破れる、のすべてが期待どおりなら終了コード0。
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
  elif grep -q "Invariant NoDoubleRun is violated" <<<"$out"; then got=violated
  else got=error; fi
  if [[ $got == "$expect" ]]; then echo "ok    $cfg: $got"; else echo "NG    $cfg: 期待 $expect、結果 $got"; ok=0; fi
  if [[ $got != "$expect" || ${VERBOSE:-} == 1 ]]; then echo "$out"; fi
}

check current pass
check before-child-lock violated
check no-child-lock-check violated
check no-inherit violated
check no-pgid-check violated
check drops-fd violated
[[ $ok == 1 ]]
