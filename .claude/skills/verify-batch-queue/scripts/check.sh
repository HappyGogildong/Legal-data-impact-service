#!/usr/bin/env bash
# 배치 작업 큐 모델 검사. 사용: check.sh [--mutants]
#   기본: 코드 앵커 확인 → 지금 코드 모델(통과해야 함) → 알려진 발견(F1) 상태 → F1 이 시간 초과 경로에서만 나오는지
#   --mutants: 장치를 하나씩 뺀 변형마다 해당 성질이 깨지는지(검사가 실패할 수 있음을 보인다)
set -uo pipefail

SKILL=$(cd "$(dirname "$0")/.." && pwd)
ROOT=$(git -C "$SKILL" rev-parse --show-toplevel)
TLA_VERSION=1.7.4
JAR="$HOME/.cache/tla/tla2tools-$TLA_VERSION.jar"
OUT="$ROOT/.verify/tla"
mkdir -p "$OUT"

if [ ! -f "$JAR" ]; then
  echo "TLA+ 도구가 없다: $JAR — 사용자 승인 후 받는다:" >&2
  echo "  curl -sSfL -o \"$JAR\" https://github.com/tlaplus/tlaplus/releases/download/v$TLA_VERSION/tla2tools.jar" >&2
  exit 2
fi
JAVA="${JAVA_HOME:+$JAVA_HOME/bin/}java"
"$JAVA" -version 2>&1 | grep -qE 'version "(1[1-9]|[2-9][0-9])' || JAVA=$(ls -d "$USERPROFILE"/.jdks/corretto-21*/bin/java 2>/dev/null | tail -1)

fail=0

anchors() {
  local missing=0
  while IFS=$'\t' read -r file fragment flag count; do
    [ -z "$file" ] || [ "${file:0:1}" = "#" ] && continue
    found=$(grep -cF -- "$fragment" "$ROOT/$file")
    if [ "$found" != "${count:-1}" ]; then
      echo "STALE $flag — $file 에 ${count:-1}번 있어야 하는데 ${found}번: $fragment"
      missing=1
    fi
  done < <(tr -d '\r' < "$SKILL/anchors.tsv")
  [ $missing = 0 ] && echo "ok    코드 앵커 전부 있음" || { echo "      → 코드가 모델과 달라졌다. SKILL.md '모델 갱신' 을 따른다"; fail=1; }
}

# run <이름> <기대: pass|violate> <불변식들> [플래그=값 ...]
run() {
  local name=$1 expect=$2 invariants=$3; shift 3
  local dir="$OUT/$name"; rm -rf "$dir"; mkdir -p "$dir"
  cp "$SKILL/model/BatchQueue.tla" "$dir/"
  local flags="OwnershipFence=TRUE OncePerRun=TRUE BusyLaws=TRUE RetryLimit=TRUE DrainTimeout=TRUE"
  for kv in "$@"; do flags="${flags/${kv%%=*}=TRUE/$kv}"; done
  {
    echo "SPECIFICATION Spec"
    echo "CONSTANTS Procs = {p1, p2} Workers = {w1, w2} MaxAttempts = 2"
    for kv in $flags; do echo "CONSTANT ${kv%%=*} = ${kv#*=}"; done
    for inv in $invariants; do echo "INVARIANT $inv"; done
  } > "$dir/BatchQueue.cfg"
  (cd "$dir" && "$JAVA" -XX:+UseParallelGC -cp "$JAR" tlc2.TLC -deadlock -workers auto -cleanup \
     -config BatchQueue.cfg BatchQueue.tla > tlc.out 2>&1)
  local violated
  violated=$(grep -oE "Invariant [A-Za-z]+ is violated" "$dir/tlc.out" | head -1)
  local states
  states=$(grep -oE "[0-9,]+ distinct states found" "$dir/tlc.out" | tail -1)
  if [ -n "$violated" ]; then
    if [ "$expect" = violate ]; then echo "ok    $name — $violated (기대대로)"; else echo "FAIL  $name — $violated · 반례 $dir/tlc.out"; fail=1; fi
  elif grep -q "No error has been found" "$dir/tlc.out"; then
    if [ "$expect" = pass ]; then echo "ok    $name — 통과 ($states)"; else echo "FAIL  $name — 깨져야 하는데 통과 · $dir/tlc.out"; fail=1; fi
  else
    echo "FAIL  $name — TLC 가 끝나지 않음(모델 오류) · $dir/tlc.out"; fail=1
  fi
}

SAFETY="TypeOK SameLawExclusiveInRun OnceAttemptPerRun AttemptsBounded ReadyBelowLimit OwnerKeepsTask"

if [ "${1:-}" = --mutants ]; then
  run mutant-no-fence    violate OwnerKeepsTask        OwnershipFence=FALSE
  run mutant-no-once     violate OnceAttemptPerRun     OncePerRun=FALSE
  run mutant-no-busy     violate SameLawExclusiveInRun BusyLaws=FALSE
  run mutant-no-limit    violate ReadyBelowLimit       RetryLimit=FALSE
  exit $fail
fi

anchors
run current            pass "$SAFETY"
# F1 — 알려진 발견. 고쳐지면 pass 로 바뀐다(그때 SKILL.md 의 발견 목록과 기대값을 고친다)
run f1-cross-run-law   violate SameLawExclusive
run f1-without-timeout pass    SameLawExclusive DrainTimeout=FALSE
exit $fail
