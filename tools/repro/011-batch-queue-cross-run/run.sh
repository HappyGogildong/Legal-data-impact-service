#!/usr/bin/env bash
# 011 재현 — 실행이 달라도 같은 법령을 동시에 처리하는 반례(F1)와, 워커 종료 시간 초과를 뺀 대조.
#   bash tools/repro/011-batch-queue-cross-run/run.sh
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
TLA_VERSION=1.7.4
JAR="$HOME/.cache/tla/tla2tools-$TLA_VERSION.jar"
OUT="$(git -C "$HERE" rev-parse --show-toplevel)/.verify/repro/011"

if [ ! -f "$JAR" ]; then
  echo "TLA+ 도구가 없다: $JAR" >&2
  echo "  curl -sSfL -o \"$JAR\" https://github.com/tlaplus/tlaplus/releases/download/v$TLA_VERSION/tla2tools.jar" >&2
  exit 2
fi
JAVA="${JAVA_HOME:+$JAVA_HOME/bin/}java"
"$JAVA" -version 2>&1 | grep -qE 'version "(1[1-9]|[2-9][0-9])' || JAVA=$(ls -d "$USERPROFILE"/.jdks/corretto-21*/bin/java 2>/dev/null | tail -1)

# check <이름> <DrainTimeout> — 다른 장치는 모두 지금 코드(TRUE), 불변식은 SameLawExclusive
check() {
  local dir="$OUT/$1"; rm -rf "$dir"; mkdir -p "$dir"
  cp "$HERE/BatchQueue.tla" "$dir/"
  cat > "$dir/BatchQueue.cfg" <<EOF
SPECIFICATION Spec
CONSTANTS Procs = {p1, p2} Workers = {w1, w2} MaxAttempts = 2
CONSTANT OwnershipFence = TRUE
CONSTANT OncePerRun = TRUE
CONSTANT BusyLaws = TRUE
CONSTANT RetryLimit = TRUE
CONSTANT DrainTimeout = $2
INVARIANT SameLawExclusive
EOF
  (cd "$dir" && "$JAVA" -XX:+UseParallelGC -cp "$JAR" tlc2.TLC -deadlock -workers auto -cleanup \
     -config BatchQueue.cfg BatchQueue.tla > tlc.out 2>&1)
  if grep -q "Invariant SameLawExclusive is violated" "$dir/tlc.out"; then
    echo "$1: 깨짐 — 반례 단계:"
    grep -oE "^State [0-9]+: <[A-Za-z]+" "$dir/tlc.out" | sed 's/: </: /; s/^/  /'
  elif grep -q "No error has been found" "$dir/tlc.out"; then
    echo "$1: 통과 — $(grep -oE '[0-9,]+ distinct states found' "$dir/tlc.out" | tail -1)"
  else
    echo "$1: TLC 오류 — $dir/tlc.out"
  fi
}

check with-timeout TRUE
check without-timeout FALSE
